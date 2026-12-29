import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import WebSocket from 'ws';

const EFFORT_SUFFIXES = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const IDLE_TTL_MS = 15 * 60 * 1000;
const ONLINE_MODELS_REFRESH_MS = 10 * 60 * 1000;

function resolveBinSpawn(bin, args) {
  if (process.platform === 'win32' && /\.(mjs|cjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, args: [bin, ...args] };
  }
  return { cmd: bin, args };
}

export function isAgyModelId(modelId) {
  const raw = String(modelId || '').trim().toLowerCase();
  return (
    raw.startsWith('agy:') ||
    raw.startsWith('gemini-') ||
    raw.startsWith('claude-')
  );
}

export function stripAgyPrefix(modelId) {
  const s = String(modelId || '').trim();
  return s.toLowerCase().startsWith('agy:') ? s.slice(4) : s;
}

export function canonicalAgyModelId(slug) {
  const clean = stripAgyPrefix(slug);
  return `agy:${clean}`;
}

/**
 * Parse raw `agy models` CLI text (including spinner CR bytes) into grouped canonical models
 * so effort variants (e.g. gemini-4-neon-low/medium/high/xhigh) show cleanly as one selectable
 * model with supportedReasoningEfforts + effortSlugs map.
 */
export function parseAgyModelsOutput(rawText) {
  const cleaned = String(rawText || '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[^\n]*\r/g, '');

  const rows = [];
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s{2,}(.+)$/.exec(trimmed) || /^([A-Za-z0-9][A-Za-z0-9._-]*)\t+(.+)$/.exec(trimmed);
    if (!match) continue;
    const slug = match[1].trim();
    const label = match[2].trim();
    if (slug.toLowerCase() === 'fetching' || slug.toLowerCase() === 'slug') continue;
    rows.push({ slug, label });
  }

  const grouped = new Map();
  const order = [];

  for (const { slug, label } of rows) {
    const suffixMatch = new RegExp(`^(.+)-(${EFFORT_SUFFIXES.join('|')})$`, 'i').exec(slug);
    const baseSlug = suffixMatch ? suffixMatch[1] : slug;
    const effort = suffixMatch ? suffixMatch[2].toLowerCase() : null;
    const baseLabel = suffixMatch
      ? label.replace(/\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim()
      : label;

    const id = canonicalAgyModelId(baseSlug);
    if (!grouped.has(id)) {
      const lower = baseSlug.toLowerCase();
      const family = lower.includes('orchestrator')
        ? 'orchestrator'
        : lower.startsWith('claude')
          ? 'claude'
          : 'gemini';
      grouped.set(id, {
        id,
        rawBaseSlug: baseSlug,
        displayName: baseLabel,
        provider: 'antigravity',
        family,
        isDefault: order.length === 0 || baseSlug === 'gemini-4-neon',
        effortSlugs: {},
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
      });
      order.push(id);
    }

    const entry = grouped.get(id);
    if (effort) {
      entry.effortSlugs[effort] = slug;
    } else {
      entry.effortSlugs.default = slug;
    }
  }

  return order.map((id) => {
    const entry = grouped.get(id);
    const efforts = EFFORT_ORDER.filter((e) => Boolean(entry.effortSlugs[e]));
    entry.supportedReasoningEfforts = efforts.map((e) => ({ reasoningEffort: e }));
    entry.defaultReasoningEffort = efforts.includes('medium')
      ? 'medium'
      : efforts[0] || null;
    return entry;
  });
}

export function resolveAgyModelSlug(modelId, requestedEffort, catalog = []) {
  const bare = stripAgyPrefix(modelId);
  const canonicalId = canonicalAgyModelId(bare);
  const entry = catalog.find((m) => m.id === canonicalId || m.rawBaseSlug === bare);

  // If user passed an explicit suffixed slug (e.g. agy:gemini-4-neon-xhigh), respect it verbatim!
  if (!entry) {
    return { slug: bare, effectiveEffort: requestedEffort || null };
  }

  const slugs = entry.effortSlugs || {};
  const available = EFFORT_ORDER.filter((e) => Boolean(slugs[e]));
  if (available.length === 0) {
    return { slug: slugs.default || entry.rawBaseSlug || bare, effectiveEffort: null };
  }

  const req = String(requestedEffort || 'medium').toLowerCase();
  if (slugs[req]) {
    return { slug: slugs[req], effectiveEffort: req };
  }

  // Clamp higher Codex efforts (persistent, ultra, max, xhigh) down to highest supported AGY effort
  const ladder = ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'];
  const idx = ladder.indexOf(req);
  if (idx >= 0) {
    for (let i = idx + 1; i < ladder.length; i++) {
      if (slugs[ladder[i]]) return { slug: slugs[ladder[i]], effectiveEffort: ladder[i] };
    }
  }
  const fallback = entry.defaultReasoningEffort || available[0];
  return { slug: slugs[fallback] || bare, effectiveEffort: fallback };
}

function normalizeAgyWindowLabel(windowKey, name = '') {
  const w = String(windowKey || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (w === '5h' || /five\s*hour|5\s*h/i.test(n)) return { id: '5h', label: '5시간', order: 0 };
  if (w === 'weekly' || /weekly|7\s*d/i.test(n)) return { id: 'weekly', label: '주간', order: 1 };
  if (w === 'daily' || /daily|24\s*h/i.test(n)) return { id: 'daily', label: '일간', order: 0.5 };
  return { id: w || 'quota', label: name || windowKey || '한도', order: 2 };
}

function parseIsoMs(val) {
  if (!val) return null;
  const ts = Date.parse(String(val));
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Parse `agy usage --json` (or legacy tab-separated `agy usage`) into normalized
 * `gemini` and `claude` quota buckets with remainingPercent, usedPercent, and resetsAt (ms).
 */
export function parseAgyUsageOutput(rawOrObj) {
  let obj = rawOrObj && typeof rawOrObj === 'object' ? rawOrObj : null;
  let rawText = typeof rawOrObj === 'string' ? rawOrObj : '';

  if (!obj && rawText.trim().startsWith('{')) {
    try {
      obj = JSON.parse(rawText.trim());
    } catch {
      obj = null;
    }
  }
  if (obj?.json && typeof obj.json === 'object') {
    rawText = obj.raw || rawText;
    obj = obj.json;
  }

  const out = { gemini: null, claude: null, description: null };

  // Pre-parse optional TSV summary (`obj.response` or raw text) so Proto3-omitted zero fields (0% remaining) can be recovered accurately.
  const tsvText = (typeof obj?.response === 'string' && obj.response) || rawText || '';
  const tsvLookup = new Map();
  if (tsvText) {
    const cleanedTsv = String(tsvText)
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      .replace(/[^\n]*\r/g, '');
    for (const line of cleanedTsv.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const cols = trimmed.split('\t').map((c) => c.trim());
      if (cols.length < 3) continue;
      const [gName, metric, pctStr, resetStr] = cols;
      const key = /claude/i.test(gName) ? 'claude' : /gemini/i.test(gName) ? 'gemini' : null;
      if (!key) continue;
      const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(pctStr || '');
      if (!pctMatch) continue;
      const meta = normalizeAgyWindowLabel('', metric);
      tsvLookup.set(`${key}:${meta.id}`, {
        remainingPercent: Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))),
        resetsAt: parseIsoMs(resetStr),
      });
    }
  }

  const groups = obj?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    out.description = obj?.command?.data?.description || null;
    for (const g of groups) {
      const gName = String(g?.name || '');
      const key = /claude/i.test(gName) ? 'claude' : /gemini/i.test(gName) ? 'gemini' : null;
      if (!key) continue;
      const windows = (Array.isArray(g.buckets) ? g.buckets : [])
        .map((b) => {
          const meta = normalizeAgyWindowLabel(b.window, b.name);
          const tsvFallback = tsvLookup.get(`${key}:${meta.id}`) || null;
          let remainingPercent = null;
          if (b.remaining_fraction !== undefined && b.remaining_fraction !== null && b.remaining_fraction !== '') {
            const frac = Number(b.remaining_fraction);
            if (Number.isFinite(frac)) {
              const pct = frac > 1 && frac <= 100 ? frac : frac * 100;
              remainingPercent = Math.max(0, Math.min(100, Math.round(pct)));
            }
          } else if (tsvFallback) {
            remainingPercent = tsvFallback.remainingPercent;
          } else if (b.id || b.window || b.name) {
            // Proto3 JSON omits numeric zero fields (remaining_fraction: 0 => exhausted 0%)
            remainingPercent = 0;
          }
          const usedPercent = remainingPercent != null ? Math.max(0, 100 - remainingPercent) : null;
          return {
            id: meta.id,
            label: meta.label,
            order: meta.order,
            bucketId: b.id || null,
            remainingPercent,
            usedPercent,
            resetsAt: parseIsoMs(b.reset_time) ?? tsvFallback?.resetsAt ?? null,
            description: b.description || null,
          };
        })
        .filter((w) => w.remainingPercent != null)
        .sort((a, b) => a.order - b.order)
        .map(({ order: _order, ...rest }) => rest);

      out[key] = {
        groupName: gName,
        description: g.description || null,
        windows,
      };
    }
    if (out.gemini || out.claude) return out;
  }

  // Fallback: parse tab-separated text lines from `agy usage`
  const textToParse = (typeof obj?.response === 'string' && obj.response) || rawText || '';
  const cleaned = String(textToParse)
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[^\n]*\r/g, '');
  const grouped = { gemini: [], claude: [] };
  const names = { gemini: 'Gemini Models', claude: 'Claude and GPT models' };

  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [gName, metric, pctStr, resetStr] = cols;
    const key = /claude/i.test(gName) ? 'claude' : /gemini/i.test(gName) ? 'gemini' : null;
    if (!key) continue;
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(pctStr || '');
    if (!pctMatch) continue;
    const remainingPercent = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
    const meta = normalizeAgyWindowLabel('', metric);
    names[key] = gName;
    grouped[key].push({
      id: meta.id,
      label: meta.label,
      order: meta.order,
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      resetsAt: parseIsoMs(resetStr),
    });
  }

  for (const key of ['gemini', 'claude']) {
    if (grouped[key].length > 0) {
      out[key] = {
        groupName: names[key],
        description: null,
        windows: grouped[key].sort((a, b) => a.order - b.order).map(({ order: _o, ...rest }) => rest),
      };
    }
  }
  return out;
}

