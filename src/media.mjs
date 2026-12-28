import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_VIDEO_BYTES = 256 * 1024 * 1024; // 256 MB
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024; // 256 MB (any file)
export const MAX_FILE_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MB

export const RASTER_IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
});

export const VIDEO_MIME = Object.freeze({
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
});

export function buildContentDisposition(rawFileName, disposition = 'attachment') {
  const safeRaw = String(rawFileName || 'file').replace(/[\r\n"/\\]/g, '-').trim() || 'file';
  const ext = extname(safeRaw);
  const stem = ext ? safeRaw.slice(0, -ext.length) : safeRaw;
  const asciiStem =
    stem
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'image';
  const asciiExt = ext.replace(/[^a-zA-Z0-9.]/g, '');
  const asciiName = `${asciiStem}${asciiExt}`;
  const utf8Name = encodeURIComponent(safeRaw).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`;
}

export function extractDownloadFilename(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return 'image';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || '');
    } catch {
      // ignore
    }
  }
  s = s.split('#')[0].split('?')[0];
  const parts = s.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || 'image';
}

function stripOuterDelimiters(str) {
  let s = String(str || '').trim();
  if (
    (s.startsWith('<') && s.endsWith('>')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function expandTilde(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return resolve(homedir(), p.slice(2));
  }
  return p;
}

export function normalizeMediaPathInput(rawPath, { isWin = process.platform === 'win32' } = {}) {
  let p = stripOuterDelimiters(rawPath);
  if (!p) return { ok: false, status: 400, error: 'Missing path parameter' };
  if (p.includes('\0')) return { ok: false, status: 400, error: 'Invalid path' };

  // Fix 2-slash Windows file URLs like file://C:/path/to/img.png
  if (/^file:\/\/[A-Za-z]:[\\/]/i.test(p)) {
    p = `file:///${p.slice(7)}`;
  }

  if (/^file:\/\//i.test(p)) {
    try {
      const u = new URL(p);
      u.hash = '';
      u.search = '';
      p = fileURLToPath(u);
    } catch {
      return { ok: false, status: 400, error: 'Invalid file:// URL' };
    }
  }

  // Normalize leading slash(es) before Windows drive letter (e.g. /C:/IMO/... -> C:/IMO/...)
  if (isWin) {
    p = p.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
  }

  return { ok: true, path: expandTilde(p) };
}

export function inspectLocalImageFile(rawPath, { cwd = '' } = {}) {
  const norm = normalizeMediaPathInput(rawPath);
  if (!norm.ok) return norm;
  const p = norm.path;
  const isWin = process.platform === 'win32';
  const normCwd = cwd ? normalizeMediaPathInput(cwd) : null;
  const base = normCwd?.ok ? normCwd.path : homedir();

  const resolveCandidate = (candidate) =>
    isAbsolute(candidate) ? resolve(candidate) : resolve(base || homedir(), candidate);

  const stripLineAnchor = (str) =>
    str
      .replace(/#L?\d+(?:[-:]L?\d+)?$/i, '')
      .replace(/^(.*[^:\\/]):\d+(?:[-:]\d+)?$/, '$1');

  const candidates = [];
  const pushCandidate = (cand) => {
    const resolved = resolveCandidate(cand);
    if (!candidates.includes(resolved)) candidates.push(resolved);
    const stripped = stripLineAnchor(cand);
    if (stripped && stripped !== cand) {
      const resolvedStripped = resolveCandidate(stripped);
      if (!candidates.includes(resolvedStripped)) candidates.push(resolvedStripped);
    }
  };
  pushCandidate(p);
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try {
      const decoded = decodeURIComponent(p);
      if (decoded !== p && !decoded.includes('\0')) {
        const cleanDecoded = isWin ? decoded.replace(/^\/+([A-Za-z]:[\\/])/, '$1') : decoded;
        pushCandidate(cleanDecoded);
      }
    } catch {
      // ignore malformed percent sequence
    }
  }
  if (isWin) {
    const msys = p.match(/^\/([A-Za-z])\/(.+)$/);
    if (msys) {
      pushCandidate(`${msys[1].toUpperCase()}:/${msys[2]}`);
    }
  }

  if (!candidates.some((c) => RASTER_IMAGE_MIME[extname(c).toLowerCase()])) {
    return { ok: false, status: 415, error: 'Unsupported media type (raster images only)' };
  }

  let realPath = null;
  let lastErr = null;
  for (const cand of candidates) {
    try {
      realPath = realpathSync(cand);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!realPath) {
    if (lastErr?.code === 'EACCES' || lastErr?.code === 'EPERM') {
      return { ok: false, status: 403, error: 'Permission denied' };
    }
    return { ok: false, status: 404, error: 'Image file not found' };
  }

  const realExt = extname(realPath).toLowerCase();
  const mime = RASTER_IMAGE_MIME[realExt];
  if (!mime) {
    return { ok: false, status: 415, error: 'Unsupported media type (raster images only)' };
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return { ok: false, status: 404, error: 'Image file not found' };
  }

  if (!st.isFile()) {
    return { ok: false, status: 404, error: 'Not a regular file' };
  }
  if (st.size > MAX_MEDIA_BYTES) {
    return { ok: false, status: 413, error: 'Image exceeds 20 MB limit' };
  }

  return {
    ok: true,
    realPath,
    mime,
    size: st.size,
    fileName: basename(realPath),
  };
}

export function serveLocalImageMedia(req, res, { rawPath, cwd = '', download = false }) {
  const result = inspectLocalImageFile(rawPath, { cwd });
  if (!result.ok) {
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: result.error }));
    return;
  }

  const headers = {
    'Content-Type': result.mime,
    'Content-Length': String(result.size),
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
  };
  if (download) {
    headers['Content-Disposition'] = buildContentDisposition(result.fileName, 'attachment');
  }

  res.writeHead(200, headers);
  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }

  const stream = createReadStream(result.realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Failed to read image file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

export function detectRasterImageSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // PNG
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  // GIF
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return { ext: '.gif', mime: 'image/gif' };
  }
  // WebP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { ext: '.bmp', mime: 'image/bmp' };
  }
  // AVIF (ISO BMFF ftyp box)
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /avif|avis|mif1/i.test(buf.subarray(8, Math.min(buf.length, 32)).toString('ascii'))
  ) {
    return { ext: '.avif', mime: 'image/avif' };
  }
  return null;
}

