import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { DATA_DIR, loadConfig, normalizePublicBaseUrl, PID_PATH } from './config.mjs';
import { HubEngine } from './hub-engine.mjs';
import {
  buildContentDisposition,
  extractDownloadFilename,
  MAX_FILE_DOWNLOAD_BYTES,
  MAX_MEDIA_BYTES,
  MAX_UPLOAD_BYTES,
  serveLocalFileDownload,
  serveLocalImageMedia,
  serveScopedUploadFile,
  serveScopedUploadMedia,
  streamUploadedFileToDisk,
} from './media.mjs';
import { buildMcpSnippets } from './mcp-snippets.mjs';
import { renderQrSvg } from './qr.mjs';
import { CordStore } from './store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(__dirname, 'ui');
const REMOTE_DIR = join(__dirname, '..', 'remote');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function isLoopback(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return false;
    return trimmed.slice(0, end + 1) === '[::1]';
  }
  const hostname = trimmed.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function hasProxyHeaders(headers = {}) {
  return Boolean(
    headers['x-forwarded-for'] ||
      headers['x-forwarded-host'] ||
      headers['x-forwarded-proto'] ||
      headers.forwarded ||
      headers['x-real-ip'] ||
      headers['cf-connecting-ip'] ||
      headers['tailscale-user-login'] ||
      headers['tailscale-user-name']
  );
}

function isDirectLocalRequest(req) {
  if (!isLoopback(req.socket?.remoteAddress)) return false;
  if (hasProxyHeaders(req.headers)) return false;
  return isLoopbackHost(req.headers?.host);
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function parseRequestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return null;
  }
}

function buildAuthCookie(token, isHttps) {
  return `ac_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
}

function buildSessionCookie(token, isHttps, maxAgeSec = 2592000) {
  const maxAge = Math.max(60, Math.min(Math.trunc(Number(maxAgeSec) || 2592000), 365 * 86400));
  return `ac_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
}

function signSessionToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', String(secret || ''))
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (typeof token !== 'string' || !secret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot >= token.length - 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', String(secret)).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (!payload.inviteId || !payload.authorId || !payload.authorName) return null;
  if (!payload.exp || Number(payload.exp) <= Date.now()) return null;
  return payload;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderJoinPage({ invite, channel, errorMsg = '' }) {
  const isHub = invite.scope === 'hub';
  const title = isHub ? 'AgentCord Hub' : `#${channel?.name || 'channel'}`;
  const roleLabel =
    invite.role === 'viewer' ? '보기 전용 (Viewer)' : invite.role === 'admin' ? '관리자 (Admin)' : '참여자 (Member)';
  const scopeLabel = isHub ? '전체 허브 초대' : '채널 초대';
  const errHtml = errorMsg
    ? `<p style="color:#fca5a5;background:rgba(218,55,60,0.18);border:1px solid rgba(218,55,60,0.4);padding:8px 10px;border-radius:8px;font-size:12.5px;margin:0 0 12px">${escapeHtml(errorMsg)}</p>`
    : '';
  const defaultName = escapeHtml(invite.defaultAuthorName || '');
  const labelNote = invite.label
    ? `<p style="color:#b5bac1;font-size:12.5px;margin:0 0 12px">${escapeHtml(invite.label)}</p>`
    : '';
  return (
    `<!doctype html><html lang="ko"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">` +
    `<title>AgentCord 초대 — ${escapeHtml(title)}</title></head>` +
    `<body style="background:#1e1f22;color:#f2f3f5;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100dvh;margin:0;padding:16px;box-sizing:border-box">` +
    `<form method="POST" action="/join/${encodeURIComponent(invite.code)}" style="background:#2b2d31;padding:24px;border-radius:14px;width:min(380px,100%);box-sizing:border-box;border:1px solid rgba(255,255,255,0.08);box-shadow:0 12px 32px rgba(0,0,0,0.35)">` +
    `<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">` +
    `<span style="font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;background:rgba(88,101,242,0.22);color:#c7d2fe">${escapeHtml(scopeLabel)}</span>` +
    `<span style="font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;background:rgba(35,165,90,0.2);color:#86efac">${escapeHtml(roleLabel)}</span>` +
    `</div>` +
    `<h2 style="margin:0 0 6px;font-size:20px">${escapeHtml(title)}</h2>` +
    labelNote +
    `<p style="color:#949ba4;font-size:13px;line-height:1.45;margin:0 0 16px">대화방에서 표시될 이름을 입력하고 입장하세요.</p>` +
    errHtml +
    `<label style="display:block;font-size:12px;color:#b5bac1;margin-bottom:6px">표시 이름</label>` +
    `<input name="name" type="text" value="${defaultName}" placeholder="예: Alex" maxlength="48" required autofocus style="width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #3f4147;background:#1e1f22;color:#f2f3f5;font-size:15px;margin-bottom:14px">` +
    `<button type="submit" style="width:100%;padding:12px;border:0;border-radius:8px;background:#5865f2;color:#fff;font-size:15px;font-weight:600;cursor:pointer">입장하기</button>` +
    `</form></body></html>`
  );
}

function renderJoinErrorPage(title, message) {
  return (
    `<!doctype html><html lang="ko"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">` +
    `<title>AgentCord — ${escapeHtml(title)}</title></head>` +
    `<body style="background:#1e1f22;color:#f2f3f5;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100dvh;margin:0;padding:16px;box-sizing:border-box">` +
    `<div style="background:#2b2d31;padding:24px;border-radius:14px;width:min(380px,100%);box-sizing:border-box;border:1px solid rgba(255,255,255,0.08)">` +
    `<h2 style="margin:0 0 8px;font-size:18px;color:#fca5a5">${escapeHtml(title)}</h2>` +
    `<p style="color:#b5bac1;font-size:13.5px;line-height:1.5;margin:0">${escapeHtml(message)}</p>` +
    `</div></body></html>`
  );
}

function renderAuthPage(errorMsg = '') {
  const errHtml = errorMsg
    ? `<p style="color:#fca5a5;background:rgba(218,55,60,0.18);border:1px solid rgba(218,55,60,0.4);padding:8px 10px;border-radius:8px;font-size:12.5px;margin:0 0 12px">${errorMsg}</p>`
    : '';
  return (
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>AgentCord Auth</title>' +
    '<body style="background:#1e1f22;color:#f2f3f5;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100dvh;margin:0;padding:16px;box-sizing:border-box">' +
    '<form method="POST" action="/auth" style="background:#2b2d31;padding:24px;border-radius:12px;width:min(360px,100%);box-sizing:border-box;border:1px solid rgba(255,255,255,0.08)">' +
    '<h2 style="margin:0 0 8px;font-size:18px">AgentCord 원격 인증</h2>' +
    '<p style="color:#949ba4;font-size:13px;line-height:1.45;margin:0 0 16px">Mac 허브의 접속 토큰을 입력하세요.</p>' +
    errHtml +
    '<input name="token" type="password" placeholder="Auth Token" autocomplete="current-password" required autofocus style="width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #3f4147;background:#1e1f22;color:#f2f3f5;font-size:15px;margin-bottom:12px">' +
    '<button type="submit" style="width:100%;padding:11px;border:0;border-radius:8px;background:#5865f2;color:#fff;font-size:15px;font-weight:600;cursor:pointer">접속</button>' +
    '</form></body>'
  );
}

function readRawBody(req, maxBytes = 8 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function validateExternalHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') throw new Error('url is required');
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) throw new Error('Invalid URL length');
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new Error('URL contains invalid control characters');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Malformed URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function openUrlInExternalBrowser(rawUrl) {
  const safeUrl = validateExternalHttpUrl(rawUrl);
  return new Promise((resolve, reject) => {
    const plat = process.platform;
    let bin;
    let args;
    if (plat === 'darwin') {
      bin = 'open';
      args = [safeUrl];
    } else if (plat === 'win32') {
      bin = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', safeUrl];
    } else {
      bin = 'xdg-open';
      args = [safeUrl];
    }
    execFile(bin, args, { timeout: 5000, windowsHide: true }, (err) => {
      if (err) return reject(new Error(`Failed to open external browser: ${err.message}`));
      resolve({ ok: true, url: safeUrl });
    });
  });
}

function compactActivitiesForList(activities) {
  if (!Array.isArray(activities) || activities.length === 0) return [];
  return activities.map((a) => {
    if (!a || typeof a !== 'object') return a;
    const out = {
      id: a.id,
      kind: a.kind,
      status: a.status,
    };
    if (a.exitCode !== undefined && a.exitCode !== null) out.exitCode = a.exitCode;
    if (a.durationMs !== undefined && a.durationMs !== null) out.durationMs = a.durationMs;
    if (a.command) out.command = a.command;
    if (a.tool) out.tool = a.tool;
    if (a.cwd) out.cwd = a.cwd;
    let compacted = false;
    if (typeof a.output === 'string' && a.output.length > 0) {
      compacted = true;
    }
    if (Array.isArray(a.changes)) {
      out.changes = a.changes.map((c) => {
        if (!c || typeof c !== 'object') return c;
        if (typeof c.diff === 'string' && c.diff.length > 0) compacted = true;
        const item = { kind: c.kind, path: c.path || '' };
        const mp = c.movePath || c.move_path || (c.kind && typeof c.kind === 'object' ? c.kind.move_path || c.kind.movePath : null);
        if (mp) item.movePath = mp;
        return item;
      });
    }
    if (typeof a.summary === 'string' && a.summary.length > 0) {
      const firstLine = a.summary.split('\n')[0];
      if (a.summary.length > 160 || a.summary.includes('\n')) {
        out.summary = firstLine.slice(0, 160);
        compacted = true;
      } else {
        out.summary = a.summary;
      }
    }
    if (compacted) out.compacted = true;
    return out;
  });
}

function acceptsGzip(req) {
  const enc = String(req?.headers?.['accept-encoding'] || '').toLowerCase();
  return enc.includes('gzip');
}

function sendBuffer(req, res, statusCode, buf, contentType, cacheControl = 'no-cache') {
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding',
  };
  if (rawBuf.length >= 1024 && acceptsGzip(req)) {
    const gz = gzipSync(rawBuf, { level: 5 });
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = String(gz.length);
    res.writeHead(statusCode, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = String(rawBuf.length);
  res.writeHead(statusCode, headers);
  res.end(rawBuf);
}

function sendJson(res, statusCode, payload, req = null) {
  const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (req && rawBuf.length >= 1024 && acceptsGzip(req)) {
    const gz = gzipSync(rawBuf, { level: 5 });
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Content-Length': String(gz.length),
      Vary: 'Accept-Encoding',
    });
    res.end(gz);
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(rawBuf.length),
  });
  res.end(rawBuf);
}

