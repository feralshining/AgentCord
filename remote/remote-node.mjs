#!/usr/bin/env node
/**
 * AgentCord Remote Node Bridge (Zero-dependency, Windows & Linux)
 *
 * Bridges a persistent local `codex app-server --listen stdio://` over
 * an authenticated WebSocket endpoint (`ws://<bind>:<port>/ws`) + `/health`.
 *
 * Usage:
 *   AGENT_CORD_TOKEN=<token> AGENT_CORD_BIND=0.0.0.0 AGENT_CORD_PORT=4871 node remote-node.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { arch, homedir, hostname, platform } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIND = process.env.AGENT_CORD_BIND || '0.0.0.0';
const PORT = Number(process.env.AGENT_CORD_PORT || 4871);
const TOKEN = (process.env.AGENT_CORD_TOKEN || '').trim();
const DEFAULT_CWD = process.env.AGENT_CORD_CWD || homedir();
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_DIR = dirname(SELF_PATH);
const SUPERVISOR_PATH = join(SELF_DIR, 'supervisor.mjs');
const IS_GIT_CHECKOUT = existsSync(join(SELF_DIR, '..', '.git'));
const SELF_UPDATE_ENABLED =
  process.env.AGENT_CORD_AUTO_UPDATE !== '0' &&
  (process.env.AGENT_CORD_ALLOW_GIT_SELF_UPDATE === '1' || !IS_GIT_CHECKOUT);

function computeFileSha256(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

const SELF_HASH = computeFileSha256(SELF_PATH);
let SUPERVISOR_HASH = computeFileSha256(SUPERVISOR_PATH);
let pendingSelfUpdateRestart = false;

if (!TOKEN) {
  console.error('[agent-cord-node] ERROR: AGENT_CORD_TOKEN environment variable is required.');
  process.exit(1);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function checkAuth(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), TOKEN)) return true;
  const q = url.searchParams.get('token');
  if (q && safeEqual(q, TOKEN)) return true;
  return false;
}

function parseVersionTuple(v) {
  return String(v || '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((n) => Number(n) || 0);
}

function compareVersionDesc(a, b) {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] || 0) - (va[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isWindowsAppsPath(p) {
  return /[\\/]WindowsApps[\\/]/i.test(String(p || ''));
}

function findCodeModeHost(codexBin) {
  if (!codexBin || !/[\\/]/.test(codexBin)) return null;
  const hostName = platform() === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host';
  let resolvedBin = codexBin;
  try {
    if (existsSync(codexBin)) resolvedBin = realpathSync(codexBin);
  } catch {
    // keep raw path
  }
  const bases = resolvedBin !== codexBin ? [dirname(resolvedBin), dirname(codexBin)] : [dirname(codexBin)];
  const checked = new Set();
  const tryPath = (cand) => {
    if (!cand || checked.has(cand)) return null;
    checked.add(cand);
    try {
      if (existsSync(cand)) return cand;
    } catch {
      // ignore
    }
    return null;
  };
  for (const dir of bases) {
    for (const rel of [
      hostName,
      join('bin', hostName),
      join('..', 'bin', hostName),
      join('..', '..', 'bin', hostName),
      join('..', '..', '..', 'bin', hostName),
    ]) {
      const hit = tryPath(resolve(dir, rel));
      if (hit) return hit;
    }
    try {
      const scopeDir = resolve(dir, '..', '..');
      if (existsSync(scopeDir) && basename(scopeDir).toLowerCase() === '@openai') {
        for (const pkg of readdirSync(scopeDir)) {
          if (!/^codex-/i.test(pkg)) continue;
          const vendorDir = join(scopeDir, pkg, 'vendor');
          if (!existsSync(vendorDir)) continue;
          for (const triple of readdirSync(vendorDir)) {
            const hit = tryPath(join(vendorDir, triple, 'bin', hostName));
            if (hit) return hit;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function detectWindowsAppxCodexBins() {
  const results = [];
  const pushHit = (p) => {
    if (p && existsSync(p) && !results.includes(p)) results.push(p);
  };
  // 1. PowerShell Get-AppxPackage works even when C:\Program Files\WindowsApps denies directory listing
  try {
    const psScript = [
      "$pkgs = @(Get-AppxPackage | Where-Object { $_.Name -like '*Codex*' -or $_.PackageFamilyName -like '*Codex*' })",
      '$hits = @(foreach ($p in $pkgs) {',
      '  if (-not $p.InstallLocation -or -not (Test-Path -LiteralPath $p.InstallLocation -PathType Container)) { continue }',
      "  $direct = Join-Path $p.InstallLocation 'app\\resources\\codex.exe'",
      '  $ver = try { [version]$p.Version } catch { [version]"0.0.0.0" }',
      '  if (Test-Path -LiteralPath $direct -PathType Leaf) {',
      "    [pscustomobject]@{ Path=$direct; Preferred=$true; Primary=($p.Name -like '*PrimaryRuntime*'); Ver=$ver }",
      '  } else {',
      "    foreach ($f in @(Get-ChildItem -LiteralPath $p.InstallLocation -Filter 'codex.exe' -File -Recurse -ErrorAction SilentlyContinue)) {",
      "      [pscustomobject]@{ Path=$f.FullName; Preferred=($f.FullName -like '*\\app\\resources\\codex.exe'); Primary=($p.Name -like '*PrimaryRuntime*'); Ver=$ver }",
      '    }',
      '  }',
      '})',
      "$hits | Sort-Object @{Expression='Preferred';Descending=$true}, @{Expression='Primary';Descending=$false}, @{Expression='Ver';Descending=$true} | ForEach-Object { Write-Output $_.Path }",
    ].join('; ');
    const psBin = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const probe = spawnSync(
      existsSync(psBin) ? psBin : 'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', timeout: 12_000, windowsHide: true }
    );
    for (const line of (probe.stdout || '').trim().split(/\r?\n/)) {
      pushHit(line.trim());
    }
  } catch {
    // ignore and try direct WindowsApps directory scan
  }

  // 2. Fallback: scan Program Files\WindowsApps directly when readable
  try {
    const winAppsDir = join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
    if (existsSync(winAppsDir)) {
      const dirs = readdirSync(winAppsDir)
        .filter((d) => /^OpenAI\.Codex_/i.test(d))
        .sort((a, b) => {
          const pa = /PrimaryRuntime/i.test(a) ? 1 : 0;
          const pb = /PrimaryRuntime/i.test(b) ? 1 : 0;
          if (pa !== pb) return pa - pb;
          return compareVersionDesc(a.split('_')[1], b.split('_')[1]);
        });
      for (const dir of dirs) {
        pushHit(join(winAppsDir, dir, 'app', 'resources', 'codex.exe'));
      }
    }
  } catch {
    // ignore permission errors on WindowsApps
  }
  return results;
}

function detectCodexBin() {
  if (process.env.AGENT_CORD_CODEX_BIN && existsSync(process.env.AGENT_CORD_CODEX_BIN)) {
    return process.env.AGENT_CORD_CODEX_BIN;
  }
  const isWin = platform() === 'win32';
  const userHome = process.env.USERPROFILE || homedir();
  const candidates = [];
  const pushUnique = (p) => {
    if (p && existsSync(p) && !candidates.includes(p)) candidates.push(p);
  };

  if (isWin) {
    // 1. Codex Desktop runtime bins under %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe
    try {
      const codexBinRoot = join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
      if (existsSync(codexBinRoot)) {
        for (const entry of readdirSync(codexBinRoot)) {
          pushUnique(join(codexBinRoot, entry, 'codex.exe'));
        }
      }
    } catch {
      // ignore
    }
    // 2. VS Code / Antigravity Codex extension bins
    for (const extRoot of [join(userHome, '.vscode', 'extensions'), join(userHome, '.antigravity', 'extensions')]) {
      try {
        if (!existsSync(extRoot)) continue;
        for (const entry of readdirSync(extRoot)) {
          if (!/^openai\.(chatgpt|codex)/i.test(entry)) continue;
          pushUnique(join(extRoot, entry, 'bin', 'windows-x86_64', 'codex.exe'));
          pushUnique(join(extRoot, entry, 'bin', 'windows-aarch64', 'codex.exe'));
        }
      } catch {
        // ignore
      }
    }
    // 3. Standard user-level Codex installs
    for (const p of [
      join(userHome, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
      join(userHome, '.codex', '.sandbox-bin', 'codex.exe'),
      join(process.env.APPDATA || '', 'npm', 'codex.cmd'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'codex', 'codex.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'codex.exe'),
      join(userHome, '.cargo', 'bin', 'codex.exe'),
      join(userHome, '.local', 'bin', 'codex.exe'),
    ]) {
      pushUnique(p);
    }
    for (const appxBin of detectWindowsAppxCodexBins()) {
      pushUnique(appxBin);
    }
  } else {
    for (const p of [
      join(homedir(), '.local', 'bin', 'codex'),
      join(homedir(), '.npm-global', 'bin', 'codex'),
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      join(homedir(), '.cargo', 'bin', 'codex'),
    ]) {
      pushUnique(p);
    }
  }

  // Probe PATH via where / which so npm/winget/nvm shims are discovered automatically
  try {
    const probe = spawnSync(isWin ? 'where.exe' : 'which', ['codex'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    for (const line of (probe.stdout || '').trim().split(/\r?\n/)) {
      pushUnique(line.trim());
    }
  } catch {
    // ignore
  }

  // Pick the best runnable binary:
  // 1) companion codex-code-mode-host present (required for code_mode_only models)
  // 2) highest codex version
  // 3) non-MSIX user-level runtime preferred on ties (immune to Windows Store folder replacement)
  const runnable = [];
  for (const p of candidates) {
    const ver = probeBinaryVersion(p);
    if (ver) {
      runnable.push({
        path: p,
        version: ver,
        hasHost: Boolean(findCodeModeHost(p)),
        isMsix: isWindowsAppsPath(p),
      });
    }
  }
  if (runnable.length > 0) {
    runnable.sort((a, b) => {
      if (a.hasHost !== b.hasHost) return Number(b.hasHost) - Number(a.hasHost);
      const verDiff = compareVersionDesc(a.version, b.version);
      if (verDiff !== 0) return verDiff;
      if (a.isMsix !== b.isMsix) return Number(a.isMsix) - Number(b.isMsix);
      return 0;
    });
    return runnable[0].path;
  }
  if (candidates.length > 0) return candidates[0];
  return isWin ? 'codex.cmd' : 'codex';
}

function detectAgyBin() {
  if (process.env.AGENT_CORD_AGY_BIN && existsSync(process.env.AGENT_CORD_AGY_BIN)) {
    return process.env.AGENT_CORD_AGY_BIN;
  }
  const isWin = platform() === 'win32';
  const candidates = isWin
    ? [
        join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe'),
        join(process.env.USERPROFILE || homedir(), '.local', 'bin', 'agy.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
      ];
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  try {
    const probe = spawnSync(isWin ? 'where.exe' : 'which', ['agy'], { encoding: 'utf8', timeout: 3000 });
    const first = (probe.stdout || '').trim().split(/\r?\n/).find((line) => line.trim() && existsSync(line.trim()));
    if (first) return first.trim();
  } catch {
    // ignore
  }
  return null;
}

function resolveNodeScriptSpawn(bin, args) {
  if (platform() === 'win32' && /\.(mjs|cjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, args: [bin, ...args], isJsScript: true };
  }
  return { cmd: bin, args, isJsScript: false };
}

function probeBinaryVersion(bin) {
  if (!bin) return null;
  try {
    const launch = resolveNodeScriptSpawn(bin, ['--version']);
    const res = spawnSync(launch.cmd, launch.args, {
      encoding: 'utf8',
      timeout: 5000,
      shell: !launch.isJsScript && platform() === 'win32' && /\.(cmd|bat)$/i.test(bin),
    });
    if (res.status !== 0) return null;
    return (res.stdout || res.stderr || '').trim().split('\n')[0] || 'unknown';
  } catch {
    return null;
  }
}

// --- Minimal RFC6455 WebSocket Frame Codec ---
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsClient {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.closed = false;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._close());
    socket.on('error', () => this._close());
  }

  sendText(str) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0x1, Buffer.from(str, 'utf8')));
  }

  sendPong(payload) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0xa, payload));
  }

  sendPing(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0x9, payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      const codeBuf = Buffer.alloc(2);
      codeBuf.writeUInt16BE(code, 0);
      const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), 'utf8') : Buffer.alloc(0);
      this.socket.write(encodeWsFrame(0x8, Buffer.concat([codeBuf, reasonBuf])));
    } catch {
      // ignore
    }
    this.socket.end();
    this._close();
  }

  _close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(this);
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buf.length < 4) return;
        payloadLen = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(32 * 1024 * 1024)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + payloadLen) return;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.buf = this.buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        this.sendPong(payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const kind = this.fragOpcode;
          this.fragChunks = [];
          this.fragOpcode = null;
          if (kind === 0x1) this.onMessage?.(full.toString('utf8'));
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.onMessage?.(payload.toString('utf8'));
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      }
    }
  }
}

// --- Persistent Codex App-Server Supervisor & Remote AGY Pool ---
let CODEX_BIN = detectCodexBin();
let CODEX_VERSION = probeBinaryVersion(CODEX_BIN) || 'unknown';
let CODEX_CODE_MODE_HOST = findCodeModeHost(CODEX_BIN);
const AGY_BIN = detectAgyBin();
const AGY_VERSION = probeBinaryVersion(AGY_BIN);
const agyWorkers = new Set();

function getCodexBinaryHealth() {
  const codexBinExists = Boolean(CODEX_BIN && (!/[\\/]/.test(CODEX_BIN) || existsSync(CODEX_BIN)));
  const currentHost = CODEX_CODE_MODE_HOST && existsSync(CODEX_CODE_MODE_HOST)
    ? CODEX_CODE_MODE_HOST
    : findCodeModeHost(CODEX_BIN);
  if (currentHost && !CODEX_CODE_MODE_HOST) {
    CODEX_CODE_MODE_HOST = currentHost;
  }
  return {
    codexBin: CODEX_BIN,
    codexVersion: CODEX_VERSION,
    codexBinExists,
    codeModeHostPath: currentHost || CODEX_CODE_MODE_HOST || null,
    codeModeHostExists: Boolean(currentHost && existsSync(currentHost)),
  };
}

function refreshCodexBinIfNeeded(force = false) {
  const missingBin =
    !CODEX_BIN ||
    CODEX_BIN === 'codex.cmd' ||
    CODEX_BIN === 'codex' ||
    (/[\\/]/.test(CODEX_BIN) && !existsSync(CODEX_BIN));
  const missingHost = Boolean(CODEX_CODE_MODE_HOST && !existsSync(CODEX_CODE_MODE_HOST));
  if (!force && !missingBin && !missingHost) return false;
  const prevBin = CODEX_BIN;
  const prevHost = CODEX_CODE_MODE_HOST;
  const next = detectCodexBin();
  if (next) {
    CODEX_BIN = next;
    CODEX_VERSION = probeBinaryVersion(CODEX_BIN) || 'unknown';
    CODEX_CODE_MODE_HOST = findCodeModeHost(CODEX_BIN);
    if (next !== prevBin || CODEX_CODE_MODE_HOST !== prevHost) {
      console.log(`[agent-cord-node] Updated codexBin: ${prevBin} -> ${next} (host=${CODEX_CODE_MODE_HOST || 'none'})`);
      return true;
    }
  } else if (CODEX_VERSION === 'unknown') {
    CODEX_VERSION = probeBinaryVersion(CODEX_BIN) || 'unknown';
  }
  return false;
}

let child = null;
let stdoutBuf = '';
let cachedInitResult = null;
let pendingInitRpcId = null;
const activeTurnIds = new Set();
let pendingCodexRestartReason = null;
const clients = new Set();

function broadcast(line) {
  for (const c of clients) {
    c.sendText(line);
  }
}

function restartCodexAppServer(reason = 'manual') {
  pendingCodexRestartReason = null;
  activeTurnIds.clear();
  refreshCodexBinIfNeeded(true);
  if (child) {
    const oldChild = child;
    child = null;
    cachedInitResult = null;
    pendingInitRpcId = null;
    stdoutBuf = '';
    try {
      oldChild.stdin?.end();
      oldChild.kill('SIGTERM');
    } catch {
      // ignore
    }
  } else {
    cachedInitResult = null;
    pendingInitRpcId = null;
    stdoutBuf = '';
  }
  console.log(`[agent-cord-node] Restarting codex app-server (${reason}) -> ${CODEX_BIN} (${CODEX_VERSION})`);
  for (const c of [...clients]) {
    c.close(1012, `codex-app-server restarted (${reason})`);
  }
  return getCodexBinaryHealth();
}

function checkStaleCodexBinary() {
  if (!child || child.killed || child.exitCode !== null) return null;
  const explicitEnv = process.env.AGENT_CORD_CODEX_BIN;
  if (explicitEnv && existsSync(explicitEnv) && CODEX_BIN === explicitEnv) return null;

  if (/[\\/]/.test(CODEX_BIN) && !existsSync(CODEX_BIN)) {
    return 'codex binary removed from disk (package update)';
  }
  if (CODEX_CODE_MODE_HOST && !existsSync(CODEX_CODE_MODE_HOST)) {
    return 'codex-code-mode-host removed from disk (package update)';
  }
  if (!CODEX_CODE_MODE_HOST && isWindowsAppsPath(CODEX_BIN)) {
    const hostNow = findCodeModeHost(CODEX_BIN);
    if (hostNow) {
      CODEX_CODE_MODE_HOST = hostNow;
    } else {
      const candidate = detectCodexBin();
      if (candidate && candidate !== CODEX_BIN && findCodeModeHost(candidate)) {
        return 'better codex binary with code-mode-host available';
      }
    }
  }
  return null;
}

function buildRemoteAppServerArgs() {
  const args = ['app-server'];
  try {
    const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
    const cfgPath = join(codexHome, 'config.toml');
    if (existsSync(cfgPath)) {
      const cfgText = readFileSync(cfgPath, 'utf8');
      if (/^\s*\[plugins\.["']?agent-bridge@agent-bridge["']?\]/m.test(cfgText)) {
        args.push('-c', 'plugins.agent-bridge@agent-bridge.enabled=false');
      }
      if (/^\s*\[mcp_servers\.["']?agent-bridge["']?\]/m.test(cfgText)) {
        args.push('-c', 'mcp_servers.agent-bridge.enabled=false');
      }
      // Remote workers must not recurse back into AgentCord (guarantees max delegation depth <= 1)
      if (/^\s*\[mcp_servers\.["']?agent-cord["']?\]/m.test(cfgText)) {
        args.push('-c', 'mcp_servers.agent-cord.enabled=false');
      }
    }
  } catch {
    // ignore unreadable config.toml
  }
  args.push('--listen', 'stdio://');
  return args;
}

function buildChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Never leak remote-node daemon's own bind/port/cwd into child workers or their MCP servers
  delete env.AGENT_CORD_PORT;
  delete env.AGENT_CORD_BIND;
  delete env.AGENT_CORD_CWD;
  return env;
}

function ensureAppServer() {
  if (child && !child.killed && child.exitCode === null) return child;
  cachedInitResult = null;
  pendingInitRpcId = null;
  stdoutBuf = '';
  refreshCodexBinIfNeeded(false);

  const appServerArgs = buildRemoteAppServerArgs();
  const launch = resolveNodeScriptSpawn(CODEX_BIN, appServerArgs);
  const needsShell = !launch.isJsScript && platform() === 'win32' && /\.(cmd|bat)$/i.test(CODEX_BIN);
  console.log(`[agent-cord-node] Spawning ${CODEX_BIN} ${appServerArgs.join(' ')} (cwd=${DEFAULT_CWD})`);
  const spawned = spawn(launch.cmd, launch.args, {
    cwd: existsSync(DEFAULT_CWD) ? DEFAULT_CWD : process.cwd(),
    env: buildChildEnv({ AGENT_CORD_WORKER: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: needsShell,
    windowsHide: true,
  });
  child = spawned;

  spawned.stdin?.on('error', () => {});

  spawned.on('error', (err) => {
    console.error(`[agent-cord-node] Failed to spawn ${CODEX_BIN}: ${err.message}`);
    if (child === spawned) {
      child = null;
      cachedInitResult = null;
      pendingInitRpcId = null;
    }
    refreshCodexBinIfNeeded(true);
  });

  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null;
      }
      if (parsed) {
        if (pendingInitRpcId !== null && parsed.id === pendingInitRpcId && parsed.result !== undefined) {
          cachedInitResult = parsed.result;
          pendingInitRpcId = null;
        }
        if (parsed.method === 'turn/started') {
          const k = parsed.params?.turn?.id || parsed.params?.threadId;
          if (k) activeTurnIds.add(String(k));
        } else if (parsed.method === 'turn/completed') {
          const k1 = parsed.params?.turn?.id;
          const k2 = parsed.params?.threadId;
          if (k1) activeTurnIds.delete(String(k1));
          if (k2) activeTurnIds.delete(String(k2));
          if (activeTurnIds.size === 0 && pendingSelfUpdateRestart) {
            setTimeout(() => {
              if (activeTurnIds.size === 0 && pendingSelfUpdateRestart) {
                shutdown('self-update');
              }
            }, 300).unref?.();
          } else if (activeTurnIds.size === 0 && pendingCodexRestartReason) {
            const reason = pendingCodexRestartReason;
            setTimeout(() => {
              if (activeTurnIds.size === 0 && pendingCodexRestartReason) {
                restartCodexAppServer(reason);
              }
            }, 300).unref?.();
          }
        }
      }
      broadcast(line);
    }
  });

  spawned.stderr.setEncoding('utf8');
  spawned.stderr.on('data', (chunk) => {
    const text = chunk.trim();
    if (text) console.error(`[codex-stderr] ${text}`);
  });

  spawned.on('exit', (code, signal) => {
    console.warn(`[agent-cord-node] codex app-server exited (code=${code}, signal=${signal})`);
    if (child === spawned) {
      child = null;
      cachedInitResult = null;
      pendingInitRpcId = null;
      activeTurnIds.clear();
    }
    if (code !== 0) refreshCodexBinIfNeeded(true);
  });

  return spawned;
}

function handleClientJsonRpc(client, rawText) {
  const proc = ensureAppServer();
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }

    // Smooth reconnect: replay cached initialize result if codex app-server is already initialized
    if (msg.method === 'initialize' && msg.id !== undefined) {
      if (cachedInitResult !== null) {
        client.sendText(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: cachedInitResult }));
        continue;
      }
      pendingInitRpcId = msg.id;
    } else if (msg.method === 'initialized' && msg.id === undefined && cachedInitResult !== null) {
      // Already initialized on the underlying app-server
      continue;
    }

    if (proc.stdin && proc.stdin.writable) {
      proc.stdin.write(trimmed + '\n');
    }
  }
}

// --- Safe Local Raster Image Serving (/media) ---
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const RASTER_IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
});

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

function expandTildePath(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return resolve(homedir(), p.slice(2));
  }
  return p;
}

function normalizeRemotePath(raw, isWin) {
  let p = stripOuterDelimiters(raw);
  if (!p) return { ok: false, status: 400, error: 'Missing path parameter' };
  if (p.includes('\0')) return { ok: false, status: 400, error: 'Invalid path' };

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

  if (isWin) {
    p = p.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
  }

  return { ok: true, path: expandTildePath(p) };
}

function serveMediaRequest(req, res, url) {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  const isWin = platform() === 'win32';
  const norm = normalizeRemotePath(url.searchParams.get('path') || '', isWin);
  if (!norm.ok) {
    res.writeHead(norm.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: norm.error }));
    return;
  }
  const p = norm.path;
  const rawCwd = stripOuterDelimiters(url.searchParams.get('cwd') || '');
  const normCwd = rawCwd ? normalizeRemotePath(rawCwd, isWin) : null;
  const baseCwd = normCwd?.ok ? normCwd.path : DEFAULT_CWD;

  const resolveCandidate = (candidate) => (isAbsolute(candidate) ? resolve(candidate) : resolve(baseCwd, candidate));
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
    res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Unsupported media type (raster images only)' }));
    return;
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
    const status = lastErr?.code === 'EACCES' || lastErr?.code === 'EPERM' ? 403 : 404;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: status === 403 ? 'Permission denied' : 'Image file not found' }));
    return;
  }

  const mime = RASTER_IMAGE_MIME[extname(realPath).toLowerCase()];
  if (!mime) {
    res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Unsupported media type (raster images only)' }));
    return;
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Image file not found' }));
    return;
  }

  if (!st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Not a regular file' }));
    return;
  }
  if (st.size > MAX_MEDIA_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Image exceeds 20 MB limit' }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(st.size),
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to read image file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

// --- Safe Local Streaming File Upload (/upload — any file up to 256 MB) ---
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const UPLOAD_DIR = process.env.AGENT_CORD_UPLOAD_DIR || join(homedir(), '.agent-cord', 'uploads');

function detectRasterSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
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
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return { ext: '.gif', mime: 'image/gif' };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) return { ext: '.bmp', mime: 'image/bmp' };
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /avif|avis|mif1/i.test(buf.subarray(8, Math.min(buf.length, 32)).toString('ascii'))
  ) {
    return { ext: '.avif', mime: 'image/avif' };
  }
  return null;
}

function handleUploadRequest(req, res, url) {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_UPLOAD_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'File upload exceeds 256 MB limit' }));
    return;
  }
  try {
    mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: err?.message || 'Failed to prepare upload directory' }));
    return;
  }

  const tmpPath = join(UPLOAD_DIR, `.upload-${Date.now()}-${randomBytes(6).toString('hex')}.part`);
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

  const fail = (status, message) => {
    if (settled) return;
    settled = true;
    try {
      out.destroy();
    } catch {
      // ignore
    }
    cleanupTmp();
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: message }));
    }
  };

  out.on('error', (err) => fail(500, err?.message || 'Failed to write upload'));

  req.on('data', (chunk) => {
    if (settled) return;
    total += chunk.length;
    if (total > MAX_UPLOAD_BYTES) {
      fail(413, 'File upload exceeds 256 MB limit');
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

  req.on('aborted', () => fail(400, 'Upload aborted'));
  req.on('error', (err) => fail(400, err?.message || 'Upload read error'));
  req.on('end', () => {
    if (!settled) out.end();
  });

  out.on('finish', () => {
    if (settled) return;
    if (total === 0) {
      fail(400, 'Empty upload body');
      return;
    }
    try {
      const sig = detectRasterSignature(headBuf);
      const isImage = Boolean(sig);
      const rawName = String(url.searchParams.get('name') || 'file').split(/[\\/]+/).pop() || 'file';
      const rawExt = extname(rawName);
      const safeExt = rawExt && /^\.[a-zA-Z0-9._-]{1,16}$/.test(rawExt) ? rawExt : '';
      const rawStem = safeExt ? rawName.slice(0, -safeExt.length) : rawName;
      const stem =
        rawStem
          .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
          .replace(/\s+/g, '_')
          .replace(/^\.+/, '')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64) || 'file';
      const finalExt = safeExt || (isImage ? sig.ext : '');
      const fileName = `${stem}${finalExt}`;
      const uniqueName = `${Date.now()}-${randomBytes(4).toString('hex')}-${fileName}`;
      const destPath = join(UPLOAD_DIR, uniqueName);
      renameSync(tmpPath, destPath);
      settled = true;
      res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          path: destPath,
          fileName,
          savedName: uniqueName,
          size: total,
          mime: isImage
            ? sig.mime
            : String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim() ||
              'application/octet-stream',
          isImage,
        })
      );
    } catch (err) {
      fail(500, err?.message || 'Failed to finalize uploaded file');
    }
  });
}

// --- Safe Local File Download (/download) ---
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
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

function isBlockedSensitiveFile(realPath) {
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

function buildDownloadDisposition(rawFileName) {
  const safeRaw = String(rawFileName || 'file').replace(/[\r\n"/\\]/g, '-').trim() || 'file';
  const ext = extname(safeRaw);
  const stem = ext ? safeRaw.slice(0, -ext.length) : safeRaw;
  const asciiStem = stem.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'file';
  const asciiExt = ext.replace(/[^a-zA-Z0-9.]/g, '');
  const utf8Name = encodeURIComponent(safeRaw).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiStem}${asciiExt}"; filename*=UTF-8''${utf8Name}`;
}

function serveDownloadRequest(req, res, url) {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  const isWin = platform() === 'win32';
  const norm = normalizeRemotePath(url.searchParams.get('path') || '', isWin);
  if (!norm.ok) {
    res.writeHead(norm.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: norm.error }));
    return;
  }
  const p = norm.path;
  const rawCwd = stripOuterDelimiters(url.searchParams.get('cwd') || '');
  const normCwd = rawCwd ? normalizeRemotePath(rawCwd, isWin) : null;
  const baseCwd = normCwd?.ok ? normCwd.path : DEFAULT_CWD;

  const resolveCandidate = (candidate) => (isAbsolute(candidate) ? resolve(candidate) : resolve(baseCwd, candidate));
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
    const status = lastErr?.code === 'EACCES' || lastErr?.code === 'EPERM' ? 403 : 404;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: status === 403 ? 'Permission denied' : 'File not found' }));
    return;
  }

  if (isBlockedSensitiveFile(realPath)) {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Download blocked for sensitive credential/config file' }));
    return;
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'File not found' }));
    return;
  }
  if (!st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Not a regular file' }));
    return;
  }
  if (st.size > MAX_DOWNLOAD_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'File exceeds 256 MB download limit' }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(st.size),
    'Content-Disposition': buildDownloadDisposition(basename(realPath)),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(realPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to read file' }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function readJsonBodyLimited(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolveDone, rejectDone) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectDone(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolveDone(text ? JSON.parse(text) : {});
      } catch {
        rejectDone(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', (err) => rejectDone(Object.assign(err, { status: 400 })));
  });
}

function stageVerifyAndSwapScript(targetPath, sourceText, expectedHash = null) {
  if (typeof sourceText !== 'string' || sourceText.length < 100 || sourceText.length > 1.5 * 1024 * 1024) {
    throw Object.assign(new Error('Invalid script payload size'), { status: 400 });
  }
  const buf = Buffer.from(sourceText, 'utf8');
  const nextHash = createHash('sha256').update(buf).digest('hex');
  if (expectedHash && String(expectedHash).trim().toLowerCase() !== nextHash) {
    throw Object.assign(new Error(`SHA-256 mismatch (expected ${expectedHash}, got ${nextHash})`), { status: 400 });
  }
  const prevHash = computeFileSha256(targetPath);
  if (prevHash === nextHash) {
    return { changed: false, prevHash, nextHash };
  }

  const tmpPath = `${targetPath}.update-${process.pid}-${Date.now()}.mjs`;
  writeFileSync(tmpPath, buf, { mode: 0o700 });
  try {
    const check = spawnSync(process.execPath, ['--check', tmpPath], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    if (check.error || check.status !== 0) {
      const msg = (check.stderr || check.stdout || check.error?.message || 'syntax check failed').trim().slice(0, 240);
      throw Object.assign(new Error(`Update syntax validation failed: ${msg}`), { status: 422 });
    }
    if (existsSync(targetPath)) {
      try {
        copyFileSync(targetPath, `${targetPath}.bak`);
      } catch {
        // best-effort backup
      }
    }
    try {
      renameSync(tmpPath, targetPath);
    } catch {
      writeFileSync(targetPath, buf, { mode: 0o700 });
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return { changed: true, prevHash, nextHash };
}

function handleSelfUpdateRequest(req, res) {
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }
  if (!SELF_UPDATE_ENABLED) {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        ok: false,
        error: IS_GIT_CHECKOUT
          ? 'Self-update skipped because remote-node.mjs is running inside a git checkout'
          : 'Self-update disabled by AGENT_CORD_AUTO_UPDATE=0',
      })
    );
    return;
  }
  readJsonBodyLimited(req, 2 * 1024 * 1024)
    .then((body) => {
      let nodeRes = { changed: false, prevHash: SELF_HASH, nextHash: SELF_HASH };
      let supRes = { changed: false, prevHash: SUPERVISOR_HASH, nextHash: SUPERVISOR_HASH };

      if (typeof body.supervisorSource === 'string' && body.supervisorSource.trim()) {
        supRes = stageVerifyAndSwapScript(SUPERVISOR_PATH, body.supervisorSource, body.supervisorHash || null);
        SUPERVISOR_HASH = supRes.nextHash;
      }
      if (typeof body.remoteNodeSource === 'string' && body.remoteNodeSource.trim()) {
        nodeRes = stageVerifyAndSwapScript(SELF_PATH, body.remoteNodeSource, body.remoteNodeHash || null);
      }

      const willRestart = nodeRes.changed;
      const deferred = willRestart && activeTurnIds.size > 0;
      if (deferred) {
        pendingSelfUpdateRestart = true;
      }
      console.log(
        `[agent-cord-node] Self-update processed: remoteNode=${nodeRes.changed ? 'updated' : 'unchanged'} supervisor=${supRes.changed ? 'updated' : 'unchanged'} deferred=${deferred}`
      );
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          updated: nodeRes.changed || supRes.changed,
          remoteNodeUpdated: nodeRes.changed,
          supervisorUpdated: supRes.changed,
          prevHash: nodeRes.prevHash,
          nextHash: nodeRes.nextHash,
          supervisorHash: supRes.nextHash,
          restarting: willRestart && !deferred,
          deferred,
          activeTurns: activeTurnIds.size,
        })
      );
      if (willRestart && !deferred) {
        setTimeout(() => shutdown('self-update'), 250).unref?.();
      }
    })
    .catch((err) => {
      if (!res.headersSent) {
        res.writeHead(err?.status || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Self-update failed' }));
      }
    });
}

// --- HTTP + WebSocket Server ---
const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (!checkAuth(req, url)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }
  if (url.pathname === '/media') {
    serveMediaRequest(req, res, url);
    return;
  }
  if (url.pathname === '/download') {
    serveDownloadRequest(req, res, url);
    return;
  }
  if (url.pathname === '/upload') {
    handleUploadRequest(req, res, url);
    return;
  }
  if (url.pathname === '/self-update') {
    handleSelfUpdateRequest(req, res);
    return;
  }
  if (url.pathname === '/restart-codex') {
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    const health = restartCodexAppServer('api');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...health }));
    return;
  }
  if (url.pathname === '/health') {
    const binHealth = getCodexBinaryHealth();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'agent-cord-remote-node',
        hostname: hostname(),
        os: platform(),
        arch: arch(),
        codexBin: binHealth.codexBin,
        codexVersion: binHealth.codexVersion,
        codexBinExists: binHealth.codexBinExists,
        codeModeHostPath: binHealth.codeModeHostPath,
        codeModeHostExists: binHealth.codeModeHostExists,
        remoteNodeHash: SELF_HASH,
        supervisorHash: SUPERVISOR_HASH,
        selfUpdateSupported: SELF_UPDATE_ENABLED,
        isGitCheckout: IS_GIT_CHECKOUT,
        pendingSelfUpdate: pendingSelfUpdateRestart,
        agyBin: AGY_BIN,
        agyVersion: AGY_VERSION,
        agyAvailable: Boolean(AGY_BIN && AGY_VERSION),
        defaultCwd: DEFAULT_CWD,
        uptimeSec: Math.floor(process.uptime()),
        appServerAlive: Boolean(child && !child.killed && child.exitCode === null),
        activeTurns: activeTurnIds.size,
        connectedHubs: clients.size,
      })
    );
    return;
  }
  if (url.pathname === '/agy/models') {
    const agyBin = AGY_BIN || detectAgyBin();
    if (!agyBin) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agy CLI not installed on this remote node' }));
      return;
    }
    const ver = probeBinaryVersion(agyBin);
    const launch = resolveNodeScriptSpawn(agyBin, ['models']);
    const proc = spawn(launch.cmd, launch.args, { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch {}
    }, 15_000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c) => { out += c; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c) => { err += c; });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.trim() || `agy models exited (${code})`, version: ver }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, version: ver, raw: out + '\n' + err }));
    });
    return;
  }
  if (url.pathname === '/agy/usage') {
    const agyBin = AGY_BIN || detectAgyBin();
    if (!agyBin) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agy CLI not installed on this remote node' }));
      return;
    }
    const ver = probeBinaryVersion(agyBin);
    const launch = resolveNodeScriptSpawn(agyBin, ['usage', '--json']);
    const proc = spawn(launch.cmd, launch.args, { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch {}
    }, 15_000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c) => { out += c; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c) => { err += c; });
    proc.on('error', (e) => {
      clearTimeout(timer);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message || 'Failed to spawn agy usage', version: ver }));
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.trim() || `agy usage exited (${code})`, version: ver }));
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(out.trim());
      } catch {
        parsed = null;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, version: ver, json: parsed, raw: out + (err ? '\n' + err : '') }));
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const isCodexWs = url.pathname === '/ws' || url.pathname === '/';
  const isAgyWs = url.pathname === '/agy/ws';
  if (!isCodexWs && !isAgyWs) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!checkAuth(req, url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  if (isAgyWs) {
    const agyBin = AGY_BIN || detectAgyBin();
    if (!agyBin) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const model = url.searchParams.get('model') || 'gemini-4-neon';
    const reqCwd = url.searchParams.get('cwd') || DEFAULT_CWD;
    const convId = url.searchParams.get('conversationId') || '';
    const useSandbox = url.searchParams.get('sandbox') === '1';
    const autoApprove = url.searchParams.get('autoApprove') !== '0';
    const hubUrlParam = (url.searchParams.get('hubUrl') || '').trim();
    const workerNodeParam = (url.searchParams.get('workerNode') || '').trim();

    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--model', model];
    if (convId) args.push('--conversation', convId);
    if (useSandbox) args.push('--sandbox');
    if (autoApprove) args.push('--dangerously-skip-permissions');

    const agyExtraEnv = {};
    if (hubUrlParam && /^https?:\/\//i.test(hubUrlParam)) agyExtraEnv.AGENT_CORD_HUB_URL = hubUrlParam;
    if (workerNodeParam) agyExtraEnv.AGENT_CORD_WORKER_NODE = workerNodeParam;

    const launch = resolveNodeScriptSpawn(agyBin, args);
    const agyProc = spawn(launch.cmd, launch.args, {
      cwd: existsSync(reqCwd) ? reqCwd : DEFAULT_CWD,
      env: buildChildEnv(agyExtraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    agyWorkers.add(agyProc);

    let agyBuf = '';
    const wsClient = new WsClient(
      socket,
      (text) => {
        if (agyProc.stdin && agyProc.stdin.writable) {
          for (const line of text.split('\n')) {
            if (line.trim()) agyProc.stdin.write(line.trim() + '\n');
          }
        }
      },
      () => {
        agyWorkers.delete(agyProc);
        try {
          agyProc.stdin?.end();
          agyProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    );

    agyProc.stdout.setEncoding('utf8');
    agyProc.stdout.on('data', (chunk) => {
      agyBuf += chunk;
      let idx;
      while ((idx = agyBuf.indexOf('\n')) !== -1) {
        const line = agyBuf.slice(0, idx).trim();
        agyBuf = agyBuf.slice(idx + 1);
        if (line) wsClient.sendText(line);
      }
    });
    agyProc.on('exit', (code) => {
      agyWorkers.delete(agyProc);
      wsClient.close(code === 0 ? 1000 : 1011);
    });
    return;
  }

  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = new WsClient(
    socket,
    (text) => handleClientJsonRpc(client, text),
    (c) => {
      clients.delete(c);
      console.log(`[agent-cord-node] Hub disconnected (active hubs: ${clients.size})`);
    }
  );
  clients.add(client);
  console.log(`[agent-cord-node] Hub connected (active hubs: ${clients.size})`);
  ensureAppServer();
});

// Periodic WS keepalive ping so Tailscale/NAT relays never drop idle sockets
const keepaliveTimer = setInterval(() => {
  for (const c of clients) {
    try {
      c.sendPing();
    } catch {
      // ignore
    }
  }
}, 25_000);
keepaliveTimer.unref?.();

// Periodic binary health check: auto-recycle codex app-server if MSIX Store update deleted the running package
const binaryWatchdogTimer = setInterval(() => {
  const staleReason = checkStaleCodexBinary();
  if (!staleReason) return;
  if (activeTurnIds.size === 0) {
    restartCodexAppServer(staleReason);
  } else {
    pendingCodexRestartReason = staleReason;
  }
}, 60_000);
binaryWatchdogTimer.unref?.();

function startListening(bindAddr) {
  server.once('error', (err) => {
    if (err.code === 'EADDRNOTAVAIL' && bindAddr !== '0.0.0.0') {
      console.warn(`[agent-cord-node] Bind address ${bindAddr} unavailable yet; falling back to 0.0.0.0:${PORT}`);
      startListening('0.0.0.0');
      return;
    }
    console.error(`[agent-cord-node] Listen error on ${bindAddr}:${PORT}:`, err.message);
    process.exit(1);
  });
  server.listen(PORT, bindAddr, () => {
    console.log(`[agent-cord-node] Listening on ws://${bindAddr}:${PORT}/ws (health: http://${bindAddr}:${PORT}/health)`);
    console.log(`[agent-cord-node] Codex: ${CODEX_BIN} (${CODEX_VERSION}) | cwd: ${DEFAULT_CWD}`);
  });
}

startListening(BIND);

function shutdown(reason = 'signal') {
  clearInterval(keepaliveTimer);
  clearInterval(binaryWatchdogTimer);
  const closeCode = reason === 'self-update' ? 1012 : 1001;
  const closeMsg = reason === 'self-update' ? 'remote-node self-updated' : '';
  for (const c of clients) c.close(closeCode, closeMsg);
  for (const p of agyWorkers) {
    try {
      p.stdin?.end();
      p.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  agyWorkers.clear();
  if (child && !child.killed) {
    try {
      child.stdin?.end();
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 250).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
