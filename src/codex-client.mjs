import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { detectLocalCodexBin, findCodeModeHost } from './config.mjs';

const RPC_TIMEOUT_MS = 30_000;
const MODELS_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const AUTO_UPDATE_COOLDOWN_MS = 5 * 60 * 1000;
const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_STDIO_PATH = join(__dirname, 'mcp-stdio.mjs');
const REMOTE_DIR = join(__dirname, '..', 'remote');

export function readRemoteBundleFiles() {
  const remoteNodePath = join(REMOTE_DIR, 'remote-node.mjs');
  const supervisorPath = join(REMOTE_DIR, 'supervisor.mjs');
  const remoteNodeSource = existsSync(remoteNodePath) ? readFileSync(remoteNodePath, 'utf8') : null;
  const supervisorSource = existsSync(supervisorPath) ? readFileSync(supervisorPath, 'utf8') : null;
  return {
    remoteNodeSource,
    remoteNodeHash: remoteNodeSource ? createHash('sha256').update(remoteNodeSource, 'utf8').digest('hex') : null,
    supervisorSource,
    supervisorHash: supervisorSource ? createHash('sha256').update(supervisorSource, 'utf8').digest('hex') : null,
  };
}

/**
 * Models confirmed unsupported on ChatGPT-backed Codex accounts or internal-only utility models
 * that should never appear in the user-facing model selector (even when an older/unauthenticated
 * node returns a stale model/list cache). Note: `gpt-reserve` is intentionally kept.
 */
export const RETIRED_OR_INTERNAL_CODEX_MODELS = new Set([
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex-spark',
  'gpt-daybreak-blue-latest',
  'gpt-daybreak-red-latest',
  'codex-auto-review',
]);

export function isUnsupportedCodexModel(modelOrId) {
  const isObj = modelOrId && typeof modelOrId === 'object';
  const rawId = isObj ? modelOrId.id || modelOrId.model || modelOrId.slug : modelOrId;
  const id = String(rawId || '').trim().toLowerCase();
  if (!id) return true;
  if (RETIRED_OR_INTERNAL_CODEX_MODELS.has(id)) return true;
  if (/^gpt-daybreak-/i.test(id)) return true;
  if (isObj) {
    if (modelOrId.supportedInApi === false || modelOrId.supported_in_api === false) return true;
    if (modelOrId.deprecated === true || modelOrId.isDeprecated === true) return true;
  }
  return false;
}

function readCodexConfigText(codexHome = null) {
  const dir = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  const cfgPath = join(dir, 'config.toml');
  try {
    if (!existsSync(cfgPath)) return '';
    return readFileSync(cfgPath, 'utf8');
  } catch {
    return '';
  }
}