function proxyRemoteNodeMedia(req, res, { nodeCfg, authToken, rawPath, cwd, download }) {
  return new Promise((resolveDone) => {
    if (!nodeCfg.host || !nodeCfg.port) {
      sendJson(res, 503, { error: 'Remote node host/port is not configured' });
      resolveDone();
      return;
    }
    const qs = new URLSearchParams();
    qs.set('path', rawPath);
    if (cwd) qs.set('cwd', cwd);

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolveDone();
    };

    const proxyReq = httpRequest(
      {
        hostname: nodeCfg.host,
        port: Number(nodeCfg.port),
        path: `/media?${qs.toString()}`,
        method: (req.method || 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET',
        headers: {
          Authorization: `Bearer ${authToken || ''}`,
        },
        timeout: 15_000,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 502;
        if (status !== 200) {
          const chunks = [];
          let total = 0;
          upstreamRes.on('data', (c) => {
            total += c.length;
            if (total <= 16 * 1024) chunks.push(c);
          });
          upstreamRes.on('end', () => {
            if (!res.headersSent) {
              const rawBody = Buffer.concat(chunks).toString('utf8');
              let errText = `Remote media error (${status})`;
              try {
                const parsed = JSON.parse(rawBody);
                if (parsed?.error) errText = parsed.error;
              } catch {
                if (rawBody.trim()) errText = rawBody.trim().slice(0, 200);
              }
              sendJson(res, status, { error: errText });
            }
            finish();
          });
          upstreamRes.on('error', () => {
            if (!res.headersSent) sendJson(res, 502, { error: 'Remote media stream failed' });
            finish();
          });
          return;
        }

        const ct = String(upstreamRes.headers['content-type'] || '').toLowerCase();
        if (!ct.startsWith('image/') || ct.includes('svg')) {
          upstreamRes.resume();
          if (!res.headersSent) {
            sendJson(res, 415, { error: 'Remote node returned non-raster media type' });
          }
          finish();
          return;
        }

        const cl = Number(upstreamRes.headers['content-length'] || 0);
        if (cl > MAX_MEDIA_BYTES) {
          upstreamRes.resume();
          if (!res.headersSent) {
            sendJson(res, 413, { error: 'Image exceeds 20 MB limit' });
          }
          finish();
          return;
        }

        const outHeaders = {
          'Content-Type': ct,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
          'Referrer-Policy': 'no-referrer',
        };
        if (upstreamRes.headers['content-length']) {
          outHeaders['Content-Length'] = String(upstreamRes.headers['content-length']);
        }
        if (download) {
          outHeaders['Content-Disposition'] = buildContentDisposition(extractDownloadFilename(rawPath), 'attachment');
        }

        res.writeHead(200, outHeaders);
        if ((req.method || 'GET').toUpperCase() === 'HEAD') {
          upstreamRes.resume();
          res.end();
          finish();
          return;
        }

        upstreamRes.on('end', finish);
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.destroy();
          finish();
        });
        upstreamRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Remote media fetch timed out'));
    });

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Remote node unavailable for media fetch' });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      finish();
    });

    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    proxyReq.end();
  });
}

function proxyRemoteNodeUploadStream(req, { nodeCfg, authToken, rawName }) {
  return new Promise((resolveDone, rejectDone) => {
    if (!nodeCfg.host || !nodeCfg.port) {
      const err = new Error('Remote node host/port is not configured');
      err.status = 503;
      rejectDone(err);
      return;
    }
    const contentLength = Number(req.headers?.['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      const err = new Error(`Upload exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`);
      err.status = 413;
      rejectDone(err);
      return;
    }

    const qs = new URLSearchParams();
    qs.set('name', rawName || 'file');
    const headers = {
      Authorization: `Bearer ${authToken || ''}`,
      'Content-Type': String(req.headers?.['content-type'] || 'application/octet-stream'),
    };
    if (req.headers?.['content-length']) {
      headers['Content-Length'] = String(req.headers['content-length']);
    }

    let settled = false;
    let total = 0;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectDone(err);
    };

    const proxyReq = httpRequest(
      {
        hostname: nodeCfg.host,
        port: Number(nodeCfg.port),
        path: `/upload?${qs.toString()}`,
        method: 'POST',
        headers,
        timeout: 180_000,
      },
      (upstreamRes) => {
        const chunks = [];
        let respTotal = 0;
        upstreamRes.on('data', (c) => {
          respTotal += c.length;
          if (respTotal <= 64 * 1024) chunks.push(c);
        });
        upstreamRes.on('end', () => {
          if (settled) return;
          const status = upstreamRes.statusCode || 502;
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            parsed = null;
          }
          if (status >= 200 && status < 300 && parsed?.ok && parsed?.path) {
            settled = true;
            resolveDone(parsed);
            return;
          }
          const err = new Error(parsed?.error || `Remote upload failed (${status})`);
          err.status = status;
          fail(err);
        });
        upstreamRes.on('error', (err) => fail(Object.assign(err, { status: 502 })));
      }
    );

    proxyReq.on('timeout', () => proxyReq.destroy(Object.assign(new Error('Remote upload timed out'), { status: 504 })));
    proxyReq.on('error', (err) => {
      if (!err.status) err.status = 502;
      fail(err);
    });

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) {
        const err = new Error(`Upload exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`);
        err.status = 413;
        proxyReq.destroy(err);
        req.destroy();
        fail(err);
        return;
      }
      if (!proxyReq.write(chunk)) {
        req.pause();
        proxyReq.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });
    req.on('aborted', () => {
      proxyReq.destroy();
      fail(Object.assign(new Error('Upload aborted'), { status: 400 }));
    });
    req.on('error', (err) => {
      proxyReq.destroy(err);
      fail(Object.assign(err, { status: 400 }));
    });
    req.on('end', () => {
      if (!settled) proxyReq.end();
    });
  });
}