class WarmAgyWorker extends EventEmitter {
  constructor({ mode, bin, host, port, authToken, hubUrl = null, workerNode = null, cwd, modelSlug, conversationId, sandbox, autoApprove, executionMode = null }) {
    super();
    this.mode = mode; // 'local' | 'remote'
    this.bin = bin;
    this.host = host;
    this.port = port;
    this.authToken = authToken;
    this.hubUrl = hubUrl || null;
    this.workerNode = workerNode || null;
    this.cwd = cwd;
    this.modelSlug = modelSlug;
    this.conversationId = conversationId || null;
    this.sandbox = Boolean(sandbox);
    this.autoApprove = Boolean(autoApprove);
    this.executionMode = executionMode || null; // null | 'plan' | 'auto' | 'accept-edits'

    this.child = null;
    this.ws = null;
    this.buf = '';
    this.closed = false;
    this.lastActiveAt = Date.now();
    this.configSig = JSON.stringify({
      cwd: this.cwd,
      modelSlug: this.modelSlug,
      sandbox: this.sandbox,
      autoApprove: this.autoApprove,
      executionMode: this.executionMode,
    });
  }

  async connect() {
    if (this.mode === 'local') {
      const args = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--model', this.modelSlug,
      ];
      if (this.executionMode) args.push('--mode', this.executionMode);
      if (this.conversationId) args.push('--conversation', this.conversationId);
      if (this.sandbox) args.push('--sandbox');
      if (this.autoApprove && this.executionMode !== 'plan') args.push('--dangerously-skip-permissions');

      const launch = resolveBinSpawn(this.bin, args);
      const child = spawn(launch.cmd, launch.args, {
        cwd: existsSync(this.cwd) ? this.cwd : process.cwd(),
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      let stderrTail = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (line) this._onLine(line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-1500);
      });
      child.on('error', (err) => {
        this.closed = true;
        this.emit('exit', { code: 1, error: err.message });
      });
      child.on('exit', (code, signal) => {
        this.closed = true;
        this.emit('exit', {
          code,
          signal,
          error: code !== 0 && !signal ? stderrTail.trim().slice(-240) || `agy exited (${code})` : null,
        });
      });
      return;
    }

