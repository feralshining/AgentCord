import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { DATA_DIR, loadConfig, PID_PATH } from './config.mjs';
import { HubEngine } from './hub-engine.mjs';
import {
  buildContentDisposition,
  extractDownloadFilename,
  MAX_FILE_DOWNLOAD_BYTES,
  MAX_MEDIA_BYTES,
  MAX_UPLOAD_BYTES,
  serveLocalFileDownload,
  serveLocalImageMedia,
  streamUploadedFileToDisk,
} from './media.mjs';
import { buildMcpSnippets } from './mcp-snippets.mjs';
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
} = {}) {
  const engine = new HubEngine({ config, store, retryDelaysMs });

  const checkAuth = (req, url) => {
    if (isDirectLocalRequest(req)) return { ok: true, via: 'loopback' };
    if (!config.authToken) return { ok: false };
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ') && safeEqual(authHeader.slice(7).trim(), config.authToken)) {
      return { ok: true, via: 'bearer' };
    }
    const queryToken = url.searchParams.get('token');
    if (queryToken && safeEqual(queryToken, config.authToken)) {
      return { ok: true, via: 'query' };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ac_token && safeEqual(cookies.ac_token, config.authToken)) {
      return { ok: true, via: 'cookie' };
    }
    return { ok: false };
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
      if (method === 'GET' && pathname === '/api/bootstrap') {
        return sendJson(res, 200, engine.getBootstrapState(), req);
      }

      if (method === 'GET' && pathname === '/api/remote-setup') {
        const hubHost = config.tailscaleIp || '127.0.0.1';
        const hubBase = `http://${hubHost}:${config.port}`;
        const winNode = config.nodes.win;
        const linuxNode = config.nodes.linux;
        const mcpSnippets = buildMcpSnippets({
          hubUrl: hubHost !== '127.0.0.1' ? hubBase : null,
          authToken: hubHost !== '127.0.0.1' ? config.authToken : null,
        });
        return sendJson(res, 200, {
          tailscaleUiUrl: `${hubBase}/?token=${config.authToken}`,
          localUiUrl: `http://127.0.0.1:${config.port}`,
          token: config.authToken,
          windowsCommand:
            `$p="$env:TEMP\\install-agentcord.ps1"; ` +
            `Invoke-WebRequest -UseBasicParsing -Headers @{Authorization="Bearer ${config.authToken}"} "${hubBase}/setup/install-windows.ps1" -OutFile $p; ` +
            `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p -HubUrl "${hubBase}" -Token "${config.authToken}" -Bind "${winNode?.host || '0.0.0.0'}" -Port ${winNode?.port || 4871}`,
          linuxCommand:
            `mkdir -p ~/.agent-cord && ` +
            `curl -fsSL -H "Authorization: Bearer ${config.authToken}" "${hubBase}/setup/remote-node.mjs" -o ~/.agent-cord/remote-node.mjs && ` +
            `AGENT_CORD_TOKEN="${config.authToken}" AGENT_CORD_BIND="${linuxNode?.host || '0.0.0.0'}" AGENT_CORD_PORT="${linuxNode?.port || 4871}" ` +
            `node ~/.agent-cord/remote-node.mjs`,
          mcpSnippets,
        });
      }

      if (method === 'GET' && pathname === '/setup/remote-node.mjs') {
        const scriptPath = join(REMOTE_DIR, 'remote-node.mjs');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/setup/supervisor.mjs') {
        const scriptPath = join(REMOTE_DIR, 'supervisor.mjs');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/setup/install-windows.ps1') {
        const scriptPath = join(REMOTE_DIR, 'install-windows.ps1');
        const content = readFileSync(scriptPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/api/nodes') {
        return sendJson(res, 200, { nodes: engine.listNodes(), presence: engine.listPresence() });
      }

      if (method === 'GET' && pathname === '/api/usage') {
        const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
        const range = url.searchParams.get('range') || 'today';
        const tzRaw = url.searchParams.get('tzOffsetMin');
        const tzOffsetMin = tzRaw !== null && tzRaw !== '' && Number.isFinite(Number(tzRaw)) ? Math.trunc(Number(tzRaw)) : null;
        const snapshot = await engine.getUsageSnapshot({ force, range, tzOffsetMin });
        return sendJson(res, 200, snapshot, req);
      }

      if (method === 'GET' && pathname === '/api/models') {
        const nodeId = url.searchParams.get('node') || null;
        return sendJson(res, 200, { models: engine.getModelCatalog(nodeId) });
      }

      const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)(\/reconnect|\/media|\/uploads|\/files|\/codex-threads)?$/);
      if (nodeMatch) {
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
        if (method === 'POST' && nodeMatch[2] === '/reconnect') {
          return sendJson(res, 200, { node: engine.reconnectNode(nodeId) });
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
        const channels = store.listChannels({ nodeId }).map((ch) => engine._enrichChannel(ch));
        return sendJson(res, 200, { channels }, req);
      }

      if (method === 'POST' && pathname === '/api/channels') {
        const body = await readJsonBody(req);
        const channel = engine.createChannel(body);
        return sendJson(res, 201, { channel });
      }

      // Channel handoff sub-routes: /api/channels/:id/handoff(/compress)?
      const handoffMatch = pathname.match(/^\/api\/channels\/([^/]+)\/handoff(\/compress)?$/);
      if (handoffMatch && method === 'POST') {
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
        const seg = decodeURIComponent(queueSubMatch[2]);
        const action = queueSubMatch[3] || null;
        if (seg === 'pause' && !action && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, engine.setQueuePaused(chRef, Boolean(body.paused)));
        }
        if (!action && method === 'DELETE') {
          return sendJson(res, 200, engine.removeQueuedMessage(chRef, seg));
        }
        if (action === 'move' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, engine.moveQueuedMessage(chRef, seg, body.direction || 'up'));
        }
        if (action === 'steer' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.promoteQueuedToSteer(chRef, seg, body.model || null));
        }
      }

      const chMatch = pathname.match(
        /^\/api\/channels\/([^/]+)(?:\/(messages|send|steer|interrupt|reset-thread|export|pins|wait|compact|fork|undo|checkpoint|queue))?$/
      );
      if (chMatch) {
        const chRef = decodeURIComponent(chMatch[1]);
        const sub = chMatch[2] || null;

        if (!sub && method === 'GET') {
          const ch = store.getChannel(chRef);
          if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
          return sendJson(res, 200, { channel: engine._enrichChannel(ch) });
        }
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { channel: engine.updateChannel(chRef, body) });
        }
        if (!sub && method === 'DELETE') {
          const ok = engine.deleteChannel(chRef);
          return sendJson(res, ok ? 200 : 404, { ok });
        }
        if (sub === 'messages' && method === 'GET') {
          const ch = store.getChannel(chRef);
          if (!ch) return sendJson(res, 404, { error: 'Channel not found' }, req);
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
          return sendJson(res, 200, { pins: engine.listPins(chRef) });
        }
        if (sub === 'export' && method === 'GET') {
          const { channel, markdown } = engine.exportChannelMarkdown(chRef);
          const rawBase = String(channel.slug || channel.name || channel.id || 'channel').replace(/[\r\n"/\\]/g, '-');
          const asciiBase =
            rawBase
              .replace(/[^a-zA-Z0-9._-]+/g, '-')
              .replace(/^-+|-+$/g, '') || `channel-${String(channel.id || 'export').slice(0, 8)}`;
          const utf8Name = encodeURIComponent(`${rawBase}.md`).replace(
            /[!'()*]/g,
            (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
          );
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="${asciiBase}.md"; filename*=UTF-8''${utf8Name}`,
            'Cache-Control': 'no-store',
          });
          res.end(markdown);
          return;
        }
        if (sub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.sendToCodex({
            channel: chRef,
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
            workerNode: body.workerNode || null,
            message: body.message,
            mode: body.mode || null,
            maxRounds: body.maxRounds || null,
            verifyCmd: body.verifyCmd || null,
            criticModel: body.criticModel || null,
            criticEnabled: body.criticEnabled,
            skill: body.skill || null,
            wait: body.wait !== undefined ? Boolean(body.wait) : false,
            timeoutSec: body.timeoutSec,
            steerIfBusy: Boolean(body.steerIfBusy),
            queueIfBusy: Boolean(body.queueIfBusy),
            noteOnly: Boolean(body.noteOnly),
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'queue' && method === 'GET') {
          return sendJson(res, 200, engine.listChannelQueue(chRef));
        }
        if (sub === 'queue' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.enqueueMessage({
            channel: chRef,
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
            message: body.message,
            mode: body.mode || null,
            maxRounds: body.maxRounds || null,
            verifyCmd: body.verifyCmd || null,
            criticModel: body.criticModel || null,
            criticEnabled: body.criticEnabled,
            skill: body.skill || null,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'queue' && method === 'DELETE') {
          return sendJson(res, 200, engine.clearChannelQueue(chRef));
        }
        if (sub === 'steer' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.steerTurn({
            channelId: chRef,
            model: body.model || null,
            authorKind: body.authorKind || 'owner',
            authorName: body.authorName,
            workerNode: body.workerNode || null,
            message: body.message,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'interrupt' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.interruptTurn({
            channelId: chRef,
            model: body.model || null,
            authorKind: body.authorKind || 'owner',
            authorName: body.authorName,
            workerNode: body.workerNode || null,
          });
          return sendJson(res, 200, result);
        }
        if (sub === 'reset-thread' && method === 'POST') {
          const body = await readJsonBody(req);
          const channel = engine.resetChannelThread(chRef, body.model || null, { workerNode: body.workerNode || null });
          return sendJson(res, 200, { channel });
        }
        if (sub === 'wait' && method === 'GET') {
          const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
          const timeoutSec = Number(url.searchParams.get('timeoutSec') || 120);
          const waitForIdle = url.searchParams.get('waitForIdle') !== '0';
          const limit = Number(url.searchParams.get('limit') || 20);
          const result = await engine.waitForChannelActivity(chRef, { afterSeq, timeoutSec, waitForIdle, limit });
          return sendJson(res, 200, result);
        }
        if (sub === 'compact' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.compactChannel(chRef, body.model || null));
        }
        if (sub === 'fork' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 201, await engine.forkChannel(chRef, body.name || null));
        }
        if (sub === 'undo' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.undoChannelTurn(chRef, body.model || null));
        }
        if (sub === 'checkpoint' && method === 'GET') {
          return sendJson(res, 200, engine.getChannelCheckpoint(chRef));
        }
      }

      if (method === 'POST' && pathname === '/api/codex-threads/import') {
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
        if (sub === 'activities' && method === 'GET') {
          const msg = store.getMessage(msgId);
          if (!msg) return sendJson(res, 404, { error: 'Message not found' }, req);
          return sendJson(res, 200, { id: msg.id, activities: msg.activities || [] }, req);
        }
        if (sub === 'pin' && method === 'POST') {
          return sendJson(res, 200, { message: engine.togglePin(msgId) }, req);
        }
        if (sub === 'react' && method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { message: engine.toggleReaction(msgId, body.emoji, body.actorId || 'owner') }, req);
        }
        if (!sub && method === 'DELETE') {
          return sendJson(res, 200, { deleted: engine.deleteMessage(msgId) }, req);
        }
      }

      if (method === 'POST' && pathname === '/api/open-external') {
        const body = await readJsonBody(req);
        const safeUrl = validateExternalHttpUrl(body.url);
        const result = await openExternal(safeUrl);
        return sendJson(res, 200, result || { ok: true, url: safeUrl }, req);
      }

      // Convenience unified send endpoint for MCP clients (auto-creates channel if needed)
      if (method === 'POST' && pathname === '/api/send') {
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
        });
        return sendJson(res, 200, result);
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req);
        const result = engine.resolveApproval({
          approvalId,
          decision: body.decision || 'accept',
          resolvedBy: body.resolvedBy || 'Owner',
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

  // WebSocket server for real-time Discord UI streaming
  const wss = new WebSocketServer({ noServer: true });
  const uiClients = new Set();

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
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    uiClients.add(ws);
    ws.send(JSON.stringify({ type: 'bootstrap', data: engine.getBootstrapState(), ts: Date.now() }));
    ws.on('close', () => uiClients.delete(ws));
    ws.on('error', () => uiClients.delete(ws));
  });

  engine.on('event', (payload) => {
    if (uiClients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of uiClients) {
      if (ws.readyState === 1) {
        try {
          ws.send(raw);
        } catch {
          uiClients.delete(ws);
        }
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