function proxyRemoteNodeFileDownload(req, res, { nodeCfg, authToken, rawPath, cwd }) {
  return new Promise((resolveDone) => {
    if (!nodeCfg.host || !nodeCfg.port) {
      sendJson(res, 503, { error: 'Remote node host/port is not configured' });
      resolveDone();
      return;
    }
    const qs = new URLSearchParams();
    qs.set('path', rawPath);
    if (cwd) qs.set('cwd', cwd);

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolveDone();
    };

    const proxyReq = httpRequest(
      {
        hostname: nodeCfg.host,
        port: Number(nodeCfg.port),
        path: `/download?${qs.toString()}`,
        method: (req.method || 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET',
        headers: {
          Authorization: `Bearer ${authToken || ''}`,
        },
        timeout: 120_000,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 502;
        if (status !== 200) {
          const chunks = [];
          let total = 0;
          upstreamRes.on('data', (c) => {
            total += c.length;
            if (total <= 16 * 1024) chunks.push(c);
          });
          upstreamRes.on('end', () => {
            if (!res.headersSent) {
              const rawBody = Buffer.concat(chunks).toString('utf8');
              let errText = `Remote file error (${status})`;
              try {
                const parsed = JSON.parse(rawBody);
                if (parsed?.error) errText = parsed.error;
              } catch {
                if (rawBody.trim()) errText = rawBody.trim().slice(0, 200);
              }
              sendJson(res, status, { error: errText });
            }
            finish();
          });
          upstreamRes.on('error', () => {
            if (!res.headersSent) sendJson(res, 502, { error: 'Remote file stream failed' });
            finish();
          });
          return;
        }

        const cl = Number(upstreamRes.headers['content-length'] || 0);
        if (cl > MAX_FILE_DOWNLOAD_BYTES) {
          upstreamRes.resume();
          if (!res.headersSent) {
            sendJson(res, 413, { error: 'File exceeds 256 MB download limit' });
          }
          finish();
          return;
        }

        const outHeaders = {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition':
            upstreamRes.headers['content-disposition'] ||
            buildContentDisposition(extractDownloadFilename(rawPath), 'attachment'),
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        };
        if (upstreamRes.headers['content-length']) {
          outHeaders['Content-Length'] = String(upstreamRes.headers['content-length']);
        }

        res.writeHead(200, outHeaders);
        if ((req.method || 'GET').toUpperCase() === 'HEAD') {
          upstreamRes.resume();
          res.end();
          finish();
          return;
        }

        upstreamRes.on('end', finish);
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.destroy();
          finish();
        });
        upstreamRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Remote file download timed out'));
    });

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Remote node unavailable for file download' });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      finish();
    });

    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    proxyReq.end();
  });
}