    // Remote WebSocket stream to remote-node.mjs /agy/ws
    const params = new URLSearchParams({
      model: this.modelSlug,
      cwd: this.cwd || '',
      sandbox: this.sandbox ? '1' : '0',
      autoApprove: this.autoApprove ? '1' : '0',
    });
    if (this.conversationId) params.set('conversationId', this.conversationId);
    if (this.hubUrl) params.set('hubUrl', this.hubUrl);
    if (this.workerNode) params.set('workerNode', this.workerNode);

    const url = `ws://${this.host}:${this.port}/agy/ws?${params.toString()}`;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${this.authToken}` },
        handshakeTimeout: 8000,
      });
      this.ws = ws;
      ws.once('open', () => resolve());
      ws.once('error', (err) => {
        this.closed = true;
        reject(new Error(`Remote AGY WS failed (${this.host}:${this.port}): ${err.message}`));
      });
      ws.on('message', (data) => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) this._onLine(trimmed);
        }
      });
      ws.on('close', (code, reasonBuf) => {
        this.closed = true;
        this.emit('exit', {
          code,
          error: code !== 1000 ? reasonBuf?.toString('utf8') || `Remote AGY closed (${code})` : null,
        });
      });
    });
  }

  _onLine(line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    this.lastActiveAt = Date.now();
    const cid = ev.conversation_id || ev.step_update?.conversation_id || ev.result?.conversation_id;
    if (cid && !this.conversationId) {
      this.conversationId = cid;
    }
    this.emit('event', ev);
  }

  sendPrompt(text) {
    if (this.closed) throw new Error('Antigravity worker is closed');
    this.lastActiveAt = Date.now();
    const payload = JSON.stringify({ event: 'user', message: { content: String(text || '') } });
    if (this.mode === 'local') {
      if (!this.child?.stdin?.writable) throw new Error('Local agy stdin not writable');
      this.child.stdin.write(payload + '\n');
    } else {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Remote agy WS not open');
      this.ws.send(payload);
    }
  }

  kill() {
    if (this.closed) return;
    this.closed = true;
    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.child = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

export class AntigravityNodeClient extends EventEmitter {
  constructor(nodeConfig, { authToken, hubUrl = null, logger = console } = {}) {
    super();
    this.config = { ...nodeConfig };
    this.authToken = authToken || '';
    this.hubUrl = hubUrl || null;
    this.log = logger;

    this.status = 'offline'; // offline | online | error
    this.lastError = null;
    this.version = null;
    this.models = [];
    this.unsupportedModels = new Set();
    this.workers = new Map(); // sessionKey -> WarmAgyWorker
    this._stopped = false;
    this._refreshTimer = null;
    this._lastModelsRefreshAt = 0;
    this._idleSweep = setInterval(() => this._reapIdleWorkers(), 60_000);
    this._idleSweep.unref?.();
  }

  get id() {
    return this.config.id;
  }

  getSummary() {
    return {
      status: this.status,
      version: this.version,
      lastError: this.lastError,
      modelsCount: this.models.length,
      models: this.models,
    };
  }

  updateConfig(patch) {
    this.config = { ...this.config, ...patch };
    this.refresh().catch(() => {});
  }

  start() {
    this._stopped = false;
    if (!this.config.enabled) {
      this._setStatus('offline', 'Disabled');
      return;
    }
    this.refresh().catch(() => {});
    // Periodically refresh remote/local agy availability (every 60s when offline, 10m when online)
    this._refreshTimer = setInterval(() => {
      if (this._stopped || !this.config.enabled) return;
      if (this.status !== 'online' || Date.now() - this._lastModelsRefreshAt >= ONLINE_MODELS_REFRESH_MS) {
        this.refresh().catch(() => {});
      }
    }, 60_000);
    this._refreshTimer.unref?.();
  }

  _filterSupportedModels(models) {
    if (!Array.isArray(models)) return [];
    if (this.unsupportedModels.size === 0) return models;
    return models.filter((m) => {
      const id = String(m?.id || '').trim().toLowerCase();
      const base = String(m?.rawBaseSlug || stripAgyPrefix(id)).trim().toLowerCase();
      return !this.unsupportedModels.has(id) && !this.unsupportedModels.has(base);
    });
  }

  markModelUnsupported(modelId) {
    const bare = stripAgyPrefix(modelId).trim().toLowerCase();
    const canonical = canonicalAgyModelId(bare).toLowerCase();
    if (!bare) return false;
    this.unsupportedModels.add(bare);
    this.unsupportedModels.add(canonical);
    const before = this.models.length;
    this.models = this._filterSupportedModels(this.models);
    const removed = this.models.length !== before;
    if (removed) {
      this.emit('status', this.getSummary());
    }
    if (!this._stopped && this.config.enabled) {
      this.refresh().catch(() => {});
    }
    return removed;
  }

  stop() {
    this._stopped = true;
    clearInterval(this._refreshTimer);
    clearInterval(this._idleSweep);
    for (const w of this.workers.values()) w.kill();
    this.workers.clear();
  }

  _setStatus(status, lastError = null) {
    this.status = status;
    this.lastError = lastError;
    this.emit('status', this.getSummary());
  }

  _reapIdleWorkers() {
    const cutoff = Date.now() - IDLE_TTL_MS;
    for (const [key, w] of this.workers.entries()) {
      if (w.closed || w.lastActiveAt < cutoff) {
        w.kill();
        this.workers.delete(key);
      }
    }
  }

  async refresh() {
    if (!this.config.enabled) {
      this._setStatus('offline', 'Disabled');
      return this.getSummary();
    }

    if (this.config.transport === 'stdio') {
      const bin = this.config.agyBin || 'agy';
      if ((bin.includes('/') || bin.includes('\\')) && !existsSync(bin)) {
        this.models = [];
        this._setStatus('offline', `agy 미설치 (${bin})`);
        return this.getSummary();
      }
      try {
        const verLaunch = resolveBinSpawn(bin, ['--version']);
        const ver = spawnSync(verLaunch.cmd, verLaunch.args, { encoding: 'utf8', timeout: 5000 });
        if (ver.error || ver.status !== 0) {
          this.models = [];
          this._setStatus('offline', ver.error?.message || 'agy not available');
          return this.getSummary();
        }
        this.version = (ver.stdout || '').trim().split('\n')[0] || 'unknown';

        const modelsOut = await new Promise((resolve, reject) => {
          const modelsLaunch = resolveBinSpawn(bin, ['models']);
          const proc = spawn(modelsLaunch.cmd, modelsLaunch.args, { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          const timer = setTimeout(() => {
            try { proc.kill('SIGTERM'); } catch {}
            reject(new Error('agy models timed out'));
          }, 15_000);
          proc.stdout.setEncoding('utf8');
          proc.stdout.on('data', (c) => { out += c; });
          proc.stderr.setEncoding('utf8');
          proc.stderr.on('data', (c) => { err += c; });
          proc.on('error', (e) => { clearTimeout(timer); reject(e); });
          proc.on('exit', (code) => {
            clearTimeout(timer);
            if (code !== 0 && !out.trim()) reject(new Error(err.trim() || `agy models exited (${code})`));
            else resolve(out + '\n' + err);
          });
        });

        const parsed = this._filterSupportedModels(parseAgyModelsOutput(modelsOut));
        if (parsed.length === 0) {
          this.models = [];
          this._setStatus('error', 'agy 로그인 필요 (터미널에서 agy login 실행)');
          return this.getSummary();
        }
        this._lastModelsRefreshAt = Date.now();
        this.models = parsed;
        this._setStatus('online', null);
      } catch (err) {
        this.models = [];
        this._setStatus('error', err?.message || 'agy probe failed');
      }
      return this.getSummary();
    }

    // Remote Windows/Linux node via remote-node.mjs /agy/models
    const host = this.config.host;
    const port = this.config.port || 4871;
    if (!host) {
      this._setStatus('offline', 'Remote host not configured');
      return this.getSummary();
    }
    try {
      const res = await fetch(`http://${host}:${port}/agy/models`, {
        headers: { Authorization: `Bearer ${this.authToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        this.models = [];
        this._setStatus('offline', body.error || `Remote AGY unavailable (${res.status})`);
        return this.getSummary();
      }
      const data = await res.json();
      this.version = data.version || null;
      const rawModels = Array.isArray(data.models) && data.models.length > 0
        ? data.models
        : parseAgyModelsOutput(data.raw || '');
      this.models = this._filterSupportedModels(rawModels);
      if (this.models.length > 0) {
        this._lastModelsRefreshAt = Date.now();
        this._setStatus('online', null);
      } else {
        this._setStatus('offline', data.error || 'Remote agy 미설치/미로그인');
      }
    } catch (err) {
      this.models = [];
      this._setStatus('offline', err?.message || 'Remote node unreachable');
    }
    return this.getSummary();
  }

  async ensureReady() {
    if (this.status === 'online') return;
    await this.refresh();
    if (this.status !== 'online') {
      throw new Error(`Antigravity (agy) on node "${this.id}" is not ready: ${this.lastError || this.status}`);
    }
  }

  async acquireWorker(sessionKey, { cwd, modelSlug, conversationId, sandbox, autoApprove, executionMode = null }) {
    const existing = this.workers.get(sessionKey);
    const sig = JSON.stringify({
      cwd,
      modelSlug,
      sandbox: Boolean(sandbox),
      autoApprove: Boolean(autoApprove),
      executionMode: executionMode || null,
    });
    if (existing && !existing.closed && existing.configSig === sig) {
      return existing;
    }
    if (existing) {
      existing.kill();
      this.workers.delete(sessionKey);
    }

    const worker = new WarmAgyWorker({
      mode: this.config.transport === 'stdio' ? 'local' : 'remote',
      bin: this.config.agyBin || 'agy',
      host: this.config.host,
      port: this.config.port || 4871,
      authToken: this.authToken,
      hubUrl: this.hubUrl,
      workerNode: this.config.id,
      cwd,
      modelSlug,
      conversationId,
      sandbox,
      autoApprove,
      executionMode,
    });
    await worker.connect();
    this.workers.set(sessionKey, worker);
    worker.once('exit', () => {
      if (this.workers.get(sessionKey) === worker) {
        this.workers.delete(sessionKey);
      }
    });
    return worker;
  }

  async compactConversation(conversationId) {
    if (!conversationId) return { ok: false, reason: 'No conversation ID' };
    if (this.config.transport !== 'stdio') {
      return { ok: false, reason: 'Remote AGY compact not supported' };
    }
    const bin = this.config.agyBin || 'agy';
    return new Promise((resolve) => {
      const launch = resolveBinSpawn(bin, ['conversations', 'compact', conversationId]);
      const proc = spawn(launch.cmd, launch.args, {
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch {}
        resolve({ ok: false, reason: 'agy compact timed out' });
      }, 30_000);
      timer.unref?.();
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (c) => { out += c; });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (c) => { err += c; });
      proc.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, reason: e.message }); });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ ok: true, output: (out || err).trim() });
        else resolve({ ok: false, reason: (err || out).trim() || `exit ${code}` });
      });
    });
  }

  async getUsage() {
    if (!this.config.enabled) return null;

    if (this.config.transport === 'stdio') {
      const bin = this.config.agyBin || 'agy';
      if ((bin.includes('/') || bin.includes('\\')) && !existsSync(bin)) return null;
      const raw = await new Promise((resolve, reject) => {
        const launch = resolveBinSpawn(bin, ['usage', '--json']);
        const proc = spawn(launch.cmd, launch.args, { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          try { proc.kill('SIGTERM'); } catch {}
          reject(new Error('agy usage timed out'));
        }, 15_000);
        timer.unref?.();
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (c) => { out += c; });
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (c) => { err += c; });
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('exit', (code) => {
          clearTimeout(timer);
          if (code !== 0 && !out.trim()) reject(new Error(err.trim() || `agy usage exited (${code})`));
          else resolve(out.trim() || err.trim());
        });
      });
      return parseAgyUsageOutput(raw);
    }

    const host = this.config.host;
    const port = this.config.port || 4871;
    if (!host) return null;
    const res = await fetch(`http://${host}:${port}/agy/usage`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Remote AGY usage HTTP ${res.status}`);
    }
    const data = await res.json();
    return parseAgyUsageOutput(data);
  }

  killWorker(sessionKey) {
    const w = this.workers.get(sessionKey);
    if (w) {
      w.kill();
      this.workers.delete(sessionKey);
    }
  }
}