export function buildCodexWorkerArgs({
  nodeId = 'mac',
  enableCrossNodeMcp = true,
  mcpEntryPath = MCP_STDIO_PATH,
  hubPort = null,
  codexHome = null,
} = {}) {
  const cfgText = readCodexConfigText(codexHome);
  const args = ['app-server'];

  // Disable legacy agent-bridge inside AgentCord workers so they never fall back to broken remoteJobs loops
  if (/^\s*\[plugins\.["']?agent-bridge@agent-bridge["']?\]/m.test(cfgText)) {
    args.push('-c', 'plugins.agent-bridge@agent-bridge.enabled=false');
  }
  if (/^\s*\[mcp_servers\.["']?agent-bridge["']?\]/m.test(cfgText)) {
    args.push('-c', 'mcp_servers.agent-bridge.enabled=false');
  }

  if (enableCrossNodeMcp) {
    const mcpArgs = [mcpEntryPath, '--client=codex-worker', `--worker-node=${String(nodeId || 'mac').toLowerCase()}`];
    if (Number.isInteger(Number(hubPort)) && Number(hubPort) > 0) {
      mcpArgs.push(`--port=${Number(hubPort)}`);
    }
    args.push(
      '-c',
      'mcp_servers.agent-cord.enabled=true',
      '-c',
      `mcp_servers.agent-cord.command=${JSON.stringify(process.execPath)}`,
      '-c',
      `mcp_servers.agent-cord.args=${JSON.stringify(mcpArgs)}`,
      '-c',
      'mcp_servers.agent-cord.startup_timeout_sec=30',
      '-c',
      'mcp_servers.agent-cord.tool_timeout_sec=600'
    );
  } else if (/^\s*\[mcp_servers\.["']?agent-cord["']?\]/m.test(cfgText)) {
    args.push('-c', 'mcp_servers.agent-cord.enabled=false');
  }

  args.push('--listen', 'stdio://');
  return args;
}

function formatCodexWindowLabel(mins, fallbackId) {
  const m = Number(mins);
  if (!Number.isFinite(m) || m <= 0) return fallbackId === 'secondary' ? '보조 한도' : '기본 한도';
  if (m === 300) return '5시간';
  if (m === 10080) return '주간';
  if (m === 1440) return '일간';
  if (m % 1440 === 0) return `${m / 1440}일`;
  if (m % 60 === 0) return `${m / 60}시간`;
  return `${m}분`;
}

function normalizeCodexWindow(win, slotName) {
  if (!win || typeof win !== 'object') return null;
  const usedRaw = Number(win.usedPercent);
  if (!Number.isFinite(usedRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw)));
  const remainingPercent = Math.max(0, 100 - usedPercent);
  const mins = Number(win.windowDurationMins) || null;
  const rawReset = Number(win.resetsAt);
  const resetsAt = Number.isFinite(rawReset) && rawReset > 0 ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : null;
  const id = mins === 300 ? '5h' : mins === 10080 ? 'weekly' : slotName;
  return {
    id,
    label: formatCodexWindowLabel(mins, slotName),
    windowMins: mins,
    usedPercent,
    remainingPercent,
    resetsAt,
  };
}

export function normalizeCodexRateLimits(rateRes, accountRes = null, sourceNode = null) {
  const byId = rateRes?.rateLimitsByLimitId && typeof rateRes.rateLimitsByLimitId === 'object'
    ? rateRes.rateLimitsByLimitId
    : null;
  const looksLikeBareRl = rateRes && typeof rateRes === 'object' && ('primary' in rateRes || 'secondary' in rateRes || 'limitId' in rateRes);
  const rl =
    rateRes?.rateLimits ||
    byId?.codex ||
    (byId ? Object.values(byId).find((v) => v && typeof v === 'object') : null) ||
    (looksLikeBareRl ? rateRes : null);
  const windows = [];
  const p = normalizeCodexWindow(rl?.primary, 'primary');
  const s = normalizeCodexWindow(rl?.secondary, 'secondary');
  if (p) windows.push(p);
  if (s) windows.push(s);
  // Put shorter window (e.g. 5h) before longer window (weekly)
  windows.sort((a, b) => (a.windowMins || 999999) - (b.windowMins || 999999));

  const account = accountRes?.account || accountRes || null;
  const planType = rl?.planType || account?.planType || null;
  const resetCredits = Number(rateRes?.rateLimitResetCredits?.availableCount ?? accountRes?.resetCredits ?? 0);
  const credits = rl?.credits || null;

  return {
    id: 'codex',
    label: 'Codex',
    brand: 'openai',
    available: windows.length > 0 || Boolean(rl),
    sourceNode,
    planType,
    email: account?.email || null,
    ordinaryUsageAllowed: rateRes?.ordinaryUsageAllowed !== false,
    spendControlReached: Boolean(rl?.spendControlReached),
    resetCredits,
    credits: credits
      ? {
          hasCredits: Boolean(credits.hasCredits),
          unlimited: Boolean(credits.unlimited),
          balance: credits.balance ?? '0',
        }
      : null,
    windows,
    error: null,
  };
}

export class CodexNodeClient extends EventEmitter {
  constructor(nodeConfig, { authToken, hubPort = null, enableCrossNodeMcp = true, logger = console } = {}) {
    super();
    this.config = { ...nodeConfig };
    this.authToken = authToken || '';
    this.hubPort = hubPort;
    this.enableCrossNodeMcp = enableCrossNodeMcp !== false;
    this.log = logger;

    this.status = 'offline'; // offline | connecting | online | error
    this.lastError = null;
    this.latencyMs = null;
    this.connectedAt = null;
    this.models = [];
    this.unsupportedModels = new Set();
    this.remoteInfo = null;

    this._nextId = 1;
    this._pending = new Map();
    this._child = null;
    this._ws = null;
    this._stdoutBuf = '';
    this._stopped = false;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._modelsRefreshTimer = null;
    this._modelsRefreshInFlight = null;
    this._lastAutoUpdateAttemptAt = 0;
    this._autoUpdateInFlight = null;
    this._reconnectAttempts = 0;
    this._readyPromise = null;
  }

  get id() {
    return this.config.id;
  }

  updateConfig(patch) {
    const transportChanged =
      (patch.host !== undefined && patch.host !== this.config.host) ||
      (patch.port !== undefined && patch.port !== this.config.port) ||
      (patch.codexBin !== undefined && patch.codexBin !== this.config.codexBin) ||
      (patch.enabled !== undefined && patch.enabled !== this.config.enabled);
    this.config = { ...this.config, ...patch };
    if (transportChanged) {
      this.reconnect();
    } else {
      this.emit('status', this.getSummary());
    }
  }

  getSummary() {
    return {
      id: this.config.id,
      label: this.config.label,
      short: this.config.short,
      os: this.config.os,
      transport: this.config.transport,
      host: this.config.host || '127.0.0.1',
      port: this.config.port || null,
      codexBin: this.config.codexBin || null,
      agyBin: this.config.agyBin || null,
      defaultCwd: this.config.defaultCwd,
      enabled: Boolean(this.config.enabled),
      status: this.status,
      lastError: this.lastError,
      latencyMs: this.latencyMs,
      connectedAt: this.connectedAt,
      models: this.models,
      remoteInfo: this.remoteInfo,
    };
  }

  start() {
    this._stopped = false;
    if (!this.config.enabled) {
      this._setStatus('offline', 'Disabled');
      return;
    }
    this._connect();
  }

  stop() {
    this._stopped = true;
    this._clearTimers();
    this._teardownTransport('Client stopped');
    this._setStatus('offline', null);
  }

  reconnect() {
    this._clearTimers();
    this._reconnectAttempts = 0;
    this._teardownTransport('Reconnecting');
    if (!this._stopped && this.config.enabled) {
      this._connect();
    }
  }

  async ensureReady(timeoutMs = 15_000) {
    if (this.status === 'online') return;
    if (!this.config.enabled) throw new Error(`Node "${this.id}" is disabled.`);
    if (this.status === 'offline' || this.status === 'error') {
      this.reconnect();
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Node "${this.id}" did not come online (${this.lastError || this.status})`));
      }, timeoutMs);
      const onStatus = (s) => {
        if (s.status === 'online') {
          cleanup();
          resolve();
        } else if (s.status === 'error' && this.config.transport === 'ws') {
          cleanup();
          reject(new Error(`Node "${this.id}" unreachable: ${s.lastError || 'connection failed'}`));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('status', onStatus);
      };
      this.on('status', onStatus);
    });
  }

  request(method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this._isWritable()) {
        reject(new Error(`Node "${this.id}" transport is not connected (${this.status})`));
        return;
      }
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`RPC "${method}" on node "${this.id}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer, method, sentAt: Date.now() });
      try {
        this._sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    if (!this._isWritable()) return;
    const msg = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this._sendRaw(msg);
  }

  respond(id, result, error = null) {
    if (!this._isWritable()) return;
    if (error) {
      this._sendRaw({ jsonrpc: '2.0', id, error });
    } else {
      this._sendRaw({ jsonrpc: '2.0', id, result });
    }
  }

  _isWritable() {
    if (this.config.transport === 'stdio') {
      return Boolean(this._child && this._child.stdin && this._child.stdin.writable && !this._child.killed);
    }
    return Boolean(this._ws && this._ws.readyState === WebSocket.OPEN);
  }

  _sendRaw(payload) {
    const serialized = JSON.stringify(payload);
    if (this.config.transport === 'stdio') {
      this._child.stdin.write(serialized + '\n');
    } else if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(serialized);
    } else {
      throw new Error(`Node "${this.id}" transport not writable`);
    }
  }

  _setStatus(status, lastError = null) {
    this.status = status;
    this.lastError = lastError;
    if (status === 'online') {
      this.connectedAt = Date.now();
      this._reconnectAttempts = 0;
    } else if (status === 'offline' || status === 'error') {
      this.connectedAt = null;
      this.latencyMs = null;
    }
    this.emit('status', this.getSummary());
  }

  _clearTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._modelsRefreshTimer) {
      clearInterval(this._modelsRefreshTimer);
      this._modelsRefreshTimer = null;
    }
  }

  _rejectAllPending(reason) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason} (pending ${entry.method})`));
      this._pending.delete(id);
    }
  }

  _teardownTransport(reason) {
    this._clearTimers();
    this._rejectAllPending(reason);
    if (this._child) {
      const child = this._child;
      this._child = null;
      try {
        child.removeAllListeners();
        child.stdin?.end();
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try {
        ws.removeAllListeners();
        ws.on('error', () => {});
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this._stdoutBuf = '';
  }

  _scheduleReconnect() {
    if (this._stopped || !this.config.enabled) return;
    if (this._reconnectTimer) return;
    this._reconnectAttempts += 1;
    const base = this.config.transport === 'stdio' ? 1500 : 4000;
    const delay = Math.min(base * Math.pow(1.5, Math.min(this._reconnectAttempts - 1, 5)), 15_000);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._stopped && this.config.enabled) {
        this._connect();
      }
    }, delay);
  }

  _connect() {
    this._setStatus('connecting', null);
    if (this.config.transport === 'stdio') {
      this._connectStdio();
    } else {
      this._connectWs();
    }
  }

  _connectStdio() {
    const bin = this.config.codexBin || 'codex';
    if ((bin.includes('/') || bin.includes('\\')) && !existsSync(bin)) {
      this._setStatus('error', `Codex binary not found at ${bin}`);
      return;
    }

    let stderrTail = '';
    const workerNodeId = String(this.config.id || 'mac').toLowerCase();
    const spawnArgs = buildCodexWorkerArgs({
      nodeId: workerNodeId,
      enableCrossNodeMcp: this.enableCrossNodeMcp,
      hubPort: this.hubPort,
    });
    const isWinJsScript = process.platform === 'win32' && /\.(mjs|cjs|js)$/i.test(bin);
    const spawnCmd = isWinJsScript ? process.execPath : bin;
    const finalArgs = isWinJsScript ? [bin, ...spawnArgs] : spawnArgs;
    const child = spawn(spawnCmd, finalArgs, {
      cwd: existsSync(this.config.defaultCwd) ? this.config.defaultCwd : process.cwd(),
      env: { ...process.env, AGENT_CORD_WORKER: '1', AGENT_CORD_WORKER_NODE: workerNodeId },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._child = child;
    this._stdoutBuf = '';
    child.stdin?.on('error', () => {});

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this._stdoutBuf += chunk;
      let idx;
      while ((idx = this._stdoutBuf.indexOf('\n')) !== -1) {
        const line = this._stdoutBuf.slice(0, idx).trim();
        this._stdoutBuf = this._stdoutBuf.slice(idx + 1);
        if (line) this._handleIncomingLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });

    child.on('error', (err) => {
      if (this._child !== child) return;
      this._teardownTransport(err.message);
      this._setStatus('error', `Failed to spawn codex app-server: ${err.message}`);
      this._scheduleReconnect();
    });

    child.on('exit', (code, signal) => {
      if (this._child !== child) return;
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      this._teardownTransport(`codex app-server exited (${reason})`);
      this._setStatus('error', `app-server exited (${reason})${stderrTail ? `: ${stderrTail.trim().slice(-180)}` : ''}`);
      this._scheduleReconnect();
    });

    this._handshake().catch((err) => {
      if (this._child !== child) return;
      this._teardownTransport(err.message);
      this._setStatus('error', err.message);
      this._scheduleReconnect();
    });
  }

  _connectWs() {
    const host = this.config.host;
    const port = this.config.port || 4871;
    if (!host) {
      this._setStatus('offline', 'Remote host not configured');
      return;
    }
    const url = `ws://${host}:${port}/ws`;
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        'X-Agent-Cord-Node': this.id,
      },
      handshakeTimeout: 6000,
    });
    this._ws = ws;

    ws.on('open', () => {
      if (this._ws !== ws) return;
      this._fetchRemoteHealth(host, port).catch(() => {});
      this._handshake()
        .then(() => {
          if (this._ws !== ws) return;
          this._startWsHeartbeat(ws);
        })
        .catch((err) => {
          if (this._ws !== ws) return;
          this._teardownTransport(err.message);
          this._setStatus('error', err.message);
          this._scheduleReconnect();
        });
    });

    ws.on('message', (data) => {
      if (this._ws !== ws) return;
      const text = typeof data === 'string' ? data : data.toString('utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) this._handleIncomingLine(trimmed);
      }
    });

    ws.on('pong', (buf) => {
      if (this._ws !== ws) return;
      const sent = Number(buf?.toString('utf8'));
      if (Number.isFinite(sent) && sent > 0) {
        this.latencyMs = Math.max(1, Date.now() - sent);
        this.emit('status', this.getSummary());
      }
    });

    ws.on('error', (err) => {
      if (this._ws !== ws) return;
      const msg = err?.code === 'ECONNREFUSED'
        ? `Remote node offline (${host}:${port})`
        : err?.message || 'WebSocket connection error';
      this._teardownTransport(msg);
      this._setStatus('error', msg);
      this._scheduleReconnect();
    });

    ws.on('close', (code, reasonBuf) => {
      if (this._ws !== ws) return;
      const reason = reasonBuf?.toString('utf8') || `closed (${code})`;
      this._teardownTransport(reason);
      this._setStatus('offline', `Disconnected: ${reason}`);
      this._scheduleReconnect();
    });
  }

  _startWsHeartbeat(ws) {
    if (this._pingTimer) clearInterval(this._pingTimer);
    const sendPing = () => {
      if (this._ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.ping(String(Date.now()));
      } catch {
        // ignore
      }
    };
    sendPing();
    this._pingTimer = setInterval(sendPing, 15_000);
  }

  async _fetchRemoteHealth(host, port) {
    try {
      const res = await fetch(`http://${host}:${port}/health`, {
        headers: { Authorization: `Bearer ${this.authToken}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        this.remoteInfo = await res.json();
        this.emit('status', this.getSummary());
        if (process.env.AGENT_CORD_AUTO_UPDATE !== '0' && this.remoteInfo?.selfUpdateSupported) {
          const bundle = readRemoteBundleFiles();
          const nodeDiffers =
            Boolean(bundle.remoteNodeHash && this.remoteInfo.remoteNodeHash) &&
            this.remoteInfo.remoteNodeHash !== bundle.remoteNodeHash;
          const supDiffers =
            Boolean(bundle.supervisorHash && this.remoteInfo.supervisorHash) &&
            this.remoteInfo.supervisorHash !== bundle.supervisorHash;
          if (nodeDiffers || supDiffers) {
            this.pushSelfUpdate({ force: false }).catch(() => {});
          }
        }
      }
    } catch {
      // Direct native codex app-server --listen ws:// does not serve /health; safe to ignore.
    }
  }

  async pushSelfUpdate({ force = false } = {}) {
    if (this.config.transport !== 'ws') {
      return { ok: false, error: 'Local stdio node does not use remote self-update' };
    }
    const host = this.config.host;
    const port = this.config.port || 4871;
    if (!host) return { ok: false, error: 'Remote host not configured' };
    if (this._autoUpdateInFlight) return this._autoUpdateInFlight;

    if (!force && Date.now() - this._lastAutoUpdateAttemptAt < AUTO_UPDATE_COOLDOWN_MS) {
      return { ok: true, skipped: true, reason: 'cooldown' };
    }

    const bundle = readRemoteBundleFiles();
    if (!bundle.remoteNodeSource || !bundle.remoteNodeHash) {
      return { ok: false, error: 'Hub remote-node.mjs source not found' };
    }
    if (
      !force &&
      this.remoteInfo?.remoteNodeHash === bundle.remoteNodeHash &&
      (!this.remoteInfo?.supervisorHash || this.remoteInfo.supervisorHash === bundle.supervisorHash)
    ) {
      return { ok: true, updated: false, reason: 'already-up-to-date' };
    }

    this._lastAutoUpdateAttemptAt = Date.now();
    const job = (async () => {
      try {
        const res = await fetch(`http://${host}:${port}/self-update`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            remoteNodeSource: bundle.remoteNodeSource,
            remoteNodeHash: bundle.remoteNodeHash,
            supervisorSource: bundle.supervisorSource,
            supervisorHash: bundle.supervisorHash,
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            ok: false,
            unsupported: res.status === 404,
            error: body.error || `Remote self-update HTTP ${res.status}`,
          };
        }
        return { ok: true, ...body };
      } catch (err) {
        return { ok: false, error: err?.message || 'Remote self-update failed' };
      }
    })().finally(() => {
      if (this._autoUpdateInFlight === job) this._autoUpdateInFlight = null;
    });
    this._autoUpdateInFlight = job;
    return job;
  }

  async restartCodexAppServer() {
    if (this.config.transport === 'stdio') {
      const curBin = this.config.codexBin;
      if (curBin && /[\\/]/.test(curBin) && (!existsSync(curBin) || !findCodeModeHost(curBin))) {
        const fresh = detectLocalCodexBin();
        if (fresh && fresh !== curBin) {
          this.config.codexBin = fresh;
        }
      }
      this.reconnect();
      return { ok: true, transport: 'stdio', codexBin: this.config.codexBin };
    }

    const host = this.config.host;
    const port = this.config.port || 4871;
    if (!host) return { ok: false, error: 'Remote host not configured' };

    try {
      const res = await fetch(`http://${host}:${port}/restart-codex`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.authToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          unsupported: res.status === 404,
          error: body.error || `Remote restart-codex HTTP ${res.status}`,
        };
      }
      this.remoteInfo = { ...(this.remoteInfo || {}), ...body };
      this.emit('status', this.getSummary());
      return { ok: true, ...body };
    } catch (err) {
      return { ok: false, error: err?.message || 'Remote restart-codex failed' };
    }
  }

  async _handshake() {
    const t0 = Date.now();
    await this.request(
      'initialize',
      {
        clientInfo: {
          name: 'agent-cord',
          title: 'AgentCord Hub',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      15_000
    );
    this.latencyMs = Math.max(1, Date.now() - t0);
    this.notify('initialized');
    this._setStatus('online', null);

    // Fetch available models in the background and refresh periodically so retired models never linger.
    this.refreshModels().catch(() => {});
    this._startModelsRefreshTimer();
  }

  _startModelsRefreshTimer() {
    if (this._modelsRefreshTimer) clearInterval(this._modelsRefreshTimer);
    this._modelsRefreshTimer = setInterval(() => {
      if (!this._stopped && this.status === 'online') {
        this.refreshModels().catch(() => {});
        if (this.config.transport === 'ws' && this.config.host) {
          this._fetchRemoteHealth(this.config.host, this.config.port || 4871).catch(() => {});
        }
      }
    }, MODELS_REFRESH_INTERVAL_MS);
    this._modelsRefreshTimer.unref?.();
  }

  markModelUnsupported(modelId) {
    const clean = String(modelId || '').trim().toLowerCase();
    if (!clean) return false;
    this.unsupportedModels.add(clean);
    const before = this.models.length;
    this.models = this.models.filter((m) => String(m?.id || '').trim().toLowerCase() !== clean);
    const removed = this.models.length !== before;
    if (removed) {
      this.emit('status', this.getSummary());
    }
    if (!this._stopped && this.status === 'online') {
      this.refreshModels().catch(() => {});
    }
    return removed;
  }

  async refreshModels() {
    if (this.status !== 'online') return this.models;
    if (this._modelsRefreshInFlight) return this._modelsRefreshInFlight;
    const job = (async () => {
      const seen = new Set();
      const collected = [];
      let cursor = null;
      for (let page = 0; page < 10; page++) {
        const params = { includeHidden: true, limit: 100 };
        if (cursor) params.cursor = cursor;
        const res = await this.request('model/list', params, 10_000);
        const list = Array.isArray(res?.data) ? res.data : [];
        for (const m of list) {
          const id = m?.id || m?.model || m?.slug;
          const lowerId = String(id || '').trim().toLowerCase();
          if (!id || seen.has(lowerId)) continue;
          if (isUnsupportedCodexModel(m) || this.unsupportedModels.has(lowerId)) continue;
          seen.add(lowerId);
          collected.push({
            id,
            displayName: m.displayName || id,
            provider: 'codex',
            family: 'gpt',
            isDefault: Boolean(m.isDefault),
            hidden: Boolean(m.hidden),
            supportedReasoningEfforts: m.supportedReasoningEfforts || [],
            defaultReasoningEffort: m.defaultReasoningEffort || null,
            serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : [],
            additionalSpeedTiers: Array.isArray(m.additionalSpeedTiers) ? m.additionalSpeedTiers : [],
            defaultServiceTier: m.defaultServiceTier || null,
          });
        }
        const next = res?.nextCursor || res?.next_cursor || null;
        if (!next || next === cursor || list.length === 0) break;
        cursor = next;
      }
      if (collected.length > 0) {
        const nextModels = collected.sort((a, b) => Number(a.hidden) - Number(b.hidden));
        const prevSig = JSON.stringify(this.models);
        const nextSig = JSON.stringify(nextModels);
        this.models = nextModels;
        if (prevSig !== nextSig) {
          this.emit('status', this.getSummary());
        }
      }
      return this.models;
    })().finally(() => {
      if (this._modelsRefreshInFlight === job) {
        this._modelsRefreshInFlight = null;
      }
    });
    this._modelsRefreshInFlight = job;
    return job;
  }

  async getRateLimits() {
    if (this.status !== 'online') return null;
    const [rateRes, accountRes] = await Promise.all([
      this.request('account/rateLimits/read', {}, 6000),
      this.request('account/read', {}, 4000).catch(() => null),
    ]);
    return normalizeCodexRateLimits(rateRes, accountRes, this.id);
  }

  async listThreads({ limit = 50, cursor = null, searchTerm = null } = {}) {
    if (this.status !== 'online') {
      throw new Error(`Node "${this.id}" Codex is offline (${this.lastError || this.status})`);
    }
    const params = {
      limit: Math.min(Math.max(Number(limit) || 50, 1), 100),
    };
    if (cursor) params.cursor = String(cursor);
    if (searchTerm && String(searchTerm).trim()) params.searchTerm = String(searchTerm).trim();

    const res = await this.request('thread/list', params, 15_000);
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res?.threads) ? res.threads : [];
    const normTs = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? n * 1000 : n;
    };
    const threads = list
      .filter((t) => t && typeof t === 'object' && t.id)
      .map((t) => ({
        id: String(t.id),
        name: String(t.name || '').trim(),
        preview: String(t.preview || '').trim(),
        cwd: String(t.cwd || '').trim(),
        model: t.model || null,
        reasoningEffort: t.reasoningEffort || null,
        createdAt: normTs(t.createdAt),
        updatedAt: normTs(t.updatedAt || t.recencyAt || t.createdAt),
        status: typeof t.status === 'string' ? t.status : t.status?.type || 'unknown',
        originator: t.originator || null,
        source: t.source || null,
        cliVersion: t.cliVersion || null,
      }));
    return {
      threads,
      nextCursor: res?.nextCursor || null,
    };
  }

  async listSkills(cwd = null) {
    if (this.status !== 'online') return [];
    try {
      const res = await this.request('skills/list', { cwds: cwd ? [cwd] : [] }, 5000);
      const groups = Array.isArray(res?.data) ? res.data : [];
      const out = [];
      for (const g of groups) {
        const list = Array.isArray(g?.skills) ? g.skills : [];
        for (const s of list) {
          if (s?.name) out.push({ name: s.name, description: s.description || '', path: s.path || null, scope: 'codex' });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  _handleIncomingLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Response to our request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this._pending.delete(msg.id);
      if (this.config.transport === 'stdio') {
        this.latencyMs = Math.max(1, Date.now() - entry.sentAt);
      }
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (e.g. command / file change approval)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.emit('serverRequest', {
        nodeId: this.id,
        id: msg.id,
        method: msg.method,
        params: msg.params || {},
      });
      return;
    }

    // Server notification (streaming deltas, item lifecycle, turn lifecycle)
    if (typeof msg.method === 'string') {
      this.emit('notification', {
        nodeId: this.id,
        method: msg.method,
        params: msg.params || {},
      });
    }
  }
}