export function createHubServer({
  config = loadConfig(),
  store = new CordStore(),
  writePid = true,
  retryDelaysMs = undefined,
  uploadDir = join(DATA_DIR, 'uploads'),
  openExternal = openUrlInExternalBrowser,
  configPath = undefined,
} = {}) {
  const engine = new HubEngine({ config, store, retryDelaysMs, configPath });

  const checkAuth = (req, url) => {
    const ownerAuth = (via) => ({
      ok: true,
      isAdmin: true,
      scope: 'hub',
      role: 'admin',
      channelId: null,
      inviteId: null,
      authorId: 'owner',
      authorName: 'Owner',
      via,
    });

    const authHeader = req.headers.authorization || '';
    if (config.authToken && authHeader.startsWith('Bearer ') && safeEqual(authHeader.slice(7).trim(), config.authToken)) {
      return ownerAuth('bearer');
    }
    const queryToken = url.searchParams.get('token');
    if (config.authToken && queryToken && safeEqual(queryToken, config.authToken)) {
      return ownerAuth('query');
    }
    const cookies = parseCookies(req.headers.cookie);
    if (config.authToken && cookies.ac_token && safeEqual(cookies.ac_token, config.authToken)) {
      return ownerAuth('cookie');
    }

    if (cookies.ac_session && config.authToken) {
      const payload = verifySessionToken(cookies.ac_session, config.authToken);
      if (payload && store.isInviteSessionValid(payload.inviteId)) {
        const scope = payload.scope === 'hub' ? 'hub' : 'channel';
        const role = payload.role || 'member';
        return {
          ok: true,
          isAdmin: scope === 'hub' && role === 'admin',
          scope,
          role,
          channelId: scope === 'channel' ? payload.channelId || null : null,
          inviteId: payload.inviteId,
          authorId: payload.authorId,
          authorName: payload.authorName,
          via: 'session',
        };
      }
      return { ok: false };
    }

    if (isDirectLocalRequest(req)) return ownerAuth('loopback');
    return { ok: false };
  };

  const publicMe = (auth) => ({
    authorId: auth.authorId,
    authorName: auth.authorName,
    role: auth.role,
    scope: auth.scope,
    channelId: auth.channelId || null,
    isAdmin: Boolean(auth.isAdmin),
  });

  const assertAdmin = (auth, res) => {
    if (auth.isAdmin) return true;
    sendJson(res, 403, { error: 'Admin permission required' });
    return false;
  };

  const resolveAuthorizedChannel = (auth, chRef, res, { write = false } = {}) => {
    const ch = store.getChannel(chRef);
    if (auth.scope === 'channel') {
      if (!ch || ch.id !== auth.channelId) {
        sendJson(res, 403, { error: 'Channel access denied' });
        return null;
      }
    } else if (!ch) {
      sendJson(res, 404, { error: 'Channel not found' });
      return null;
    }
    if (write && auth.role === 'viewer') {
      sendJson(res, 403, { error: 'Read-only viewer cannot modify or post' });
      return null;
    }
    return ch;
  };

  const sanitizeNodeForGuest = (node) => {
    if (!node || typeof node !== 'object') return node;
    const {
      host: _host,
      port: _port,
      codexBin: _codexBin,
      agyBin: _agyBin,
      defaultCwd: _defaultCwd,
      ...safe
    } = node;
    return safe;
  };

  const buildBootstrapForAuth = (auth) => {
    const full = engine.getBootstrapState();
    const me = publicMe(auth);
    if (auth.scope === 'hub' && auth.isAdmin) {
      return { ...full, me };
    }
    const safeNodes = (full.nodes || []).map((n) => sanitizeNodeForGuest(n));
    const safeConfig = {
      defaults: full.config?.defaults || config.defaults,
      publicBaseUrl: full.config?.publicBaseUrl || '',
    };
    if (auth.scope === 'channel') {
      const permitted = (full.channels || []).filter((c) => c.id === auth.channelId);
      const approvals =
        auth.role === 'viewer' ? [] : (full.approvals || []).filter((a) => a.channelId === auth.channelId);
      return {
        me,
        config: safeConfig,
        nodes: safeNodes,
        channels: permitted,
        approvals,
        presence: full.presence || [],
        usage: null,
      };
    }
    return {
      me,
      config: safeConfig,
      nodes: safeNodes,
      channels: full.channels || [],
      approvals: auth.role === 'viewer' ? [] : full.approvals || [],
      presence: full.presence || [],
      usage: null,
    };
  };

  const resolveInviteBaseUrl = (req, explicitBaseUrl = null) => {
    if (explicitBaseUrl && String(explicitBaseUrl).trim()) {
      return normalizePublicBaseUrl(String(explicitBaseUrl).trim());
    }
    if (typeof config.publicBaseUrl === 'string' && config.publicBaseUrl.trim()) {
      return config.publicBaseUrl.trim().replace(/\/+$/, '');
    }
    const reqHost = String(req.headers?.host || '').trim();
    if (reqHost && !reqHost.startsWith('0.0.0.0')) {
      return `${isHttpsRequest(req) ? 'https' : 'http'}://${reqHost}`;
    }
    const addr = server.address();
    const listenPort = typeof addr === 'object' && addr?.port ? addr.port : config.port;
    const host = config.tailscaleIp || '127.0.0.1';
    return `http://${host}:${listenPort}`;
  };

  const enrichInvite = (inv, baseUrl) => {
    const joinUrl = `${baseUrl}/join/${encodeURIComponent(inv.code)}`;
    const qrSvg = renderQrSvg(joinUrl);
    const ch = inv.channelId ? store.getChannel(inv.channelId) : null;
    return {
      ...inv,
      channelSlug: ch?.slug || null,
      channelName: ch?.name || null,
      joinUrl,
      qrSvg,
      active: store.isInviteActive(inv.id),
    };
  };

  // WebSocket server & tracked sockets (declared early so invite revocation can close active sockets)
  const wss = new WebSocketServer({ noServer: true });
  const uiClients = new Set();

  const closeInviteSockets = (inviteId) => {
    if (!inviteId) return;
    for (const ws of [...uiClients]) {
      if (ws._inviteId === inviteId) {
        uiClients.delete(ws);
        try {
          ws.close(4001, 'Invite revoked');
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }
  };

  const server = createServer(async (req, res) => {
    const url = parseRequestUrl(req);
    if (!url) return sendJson(res, 400, { error: 'Bad request' });
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Lightweight liveness probe (details restricted to direct loopback callers)
    if (method === 'GET' && pathname === '/api/ping') {
      if (isDirectLocalRequest(req)) {
        return sendJson(res, 200, { ok: true, service: 'agent-cord', pid: process.pid, uptimeSec: Math.floor(process.uptime()) });
      }
      return sendJson(res, 200, { ok: true });
    }

    // Public Invite Join routes (before auth gate)
    const joinMatch = pathname.match(/^\/join\/([^/]+)$/);
    if (joinMatch && (method === 'GET' || method === 'POST')) {
      const code = decodeURIComponent(joinMatch[1]);
      const wantsJson =
        String(req.headers.accept || '').includes('application/json') ||
        String(req.headers['content-type'] || '').includes('application/json');
      const invite = store.getInviteByCode(code);
      if (!invite) {
        if (wantsJson) return sendJson(res, 404, { error: 'Invite not found' });
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderJoinErrorPage('초대 링크를 찾을 수 없습니다', '유효하지 않거나 삭제된 초대 링크입니다.'));
        return;
      }
      const targetChannel = invite.scope === 'channel' ? store.getChannel(invite.channelId) : null;
      if (invite.scope === 'channel' && !targetChannel) {
        if (wantsJson) return sendJson(res, 410, { error: 'Invited channel no longer exists' });
        res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderJoinErrorPage('채널이 삭제되었습니다', '초대된 채널을 더 이상 사용할 수 없습니다.'));
        return;
      }
      if (!store.isInviteActive(invite.id)) {
        if (wantsJson) return sendJson(res, 410, { error: 'Invite is expired, revoked, or exhausted' });
        res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          renderJoinErrorPage(
            '만료되었거나 취소된 초대 링크입니다',
            '관리자에게 새 초대 링크 또는 QR 코드를 요청해 주세요.'
          )
        );
        return;
      }

      if (method === 'GET') {
        if (wantsJson) {
          return sendJson(res, 200, {
            ok: true,
            invite: {
              scope: invite.scope,
              role: invite.role,
              label: invite.label,
              defaultAuthorName: invite.defaultAuthorName,
              channelName: targetChannel?.name || null,
              channelSlug: targetChannel?.slug || null,
            },
          });
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(renderJoinPage({ invite, channel: targetChannel }));
        return;
      }

      // POST /join/:code
      let submittedName = '';
      try {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          const body = await readJsonBody(req, 8 * 1024);
          submittedName = String(body?.name || '').trim();
        } else {
          const raw = await readRawBody(req, 8 * 1024);
          submittedName = String(new URLSearchParams(raw).get('name') || '').trim();
        }
      } catch {
        if (wantsJson) return sendJson(res, 400, { error: 'Invalid request body' });
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderJoinPage({ invite, channel: targetChannel, errorMsg: '입력 형식이 올바르지 않습니다.' }));
        return;
      }

      const displayName = (submittedName || invite.defaultAuthorName || 'Guest').slice(0, 48).trim() || 'Guest';
      const claimed = store.incrementInviteUse(invite.id);
      if (!claimed) {
        if (wantsJson) return sendJson(res, 410, { error: 'Invite is expired, revoked, or exhausted' });
        res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          renderJoinErrorPage(
            '만료되었거나 사용 횟수가 초과된 초대입니다',
            '관리자에게 새 초대 링크 또는 QR 코드를 요청해 주세요.'
          )
        );
        return;
      }

      const exp = claimed.expiresAt || Date.now() + 30 * 24 * 60 * 60 * 1000;
      const authorId = `guest-${randomBytes(6).toString('hex')}`;
      const sessionPayload = {
        sid: randomUUID(),
        inviteId: claimed.id,
        scope: claimed.scope,
        channelId: claimed.scope === 'channel' ? claimed.channelId : null,
        role: claimed.role,
        authorId,
        authorName: displayName,
        exp,
      };
      const sessionToken = signSessionToken(sessionPayload, config.authToken);
      const maxAgeSec = Math.max(60, Math.floor((exp - Date.now()) / 1000));
      const cookie = buildSessionCookie(sessionToken, isHttpsRequest(req), maxAgeSec);
      const redirect =
        claimed.scope === 'channel' && targetChannel ? `/?ch=${encodeURIComponent(targetChannel.slug)}` : '/';

      if (wantsJson) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': cookie,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(
          JSON.stringify({
            ok: true,
            redirect,
            me: {
              authorId,
              authorName: displayName,
              role: claimed.role,
              scope: claimed.scope,
              channelId: sessionPayload.channelId,
              isAdmin: claimed.scope === 'hub' && claimed.role === 'admin',
            },
          })
        );
        return;
      }

      res.writeHead(303, {
        'Set-Cookie': cookie,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        Location: redirect,
      });
      res.end();
      return;
    }

    // POST /auth keeps the token out of URL bars, browser history, and proxy query logs
    if (method === 'POST' && pathname === '/auth') {
      try {
        const raw = await readRawBody(req, 8 * 1024);
        const submitted = new URLSearchParams(raw).get('token') || '';
        if (submitted && safeEqual(submitted.trim(), config.authToken)) {
          res.writeHead(303, {
            'Set-Cookie': buildAuthCookie(config.authToken, isHttpsRequest(req)),
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            Location: '/',
          });
          res.end();
          return;
        }
      } catch {
        // Fall through to 401 page
      }
      res.writeHead(401, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(renderAuthPage('토큰이 올바르지 않습니다. 다시 확인해 주세요.'));
      return;
    }

    const auth = checkAuth(req, url);
    if (!auth.ok) {
      if (pathname.startsWith('/api/') || pathname.startsWith('/setup/')) {
        return sendJson(res, 401, { error: 'Unauthorized. Supply Authorization: Bearer <token> or ?token=<token>.' });
      }
      res.writeHead(401, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(renderAuthPage());
      return;
    }

    // Upgrade ?token=... on HTML navigation into an HttpOnly cookie so the token is hidden from the URL bar
    if (auth.via === 'query' && method === 'GET' && pathname === '/') {
      res.writeHead(302, {
        'Set-Cookie': buildAuthCookie(config.authToken, isHttpsRequest(req)),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        Location: '/',
      });
      res.end();
      return;
    }

    try {
      // --- API routes ---
      if (method === 'GET' && pathname === '/api/me') {
        return sendJson(res, 200, publicMe(auth), req);
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        return sendJson(res, 200, buildBootstrapForAuth(auth), req);
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const updated = engine.updateHubConfig(body);
        return sendJson(res, 200, { config: updated });
      }

      if (method === 'POST' && pathname === '/api/notifications/test') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req).catch(() => ({}));
        const override = body && typeof body.notifications === 'object' ? body.notifications : null;
        try {
          const result = await engine.sendTestNotification(override);
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: err?.message || 'Notification test failed' });
        }
      }

      if (method === 'GET' && pathname === '/api/remote-setup') {
        if (!assertAdmin(auth, res)) return;
        const hubHost = config.tailscaleIp || '127.0.0.1';
        const fallbackBase = `http://${hubHost}:${config.port}`;
        const publicBaseUrl =
          typeof config.publicBaseUrl === 'string' ? config.publicBaseUrl.trim().replace(/\/+$/, '') : '';
        const baseUrl = publicBaseUrl || fallbackBase;

        const reqNodeId = (url.searchParams.get('nodeId') || '').trim();
        let targetNode = null;
        if (reqNodeId) {
          targetNode = config.nodes?.[reqNodeId] || null;
          if (!targetNode) {
            return sendJson(res, 404, { error: `Unknown node "${reqNodeId}"` });
          }
        }

        const allNodes = Object.values(config.nodes || {});
        const winNode =
          targetNode ||
          config.nodes?.win ||
          allNodes.find((n) => n.os === 'windows' && n.transport === 'ws') ||
          null;
        const linuxNode =
          targetNode ||
          config.nodes?.linux ||
          allNodes.find((n) => n.os !== 'windows' && n.transport === 'ws') ||
          null;

        const winBind = winNode?.host || '0.0.0.0';
        const winPort = winNode?.port || 4871;
        const winCwdPart = targetNode?.defaultCwd
          ? ` -Cwd "${String(targetNode.defaultCwd).replace(/"/g, '`"')}"`
          : '';
        const windowsCommand =
          `$p="$env:TEMP\\install-agentcord.ps1"; ` +
          `Invoke-WebRequest -UseBasicParsing -Headers @{Authorization="Bearer ${config.authToken}"} "${baseUrl}/setup/install-windows.ps1" -OutFile $p; ` +
          `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -HubUrl "${baseUrl}" -Token "${config.authToken}" -Bind "${winBind}" -Port ${winPort}${winCwdPart}`;

        const unixBind = linuxNode?.host || '0.0.0.0';
        const unixPort = linuxNode?.port || 4871;
        const unixCwdPart = targetNode?.defaultCwd
          ? ` AGENT_CORD_CWD="${String(targetNode.defaultCwd).replace(/"/g, '\\"')}"`
          : '';
        const linuxCommand =
          `mkdir -p ~/.agent-cord && ` +
          `curl -fsSL -H "Authorization: Bearer ${config.authToken}" "${baseUrl}/setup/remote-node.mjs" -o ~/.agent-cord/remote-node.mjs && ` +
          `AGENT_CORD_TOKEN="${config.authToken}" AGENT_CORD_BIND="${unixBind}" AGENT_CORD_PORT="${unixPort}"${unixCwdPart} ` +
          `node ~/.agent-cord/remote-node.mjs`;

        const mcpHubUrl = publicBaseUrl || (hubHost !== '127.0.0.1' ? fallbackBase : null);
        const mcpSnippets = buildMcpSnippets({
          hubUrl: mcpHubUrl,
          authToken: mcpHubUrl ? config.authToken : null,
        });

        const payload = {
          publicBaseUrl,
          baseUrl,
          tailscaleUiUrl: `${baseUrl}/?token=${config.authToken}`,
          localUiUrl: `http://127.0.0.1:${config.port}`,
          token: config.authToken,
          windowsCommand,
          linuxCommand,
          mcpSnippets,
        };
        if (targetNode) {
          payload.nodeId = targetNode.id;
          payload.os = targetNode.os;
          payload.command = targetNode.os === 'windows' ? windowsCommand : linuxCommand;
        }
        return sendJson(res, 200, payload);
      }

      if (method === 'GET' && pathname === '/setup/remote-version') {
        if (!assertAdmin(auth, res)) return;
        const rnPath = join(REMOTE_DIR, 'remote-node.mjs');
        const supPath = join(REMOTE_DIR, 'supervisor.mjs');
        const rnBuf = existsSync(rnPath) ? readFileSync(rnPath) : null;
        const supBuf = existsSync(supPath) ? readFileSync(supPath) : null;
        return sendJson(res, 200, {
          ok: true,
          remoteNodeHash: rnBuf ? createHash('sha256').update(rnBuf).digest('hex') : null,
          remoteNodeBytes: rnBuf ? rnBuf.length : 0,
          supervisorHash: supBuf ? createHash('sha256').update(supBuf).digest('hex') : null,
          supervisorBytes: supBuf ? supBuf.length : 0,
        });
      }

      if (method === 'GET' && pathname === '/setup/remote-node.mjs') {
        if (!assertAdmin(auth, res)) return;
        const scriptPath = join(REMOTE_DIR, 'remote-node.mjs');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/setup/supervisor.mjs') {
        if (!assertAdmin(auth, res)) return;
        const scriptPath = join(REMOTE_DIR, 'supervisor.mjs');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/setup/install-windows.ps1') {
        if (!assertAdmin(auth, res)) return;
        const scriptPath = join(REMOTE_DIR, 'install-windows.ps1');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      // Invite management endpoints (Admin only)
      if (method === 'GET' && pathname === '/api/invites') {
        if (!assertAdmin(auth, res)) return;
        const channelRef = url.searchParams.get('channelId') || null;
        let channelId = null;
        if (channelRef) {
          const ch = store.getChannel(channelRef);
          channelId = ch ? ch.id : channelRef;
        }
        const includeRevoked = url.searchParams.get('includeRevoked') === '1';
        const baseUrl = resolveInviteBaseUrl(req, url.searchParams.get('baseUrl'));
        const invites = store.listInvites({ channelId, includeRevoked }).map((inv) => enrichInvite(inv, baseUrl));
        return sendJson(res, 200, { invites }, req);
      }

      if (method === 'POST' && pathname === '/api/invites') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const scope = body.scope === 'hub' ? 'hub' : 'channel';
        const channelRef = body.channelId || body.channel || null;
        const expiresInHours =
          body.expiresInHours !== undefined && body.expiresInHours !== null && body.expiresInHours !== ''
            ? Number(body.expiresInHours)
            : null;
        const expiresAt =
          body.expiresAt !== undefined && body.expiresAt !== null
            ? Number(body.expiresAt)
            : expiresInHours && Number.isFinite(expiresInHours) && expiresInHours > 0
              ? Date.now() + Math.round(expiresInHours * 3600 * 1000)
              : null;
        const invite = store.createInvite({
          channelId: scope === 'channel' ? channelRef : null,
          scope,
          role: body.role || 'member',
          label: body.label || '',
          defaultAuthorName: body.defaultAuthorName || '',
          expiresAt,
          maxUses: body.maxUses ?? null,
        });
        const baseUrl = resolveInviteBaseUrl(req, body.baseUrl);
        const enriched = enrichInvite(invite, baseUrl);
        return sendJson(res, 201, { invite: enriched, joinUrl: enriched.joinUrl, qrSvg: enriched.qrSvg });
      }

      const inviteDelMatch = pathname.match(/^\/api\/invites\/([^/]+)$/);
      if (inviteDelMatch && method === 'DELETE') {
        if (!assertAdmin(auth, res)) return;
        const inviteId = decodeURIComponent(inviteDelMatch[1]);
        const revoked = store.revokeInvite(inviteId);
        if (!revoked) return sendJson(res, 404, { error: 'Invite not found' });
        closeInviteSockets(inviteId);
        return sendJson(res, 200, { ok: true, id: inviteId });
      }

      if (method === 'GET' && pathname === '/api/nodes') {
        const nodes = auth.isAdmin ? engine.listNodes() : engine.listNodes().map((n) => sanitizeNodeForGuest(n));
        return sendJson(res, 200, { nodes, presence: engine.listPresence() });
      }

      if (method === 'POST' && pathname === '/api/nodes') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const node = engine.createNode(body);
        return sendJson(res, 201, { node });
      }

      if (method === 'GET' && pathname === '/api/usage') {
        if (!assertAdmin(auth, res)) return;
        const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
        const range = url.searchParams.get('range') || 'today';
        const tzRaw = url.searchParams.get('tzOffsetMin');
        const tzOffsetMin = tzRaw !== null && tzRaw !== '' && Number.isFinite(Number(tzRaw)) ? Math.trunc(Number(tzRaw)) : null;
        const snapshot = await engine.getUsageSnapshot({ force, range, tzOffsetMin });
        return sendJson(res, 200, snapshot, req);
      }

      if (method === 'GET' && pathname === '/api/models') {
        const nodeId = url.searchParams.get('node') || null;
        if (url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1') {
          if (auth.isAdmin) {
            await engine.refreshNodeModels(nodeId);
          }
        }
        return sendJson(res, 200, { models: engine.getModelCatalog(nodeId) });
      }

      const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)(\/reconnect|\/refresh-models|\/restart-codex|\/update|\/media|\/uploads|\/files|\/codex-threads)?$/);
      if (nodeMatch) {
        if (!assertAdmin(auth, res)) return;
        const nodeId = decodeURIComponent(nodeMatch[1]);
        if (method === 'GET' && nodeMatch[2] === '/codex-threads') {
          const limit = Number(url.searchParams.get('limit') || 50);
          const cursor = url.searchParams.get('cursor') || null;
          const q = url.searchParams.get('q') || null;
          const result = await engine.listCodexThreads(nodeId, { limit, cursor, searchTerm: q });
          return sendJson(res, 200, result, req);
        }
        if (method === 'PATCH' && !nodeMatch[2]) {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { node: engine.updateNodeConfig(nodeId, body) });
        }
        if (method === 'DELETE' && !nodeMatch[2]) {
          return sendJson(res, 200, engine.deleteNode(nodeId));
        }
        if (method === 'POST' && nodeMatch[2] === '/reconnect') {
          return sendJson(res, 200, { node: engine.reconnectNode(nodeId) });
        }
        if (method === 'POST' && nodeMatch[2] === '/refresh-models') {
          const node = await engine.refreshNodeModels(nodeId);
          return sendJson(res, 200, { node, models: node?.models || [] });
        }
        if (method === 'POST' && nodeMatch[2] === '/restart-codex') {
          const result = await engine.restartNodeCodex(nodeId);
          return sendJson(res, result.ok ? 200 : 502, result);
        }
        if (method === 'POST' && nodeMatch[2] === '/update') {
          const result = await engine.updateRemoteNode(nodeId, { force: true });
          return sendJson(res, result.ok ? 200 : result.unsupported ? 501 : 502, result);
        }
        if (method === 'POST' && nodeMatch[2] === '/uploads') {
          const nodeCfg = config.nodes?.[nodeId];
          if (!nodeCfg) return sendJson(res, 404, { error: `Unknown node: ${nodeId}` });
          const rawName = url.searchParams.get('name') || 'file';
          let saved;
          try {
            if (nodeCfg.transport === 'stdio') {
              saved = await streamUploadedFileToDisk(req, { rawName, uploadDir });
            } else {
              saved = await proxyRemoteNodeUploadStream(req, {
                nodeCfg,
                authToken: config.authToken,
                rawName,
              });
            }
          } catch (err) {
            return sendJson(res, err?.status || 502, { error: err?.message || 'Upload failed' });
          }
          const isImage = Boolean(saved.isImage);
          const previewUrl = isImage
            ? `/api/nodes/${encodeURIComponent(nodeId)}/media?path=${encodeURIComponent(saved.path)}`
            : null;
          const downloadUrl = `/api/nodes/${encodeURIComponent(nodeId)}/files?path=${encodeURIComponent(saved.path)}`;
          return sendJson(res, 201, {
            ok: true,
            nodeId,
            path: saved.path,
            fileName: saved.fileName,
            size: saved.size,
            mime: saved.mime,
            isImage,
            previewUrl,
            downloadUrl,
          });
        }
        if ((method === 'GET' || method === 'HEAD') && nodeMatch[2] === '/files') {
          const nodeCfg = config.nodes?.[nodeId];
          if (!nodeCfg) return sendJson(res, 404, { error: `Unknown node: ${nodeId}` });
          const rawPath = url.searchParams.get('path') || '';
          const cwd = url.searchParams.get('cwd') || nodeCfg.defaultCwd || '';
          if (!rawPath.trim()) return sendJson(res, 400, { error: 'Missing path parameter' });
          if (nodeCfg.transport === 'stdio') {
            serveLocalFileDownload(req, res, { rawPath, cwd });
            return;
          }
          await proxyRemoteNodeFileDownload(req, res, {
            nodeCfg,
            authToken: config.authToken,
            rawPath,
            cwd,
          });
          return;
        }
        if ((method === 'GET' || method === 'HEAD') && nodeMatch[2] === '/media') {
          const nodeCfg = config.nodes?.[nodeId];
          if (!nodeCfg) return sendJson(res, 404, { error: `Unknown node: ${nodeId}` });
          const rawPath = url.searchParams.get('path') || '';
          const cwd = url.searchParams.get('cwd') || nodeCfg.defaultCwd || '';
          const download = url.searchParams.get('download') === '1';
          if (!rawPath.trim()) return sendJson(res, 400, { error: 'Missing path parameter' });
          if (nodeCfg.transport === 'stdio') {
            serveLocalImageMedia(req, res, { rawPath, cwd, download });
            return;
          }
          await proxyRemoteNodeMedia(req, res, {
            nodeCfg,
            authToken: config.authToken,
            rawPath,
            cwd,
            download,
          });
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/presence') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { presence: engine.touchPresence(body) });
      }

      if (method === 'GET' && pathname === '/api/channels') {
        const nodeId = url.searchParams.get('node') || null;
        let channels = store.listChannels({ nodeId }).map((ch) => engine._enrichChannel(ch));
        if (auth.scope === 'channel') {
          channels = channels.filter((c) => c.id === auth.channelId);
        }
        return sendJson(res, 200, { channels }, req);
      }

      if (method === 'POST' && pathname === '/api/channels') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const channel = engine.createChannel(body);
        return sendJson(res, 201, { channel });
      }

      // Channel handoff sub-routes: /api/channels/:id/handoff(/compress)?
      const handoffMatch = pathname.match(/^\/api\/channels\/([^/]+)\/handoff(\/compress)?$/);
      if (handoffMatch && method === 'POST') {
        if (!assertAdmin(auth, res)) return;
        const chRef = decodeURIComponent(handoffMatch[1]);
        const body = await readJsonBody(req);
        if (handoffMatch[2] === '/compress') {
          const result = await engine.compressChannelContext(chRef, {
            mode: body.mode || 'ai',
            compressorModel: body.compressorModel || null,
            instructions: body.instructions || '',
            targetHint: body.targetHint || '',
            maxMessages: body.maxMessages,
          });
          return sendJson(res, 200, result, req);
        }
        const result = await engine.handoffChannelContext(chRef, {
          targetChannel: body.targetChannel || null,
          createNew: Boolean(body.createNew),
          newName: body.newName || null,
          nodeId: body.nodeId || body.node || null,
          cwd: body.cwd || null,
          model: body.model || null,
          models: body.models || null,
          effort: body.effort || null,
          autoGoal: body.autoGoal,
          groupSync: body.groupSync,
          mode: body.mode || 'ai',
          compressorModel: body.compressorModel || null,
          summary: body.summary || null,
          stats: body.stats || null,
          instructions: body.instructions || '',
          autoStart: Boolean(body.autoStart),
          wait: Boolean(body.wait),
          timeoutSec: body.timeoutSec,
          authorKind: body.authorKind || 'owner',
          authorName: body.authorName || null,
          workerNode: body.workerNode || null,
        });
        return sendJson(res, 200, result, req);
      }

      // Channel queue item sub-routes: /api/channels/:id/queue/(pause | :itemId | :itemId/move | :itemId/steer)
      const queueSubMatch = pathname.match(/^\/api\/channels\/([^/]+)\/queue\/([^/]+)(?:\/(move|steer))?$/);
      if (queueSubMatch) {
        const chRef = decodeURIComponent(queueSubMatch[1]);
        const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
        if (!ch) return;
        const seg = decodeURIComponent(queueSubMatch[2]);
        const action = queueSubMatch[3] || null;
        if (seg === 'pause' && !action && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, engine.setQueuePaused(ch.id, Boolean(body.paused)));
        }
        if (!action && method === 'DELETE') {
          return sendJson(res, 200, engine.removeQueuedMessage(ch.id, seg));
        }
        if (action === 'move' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, engine.moveQueuedMessage(ch.id, seg, body.direction || 'up'));
        }
        if (action === 'steer' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.promoteQueuedToSteer(ch.id, seg, body.model || null));
        }
      }

      // Channel participant sub-routes: /api/channels/:id/participants/:nodeId
      const participantMatch = pathname.match(/^\/api\/channels\/([^/]+)\/participants\/([^/]+)$/);
      if (participantMatch && method === 'DELETE') {
        if (!assertAdmin(auth, res)) return;
        const chRef = decodeURIComponent(participantMatch[1]);
        const targetNodeId = decodeURIComponent(participantMatch[2]);
        return sendJson(res, 200, { channel: engine.removeChannelNode(chRef, targetNodeId) });
      }

      const chMatch = pathname.match(
        /^\/api\/channels\/([^/]+)(?:\/(messages|send|steer|interrupt|reset-thread|export|pins|wait|compact|fork|undo|checkpoint|queue|invites|participants|uploads|media|files))?$/
      );
      if (chMatch) {
        const chRef = decodeURIComponent(chMatch[1]);
        const sub = chMatch[2] || null;

        if (sub === 'participants' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          return sendJson(res, 200, { channel: engine.inviteChannelNode(chRef, body) });
        }

        if (sub === 'invites' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const ch = store.getChannel(chRef);
          if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
          const body = await readJsonBody(req);
          const scope = body.scope === 'hub' ? 'hub' : 'channel';
          const expiresInHours =
            body.expiresInHours !== undefined && body.expiresInHours !== null && body.expiresInHours !== ''
              ? Number(body.expiresInHours)
              : null;
          const expiresAt =
            body.expiresAt !== undefined && body.expiresAt !== null
              ? Number(body.expiresAt)
              : expiresInHours && Number.isFinite(expiresInHours) && expiresInHours > 0
                ? Date.now() + Math.round(expiresInHours * 3600 * 1000)
                : null;
          const invite = store.createInvite({
            channelId: scope === 'channel' ? ch.id : null,
            scope,
            role: body.role || 'member',
            label: body.label || '',
            defaultAuthorName: body.defaultAuthorName || '',
            expiresAt,
            maxUses: body.maxUses ?? null,
          });
          const baseUrl = resolveInviteBaseUrl(req, body.baseUrl);
          const enriched = enrichInvite(invite, baseUrl);
          return sendJson(res, 201, { invite: enriched, joinUrl: enriched.joinUrl, qrSvg: enriched.qrSvg });
        }

        if (sub === 'uploads' && method === 'POST') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          const rawName = url.searchParams.get('name') || 'file';
          let saved;
          try {
            saved = await streamUploadedFileToDisk(req, { rawName, uploadDir });
          } catch (err) {
            return sendJson(res, err?.status || 500, { error: err?.message || 'Upload failed' });
          }
          const isImage = Boolean(saved.isImage);
          const isVideo = Boolean(saved.isVideo);
          const previewUrl =
            isImage || isVideo
              ? `/api/channels/${encodeURIComponent(ch.id)}/media?path=${encodeURIComponent(saved.savedName)}`
              : null;
          const downloadUrl = `/api/channels/${encodeURIComponent(ch.id)}/files?path=${encodeURIComponent(saved.savedName)}`;
          return sendJson(res, 201, {
            ok: true,
            channelId: ch.id,
            path: saved.path,
            fileName: saved.fileName,
            savedName: saved.savedName,
            size: saved.size,
            mime: saved.mime,
            isImage,
            isVideo,
            previewUrl,
            downloadUrl,
          });
        }

        if (sub === 'media' && (method === 'GET' || method === 'HEAD')) {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          const rawPath = url.searchParams.get('path') || '';
          const download = url.searchParams.get('download') === '1';
          if (!rawPath.trim()) return sendJson(res, 400, { error: 'Missing path parameter' });
          serveScopedUploadMedia(req, res, { rawPath, uploadDir, download });
          return;
        }

        if (sub === 'files' && (method === 'GET' || method === 'HEAD')) {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          const rawPath = url.searchParams.get('path') || '';
          if (!rawPath.trim()) return sendJson(res, 400, { error: 'Missing path parameter' });
          serveScopedUploadFile(req, res, { rawPath, uploadDir });
          return;
        }

        if (!sub && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          return sendJson(res, 200, { channel: engine._enrichChannel(ch) });
        }
        if (!sub && method === 'PATCH') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          return sendJson(res, 200, { channel: engine.updateChannel(chRef, body) });
        }
        if (!sub && method === 'DELETE') {
          if (!assertAdmin(auth, res)) return;
          const ok = engine.deleteChannel(chRef);
          return sendJson(res, ok ? 200 : 404, { ok });
        }
        if (sub === 'messages' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          const limit = Number(url.searchParams.get('limit') || 80);
          const beforeSeq = url.searchParams.get('beforeSeq');
          const query = url.searchParams.get('q');
          const compact = url.searchParams.get('compact') === '1';
          const rawMessages = store.listMessages(ch.id, {
            limit,
            beforeSeq: beforeSeq ? Number(beforeSeq) : null,
            query: query || null,
          });
          const messages = compact
            ? rawMessages.map((m) =>
                m.status === 'streaming' || !m.activities?.length
                  ? m
                  : { ...m, activities: compactActivitiesForList(m.activities), activitiesCompacted: true }
              )
            : rawMessages;
          return sendJson(res, 200, { channel: engine._enrichChannel(ch), messages }, req);
        }
        if (sub === 'pins' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          return sendJson(res, 200, { pins: engine.listPins(ch.id) });
        }
        if (sub === 'export' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          const format = (url.searchParams.get('format') || 'md').toLowerCase() === 'json' ? 'json' : 'md';
          const pinnedOnly = url.searchParams.get('pinnedOnly') === '1' || url.searchParams.get('pinnedOnly') === 'true';
          const sinceSeqRaw = url.searchParams.get('sinceSeq');
          const sinceSeq = sinceSeqRaw !== null && sinceSeqRaw !== '' ? Number(sinceSeqRaw) : null;
          const limit = Number(url.searchParams.get('limit') || 200);
          const exported = engine.exportChannel(ch.id, { format, pinnedOnly, sinceSeq, limit });

          const rawBase = String(exported.channel.slug || exported.channel.name || exported.channel.id || 'channel').replace(
            /[\r\n"/\\]/g,
            '-'
          );
          const asciiBase =
            rawBase
              .replace(/[^a-zA-Z0-9._-]+/g, '-')
              .replace(/^-+|-+$/g, '') || `channel-${String(exported.channel.id || 'export').slice(0, 8)}`;

          if (format === 'json') {
            const headers = {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            };
            if (url.searchParams.get('download') === '1') {
              headers['Content-Disposition'] = buildContentDisposition(`${rawBase}.json`, 'attachment');
            }
            res.writeHead(200, headers);
            res.end(JSON.stringify({ channel: exported.channel, messages: exported.messages }, null, 2));
            return;
          }

          const utf8Name = encodeURIComponent(`${rawBase}.md`).replace(
            /[!'()*]/g,
            (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
          );
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="${asciiBase}.md"; filename*=UTF-8''${utf8Name}`,
            'Cache-Control': 'no-store',
          });
          res.end(exported.markdown);
          return;
        }
        if (sub === 'send' && method === 'POST') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          const body = await readJsonBody(req);
          const isGuestSession = auth.via === 'session' && !auth.isAdmin;
          const effectiveAuthorKind = isGuestSession ? 'member' : body.authorKind || 'owner';
          const effectiveAuthorName = isGuestSession ? auth.authorName : body.authorName;
          const effectiveAuthorId = isGuestSession ? auth.authorId : body.authorId || null;
          const result = await engine.sendToCodex({
            channel: ch.id,
            node: isGuestSession ? undefined : body.node || body.nodeId,
            cwd: isGuestSession ? undefined : body.cwd,
            model: isGuestSession ? undefined : body.model,
            models: isGuestSession ? undefined : body.models,
            ephemeralModels: Boolean(body.ephemeralModels),
            replyToId: body.replyToId || null,
            effort: isGuestSession ? undefined : body.effort,
            serviceTier: isGuestSession ? undefined : body.serviceTier,
            fast: isGuestSession ? undefined : body.fast,
            sandbox: isGuestSession ? undefined : body.sandbox,
            approvalPolicy: isGuestSession ? undefined : body.approvalPolicy,
            authorKind: effectiveAuthorKind,
            authorName: effectiveAuthorName,
            authorId: effectiveAuthorId,
            workerNode: body.workerNode || null,
            message: body.message,
            mode: body.mode || null,
            maxRounds: body.maxRounds || null,
            verifyCmd: isGuestSession ? null : body.verifyCmd || null,
            criticModel: isGuestSession ? null : body.criticModel || null,
            criticEnabled: isGuestSession ? undefined : body.criticEnabled,
            skill: body.skill || null,
            wait: body.wait !== undefined ? Boolean(body.wait) : false,
            timeoutSec: body.timeoutSec,
            steerIfBusy: Boolean(body.steerIfBusy),
            queueIfBusy: Boolean(body.queueIfBusy),
            noteOnly: Boolean(body.noteOnly),
            forceTrigger: Boolean(body.forceTrigger),
            targetRole: body.targetRole || null,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'queue' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          return sendJson(res, 200, engine.listChannelQueue(ch.id));
        }
        if (sub === 'queue' && method === 'POST') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          const body = await readJsonBody(req);
          const isGuestSession = auth.via === 'session' && !auth.isAdmin;
          const result = await engine.enqueueMessage({
            channel: ch.id,
            node: isGuestSession ? undefined : body.node || body.nodeId,
            cwd: isGuestSession ? undefined : body.cwd,
            model: isGuestSession ? undefined : body.model,
            models: isGuestSession ? undefined : body.models,
            ephemeralModels: Boolean(body.ephemeralModels),
            replyToId: body.replyToId || null,
            effort: isGuestSession ? undefined : body.effort,
            serviceTier: isGuestSession ? undefined : body.serviceTier,
            fast: isGuestSession ? undefined : body.fast,
            sandbox: isGuestSession ? undefined : body.sandbox,
            approvalPolicy: isGuestSession ? undefined : body.approvalPolicy,
            authorKind: isGuestSession ? 'member' : body.authorKind || 'owner',
            authorName: isGuestSession ? auth.authorName : body.authorName,
            authorId: isGuestSession ? auth.authorId : body.authorId || null,
            message: body.message,
            mode: body.mode || null,
            maxRounds: body.maxRounds || null,
            verifyCmd: isGuestSession ? null : body.verifyCmd || null,
            criticModel: isGuestSession ? null : body.criticModel || null,
            criticEnabled: isGuestSession ? undefined : body.criticEnabled,
            skill: body.skill || null,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'queue' && method === 'DELETE') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          return sendJson(res, 200, engine.clearChannelQueue(ch.id));
        }
        if (sub === 'steer' && method === 'POST') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          const body = await readJsonBody(req);
          const isGuestSession = auth.via === 'session' && !auth.isAdmin;
          const result = await engine.steerTurn({
            channelId: ch.id,
            model: body.model || null,
            nodeId: body.nodeId || null,
            authorKind: isGuestSession ? 'member' : body.authorKind || 'owner',
            authorName: isGuestSession ? auth.authorName : body.authorName,
            authorId: isGuestSession ? auth.authorId : body.authorId || null,
            workerNode: body.workerNode || null,
            message: body.message,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'interrupt' && method === 'POST') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: true });
          if (!ch) return;
          const body = await readJsonBody(req);
          const isGuestSession = auth.via === 'session' && !auth.isAdmin;
          const result = await engine.interruptTurn({
            channelId: ch.id,
            model: body.model || null,
            nodeId: body.nodeId || null,
            authorKind: isGuestSession ? 'member' : body.authorKind || 'owner',
            authorName: isGuestSession ? auth.authorName : body.authorName,
            authorId: isGuestSession ? auth.authorId : body.authorId || null,
            workerNode: body.workerNode || null,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'reset-thread' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          const channel = engine.resetChannelThread(chRef, body.model || null, {
            workerNode: body.workerNode || null,
            nodeId: body.nodeId || null,
          });
          return sendJson(res, 200, { channel });
        }
        if (sub === 'wait' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
          const timeoutSec = Number(url.searchParams.get('timeoutSec') || 120);
          const waitForIdle = url.searchParams.get('waitForIdle') !== '0';
          const limit = Number(url.searchParams.get('limit') || 20);
          const result = await engine.waitForChannelActivity(ch.id, { afterSeq, timeoutSec, waitForIdle, limit });
          return sendJson(res, 200, result);
        }
        if (sub === 'compact' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.compactChannel(chRef, body.model || null));
        }
        if (sub === 'fork' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          return sendJson(res, 201, await engine.forkChannel(chRef, body.name || null));
        }
        if (sub === 'undo' && method === 'POST') {
          if (!assertAdmin(auth, res)) return;
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.undoChannelTurn(chRef, body.model || null));
        }
        if (sub === 'checkpoint' && method === 'GET') {
          const ch = resolveAuthorizedChannel(auth, chRef, res, { write: false });
          if (!ch) return;
          return sendJson(res, 200, engine.getChannelCheckpoint(ch.id));
        }
      }

      if (method === 'POST' && pathname === '/api/codex-threads/import') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const result = await engine.importCodexThread({
          nodeId: body.nodeId || body.node || null,
          threadId: body.threadId,
          channelId: body.channelId || null,
          createNew: body.createNew !== undefined ? Boolean(body.createNew) : true,
          name: body.name || null,
          includeHistory: body.includeHistory !== undefined ? Boolean(body.includeHistory) : true,
          sandbox: body.sandbox || null,
          approvalPolicy: body.approvalPolicy || null,
        });
        return sendJson(res, 201, result, req);
      }

      if (method === 'GET' && pathname === '/api/skills') {
        const node = url.searchParams.get('node') || engine._localNodeId();
        const cwd = url.searchParams.get('cwd') || null;
        return sendJson(res, 200, { skills: await engine.listSkills(node, cwd) });
      }

      // Message actions: pin, react, activities, delete
      const msgMatch = pathname.match(/^\/api\/messages\/([^/]+)(?:\/(pin|react|activities))?$/);
      if (msgMatch) {
        const msgId = decodeURIComponent(msgMatch[1]);
        const sub = msgMatch[2] || null;
        const existingMsg = store.getMessage(msgId);
        if (!existingMsg) {
          if (auth.scope === 'channel') return sendJson(res, 403, { error: 'Channel access denied' }, req);
          return sendJson(res, 404, { error: 'Message not found' }, req);
        }
        const ch = resolveAuthorizedChannel(auth, existingMsg.channelId, res, { write: method !== 'GET' });
        if (!ch) return;
        if (sub === 'activities' && method === 'GET') {
          return sendJson(res, 200, { id: existingMsg.id, activities: existingMsg.activities || [] }, req);
        }
        if (sub === 'pin' && method === 'POST') {
          return sendJson(res, 200, { message: engine.togglePin(msgId) }, req);
        }
        if (sub === 'react' && method === 'POST') {
          const body = await readJsonBody(req);
          const actorId = auth.via === 'session' && !auth.isAdmin ? auth.authorId : body.actorId || 'owner';
          return sendJson(res, 200, { message: engine.toggleReaction(msgId, body.emoji, actorId) }, req);
        }
        if (!sub && method === 'DELETE') {
          if (!auth.isAdmin && existingMsg.authorId !== auth.authorId) {
            return sendJson(res, 403, { error: 'Cannot delete another participant message' }, req);
          }
          return sendJson(res, 200, { deleted: engine.deleteMessage(msgId) }, req);
        }
      }

      if (method === 'POST' && pathname === '/api/open-external') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const safeUrl = validateExternalHttpUrl(body.url);
        const result = await openExternal(safeUrl);
        return sendJson(res, 200, result || { ok: true, url: safeUrl }, req);
      }

      // Convenience unified send endpoint for MCP clients (auto-creates channel if needed)
      if (method === 'POST' && pathname === '/api/send') {
        if (!assertAdmin(auth, res)) return;
        const body = await readJsonBody(req);
        const result = await engine.sendToCodex({
          channel: body.channel,
          node: body.node || body.nodeId,
          cwd: body.cwd,
          model: body.model,
          models: body.models,
          ephemeralModels: Boolean(body.ephemeralModels),
          replyToId: body.replyToId || null,
          effort: body.effort,
          serviceTier: body.serviceTier,
          fast: body.fast,
          sandbox: body.sandbox,
          approvalPolicy: body.approvalPolicy,
          authorKind: body.authorKind || 'owner',
          authorName: body.authorName,
          authorId: body.authorId || null,
          workerNode: body.workerNode || null,
          message: body.message,
          mode: body.mode || null,
          maxRounds: body.maxRounds || null,
          verifyCmd: body.verifyCmd || null,
          criticModel: body.criticModel || null,
          criticEnabled: body.criticEnabled,
          skill: body.skill || null,
          wait: body.wait !== undefined ? Boolean(body.wait) : true,
          timeoutSec: body.timeoutSec,
          steerIfBusy: Boolean(body.steerIfBusy),
          queueIfBusy: Boolean(body.queueIfBusy),
          noteOnly: Boolean(body.noteOnly),
          forceTrigger: Boolean(body.forceTrigger),
          targetRole: body.targetRole || null,
        });
        return sendJson(res, 200, result);
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const pending = engine.pendingApprovals.get(approvalId);
        if (auth.role === 'viewer') return sendJson(res, 403, { error: 'Read-only viewer cannot resolve approvals' });
        if (auth.scope === 'channel' && (!pending || pending.channelId !== auth.channelId)) {
          return sendJson(res, 403, { error: 'Approval access denied' });
        }
        const body = await readJsonBody(req);
        const resolvedBy = auth.via === 'session' && !auth.isAdmin ? auth.authorName : body.resolvedBy || 'Owner';
        const result = engine.resolveApproval({
          approvalId,
          decision: body.decision || 'accept',
          resolvedBy,
        });
        return sendJson(res, 200, result);
      }

      // --- Static Discord UI ---
      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = normalize(join(UI_DIR, rel));
        if (safePath.startsWith(UI_DIR) && existsSync(safePath)) {
          const ext = extname(safePath);
          sendBuffer(req, res, 200, readFileSync(safePath), MIME[ext] || 'application/octet-stream', 'no-cache');
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || 'Request failed' });
    }
  });

  // WebSocket server for real-time Discord UI streaming with strict scope isolation
  server.on('upgrade', (req, socket, head) => {
    const url = parseRequestUrl(req);
    if (!url || url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = checkAuth(req, url);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._auth = auth;
      ws._inviteId = auth.inviteId || null;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    uiClients.add(ws);
    const auth = ws._auth || {
      ok: true,
      isAdmin: true,
      scope: 'hub',
      role: 'admin',
      channelId: null,
      inviteId: null,
      authorId: 'owner',
      authorName: 'Owner',
    };
    ws.send(JSON.stringify({ type: 'bootstrap', data: buildBootstrapForAuth(auth), ts: Date.now() }));
    ws.on('close', () => uiClients.delete(ws));
    ws.on('error', () => uiClients.delete(ws));
  });

  const extractEventChannelId = (type, data) => {
    if (!data || typeof data !== 'object') return null;
    if (type === 'channel:upsert' || type === 'channel:delete') return data.id || null;
    if (data.channelId) return data.channelId;
    return null;
  };

  engine.on('event', (payload) => {
    if (uiClients.size === 0) return;
    const { type, data } = payload || {};
    const evChannelId = extractEventChannelId(type, data);
    const isAdminOnlyEvent =
      type === 'usage:update' || type === 'config:update' || type === 'node:added' || type === 'node:removed';
    let fullRaw = null;

    for (const ws of uiClients) {
      if (ws.readyState !== 1) continue;
      const wsAuth = ws._auth;
      if (!wsAuth) continue;

      if (wsAuth.scope === 'hub' && wsAuth.isAdmin) {
        if (!fullRaw) fullRaw = JSON.stringify(payload);
        try {
          ws.send(fullRaw);
        } catch {
          uiClients.delete(ws);
        }
        continue;
      }

      if (isAdminOnlyEvent) continue;
      if (type?.startsWith('approval:') && wsAuth.role === 'viewer') continue;

      if (wsAuth.scope === 'channel') {
        // Strict isolation: only events belonging to the permitted channel!
        if (!evChannelId || evChannelId !== wsAuth.channelId) continue;
        if (!fullRaw) fullRaw = JSON.stringify(payload);
        try {
          ws.send(fullRaw);
        } catch {
          uiClients.delete(ws);
        }
        continue;
      }

      // Hub-scoped non-admin member/viewer
      if (type === 'node:status') {
        try {
          ws.send(JSON.stringify({ ...payload, data: sanitizeNodeForGuest(data) }));
        } catch {
          uiClients.delete(ws);
        }
        continue;
      }
      if (!fullRaw) fullRaw = JSON.stringify(payload);
      try {
        ws.send(fullRaw);
      } catch {
        uiClients.delete(ws);
      }
    }
  });

  const start = () =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        if (writePid) {
          try {
            writeFileSync(PID_PATH, String(process.pid), { mode: 0o600 });
          } catch {
            // ignore
          }
        }
        resolve({ port: config.port, host: config.host, engine, server });
      });
    });

  const stop = async () => {
    engine.stop();
    for (const ws of uiClients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    uiClients.clear();
    wss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
    if (writePid) {
      try {
        unlinkSync(PID_PATH);
      } catch {
        // ignore
      }
    }
  };

  return { server, wss, engine, store, config, start, stop };
}

// Run directly when executed as main entry point
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const hub = createHubServer();
  hub
    .start()
    .then(({ port, host }) => {
      const cfg = hub.config;
      console.log(`[agent-cord] Hub listening on http://${host}:${port}`);
      console.log(`[agent-cord] Local UI:     http://127.0.0.1:${port}`);
      if (cfg.tailscaleIp) {
        console.log(`[agent-cord] Tailscale UI: http://${cfg.tailscaleIp}:${port}/?token=${cfg.authToken}`);
      }
    })
    .catch((err) => {
      console.error('[agent-cord] Failed to start hub:', err.message);
      process.exit(1);
    });

  const shutdown = () => {
    hub.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