export function readBinaryBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolveDone, rejectDone) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectDone(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
        err.status = 413;
        fail(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveDone(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err));
  });
}

function sanitizeUploadFilenameParts(rawName, fallbackExt = '') {
  const base = extractDownloadFilename(rawName || 'file');
  const rawExt = extname(base);
  const safeExt = rawExt && /^\.[a-zA-Z0-9._-]{1,16}$/.test(rawExt) ? rawExt : '';
  const rawStem = safeExt ? base.slice(0, -safeExt.length) : base;
  const cleanedStem = rawStem
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const stem = cleanedStem || 'file';
  const ext = safeExt || fallbackExt || '';
  return { stem, ext, fileName: `${stem}${ext}` };
}

export function streamUploadedFileToDisk(req, { rawName = 'file', uploadDir, maxBytes = MAX_UPLOAD_BYTES } = {}) {
  return new Promise((resolveDone, rejectDone) => {
    const contentLength = Number(req.headers?.['content-length'] || 0);
    if (contentLength > maxBytes) {
      const err = new Error(`Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      err.status = 413;
      rejectDone(err);
      return;
    }

    const dir = uploadDir || join(homedir(), '.agent-cord', 'uploads');
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      err.status = 500;
      rejectDone(err);
      return;
    }

    const tmpName = `.upload-${Date.now()}-${randomBytes(6).toString('hex')}.part`;
    const tmpPath = join(dir, tmpName);
    const out = createWriteStream(tmpPath, { mode: 0o600 });

    let total = 0;
    let headBuf = Buffer.alloc(0);
    let settled = false;

    const cleanupTmp = () => {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        out.destroy();
      } catch {
        // ignore
      }
      cleanupTmp();
      rejectDone(err);
    };

    out.on('error', (err) => fail(Object.assign(err, { status: 500 })));

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
        err.status = 413;
        fail(err);
        req.destroy();
        return;
      }
      if (headBuf.length < 32) {
        headBuf = Buffer.concat([headBuf, chunk.subarray(0, 32 - headBuf.length)]);
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on('aborted', () => fail(Object.assign(new Error('Upload aborted'), { status: 400 })));
    req.on('error', (err) => fail(Object.assign(err, { status: 400 })));

    req.on('end', () => {
      if (settled) return;
      out.end();
    });

    out.on('finish', () => {
      if (settled) return;
      if (total === 0) {
        fail(Object.assign(new Error('Empty upload body'), { status: 400 }));
        return;
      }
      const sig = detectRasterImageSignature(headBuf);
      const isImage = Boolean(sig);
      const { fileName, ext } = sanitizeUploadFilenameParts(rawName, isImage ? sig.ext : '');
      const videoMime = !isImage ? VIDEO_MIME[ext.toLowerCase()] || null : null;
      const isVideo = Boolean(videoMime);
      const uniqueName = `${Date.now()}-${randomBytes(4).toString('hex')}-${fileName}`;
      const destPath = join(dir, uniqueName);
      try {
        renameSync(tmpPath, destPath);
      } catch (err) {
        fail(Object.assign(err, { status: 500 }));
        return;
      }
      settled = true;
      resolveDone({
        ok: true,
        path: destPath,
        fileName,
        savedName: uniqueName,
        size: total,
        mime: isImage
          ? sig.mime
          : videoMime ||
            String(req.headers?.['content-type'] || 'application/octet-stream').split(';')[0].trim() ||
            'application/octet-stream',
        isImage,
        isVideo,
      });
    });
  });
}

const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);
const SENSITIVE_BASENAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  'shadow',
  'gshadow',
  'master.passwd',
  'sam',
  'credentials.json',
]);

export function isBlockedSensitiveFilePath(realPath) {
  const norm = String(realPath || '').replace(/\\/g, '/').toLowerCase();
  const base = basename(realPath || '').toLowerCase();
  const ext = extname(base).toLowerCase();
  if (!base) return true;
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith('.env.')) return true;
  if (SENSITIVE_EXTS.has(ext)) return true;
  if (norm.includes('/.ssh/') || norm.includes('/.aws/') || norm.includes('/.gnupg/')) return true;
  if (norm.endsWith('/.kube/config') || norm.endsWith('/.codex/auth.json')) return true;
  if (norm.endsWith('/.agent-cord/config.json') || norm.endsWith('/.agent-cord/cord.db')) return true;
  if (norm.endsWith('/etc/shadow') || norm.endsWith('/etc/master.passwd')) return true;
  return false;
}

export function inspectLocalDownloadFile(rawPath, { cwd = '' } = {}) {
  const norm = normalizeMediaPathInput(rawPath);
  if (!norm.ok) return norm;
  const p = norm.path;
  const isWin = process.platform === 'win32';
  const normCwd = cwd ? normalizeMediaPathInput(cwd) : null;
  const base = normCwd?.ok ? normCwd.path : homedir();

  const resolveCandidate = (candidate) =>
    isAbsolute(candidate) ? resolve(candidate) : resolve(base || homedir(), candidate);

  const stripLineAnchor = (str) =>
    str
      .replace(/#L?\d+(?:[-:]L?\d+)?$/i, '')
      .replace(/^(.*[^:\\/]):\d+(?:[-:]\d+)?$/, '$1');

  const candidates = [];
  const pushCandidate = (cand) => {
    const resolved = resolveCandidate(cand);
    if (!candidates.includes(resolved)) candidates.push(resolved);
    const stripped = stripLineAnchor(cand);
    if (stripped && stripped !== cand) {
      const resolvedStripped = resolveCandidate(stripped);
      if (!candidates.includes(resolvedStripped)) candidates.push(resolvedStripped);
    }
  };
  pushCandidate(p);
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try {
      const decoded = decodeURIComponent(p);
      if (decoded !== p && !decoded.includes('\0')) {
        const cleanDecoded = isWin ? decoded.replace(/^\/+([A-Za-z]:[\\/])/, '$1') : decoded;
        pushCandidate(cleanDecoded);
      }
    } catch {
      // ignore malformed percent sequence
    }
  }
  if (isWin) {
    const msys = p.match(/^\/([A-Za-z])\/(.+)$/);
    if (msys) {
      pushCandidate(`${msys[1].toUpperCase()}:/${msys[2]}`);
    }
  }

  let realPath = null;
  let lastErr = null;
  for (const cand of candidates) {
    try {
      realPath = realpathSync(cand);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!realPath) {
    if (lastErr?.code === 'EACCES' || lastErr?.code === 'EPERM') {
      return { ok: false, status: 403, error: 'Permission denied' };
    }
    return { ok: false, status: 404, error: 'File not found' };
  }

  if (isBlockedSensitiveFilePath(realPath)) {
    return { ok: false, status: 403, error: 'Download blocked for sensitive credential/config file' };
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return { ok: false, status: 404, error: 'File not found' };
  }

  if (!st.isFile()) {
    return { ok: false, status: 404, error: 'Not a regular file' };
  }
  if (st.size > MAX_FILE_DOWNLOAD_BYTES) {
    return { ok: false, status: 413, error: 'File exceeds 256 MB download limit' };
  }

  return {
    ok: true,
    realPath,
    size: st.size,
    fileName: basename(realPath),
  };
}

export function serveLocalFileDownload(req, res, { rawPath, cwd = '' }) {
  const result = inspectLocalDownloadFile(rawPath, { cwd });
  if (!result.ok) {
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: result.error }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(result.size),
    'Content-Disposition': buildContentDisposition(result.fileName, 'attachment'),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }

  const stream = createReadStream(result.realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Failed to read file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

export function isPathInsideDir(targetRealPath, rootDir) {
  if (!targetRealPath || !rootDir) return false;
  let rootReal;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return false;
  }
  const isWin = process.platform === 'win32';
  const a = isWin ? rootReal.toLowerCase() : rootReal;
  const b = isWin ? targetRealPath.toLowerCase() : targetRealPath;
  const rel = relative(a, b);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

export function inspectScopedUploadFile(rawPath, { uploadDir, mediaOnly = false } = {}) {
  const norm = normalizeMediaPathInput(rawPath);
  if (!norm.ok) return norm;
  if (!uploadDir) return { ok: false, status: 500, error: 'Upload directory not configured' };

  try {
    mkdirSync(uploadDir, { recursive: true });
  } catch {
    // ignore
  }

  let rootReal;
  try {
    rootReal = realpathSync(uploadDir);
  } catch {
    return { ok: false, status: 404, error: 'Upload directory unavailable' };
  }

  const p = norm.path;
  const candidate = isAbsolute(p) ? resolve(p) : resolve(rootReal, p);

  // Quick pre-check before touching disk outside uploadDir
  const isWin = process.platform === 'win32';
  const preRel = relative(isWin ? rootReal.toLowerCase() : rootReal, isWin ? candidate.toLowerCase() : candidate);
  if (!preRel || preRel.startsWith('..') || isAbsolute(preRel)) {
    return { ok: false, status: 403, error: 'Access denied: path outside upload directory' };
  }

  let realPath;
  try {
    realPath = realpathSync(candidate);
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      return { ok: false, status: 403, error: 'Permission denied' };
    }
    return { ok: false, status: 404, error: 'File not found' };
  }

  if (!isPathInsideDir(realPath, rootReal)) {
    return { ok: false, status: 403, error: 'Access denied: path outside upload directory' };
  }

  if (isBlockedSensitiveFilePath(realPath)) {
    return { ok: false, status: 403, error: 'Download blocked for sensitive file' };
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return { ok: false, status: 404, error: 'File not found' };
  }
  if (!st.isFile()) return { ok: false, status: 404, error: 'Not a regular file' };

  const ext = extname(realPath).toLowerCase();
  const imgMime = RASTER_IMAGE_MIME[ext] || null;
  const vidMime = VIDEO_MIME[ext] || null;

  if (mediaOnly) {
    if (!imgMime && !vidMime) {
      return { ok: false, status: 415, error: 'Unsupported media type (raster images and mp4/mov/webm videos only)' };
    }
    const maxBytes = vidMime ? MAX_VIDEO_BYTES : MAX_MEDIA_BYTES;
    if (st.size > maxBytes) {
      return { ok: false, status: 413, error: 'Media exceeds size limit' };
    }
    return {
      ok: true,
      realPath,
      size: st.size,
      fileName: basename(realPath),
      mime: imgMime || vidMime,
      isVideo: Boolean(vidMime),
      isImage: Boolean(imgMime),
    };
  }

  if (st.size > MAX_FILE_DOWNLOAD_BYTES) {
    return { ok: false, status: 413, error: 'File exceeds 256 MB download limit' };
  }
  return {
    ok: true,
    realPath,
    size: st.size,
    fileName: basename(realPath),
    mime: imgMime || vidMime || 'application/octet-stream',
    isVideo: Boolean(vidMime),
    isImage: Boolean(imgMime),
  };
}

export function serveScopedUploadMedia(req, res, { rawPath, uploadDir, download = false }) {
  const result = inspectScopedUploadFile(rawPath, { uploadDir, mediaOnly: true });
  if (!result.ok) {
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: result.error }));
    return;
  }

  const rangeHeader = req.headers?.range;
  const baseHeaders = {
    'Content-Type': result.mime,
    'Cache-Control': 'private, max-age=300',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
  };
  if (download) {
    baseHeaders['Content-Disposition'] = buildContentDisposition(result.fileName, 'attachment');
  }

  let start = 0;
  let end = result.size - 1;
  let statusCode = 200;

  if (rangeHeader && /^bytes=\d*-\d*$/i.test(String(rangeHeader).trim()) && result.size > 0) {
    const [rawStart, rawEnd] = String(rangeHeader).trim().slice(6).split('-');
    if (rawStart === '' && rawEnd !== '') {
      const suffixLen = Math.min(Number(rawEnd), result.size);
      start = Math.max(0, result.size - suffixLen);
      end = result.size - 1;
    } else {
      start = rawStart ? Number(rawStart) : 0;
      end = rawEnd ? Math.min(Number(rawEnd), result.size - 1) : result.size - 1;
    }
    if (start > end || start >= result.size || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${result.size}` });
      res.end();
      return;
    }
    statusCode = 206;
    baseHeaders['Content-Range'] = `bytes ${start}-${end}/${result.size}`;
  }

  baseHeaders['Content-Length'] = String(result.size === 0 ? 0 : end - start + 1);
  res.writeHead(statusCode, baseHeaders);
  if ((req.method || 'GET').toUpperCase() === 'HEAD' || result.size === 0) {
    res.end();
    return;
  }

  const stream = createReadStream(result.realPath, { start, end });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Failed to read media file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

export function serveScopedUploadFile(req, res, { rawPath, uploadDir }) {
  const result = inspectScopedUploadFile(rawPath, { uploadDir, mediaOnly: false });
  if (!result.ok) {
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: result.error }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(result.size),
    'Content-Disposition': buildContentDisposition(result.fileName, 'attachment'),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }

  const stream = createReadStream(result.realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Failed to read file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}
