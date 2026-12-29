import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { defaultNotificationsConfig, normalizeNotificationsConfig, sanitizeNotificationsForClient } from './notifier.mjs';

export const DATA_DIR = process.env.AGENT_CORD_HOME || join(homedir(), '.agent-cord');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');
export const DB_PATH = join(DATA_DIR, 'cord.db');
export const PID_PATH = join(DATA_DIR, 'hub.pid');
export const LOG_PATH = join(DATA_DIR, 'hub.log');

export const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateNodeId(id) {
  if (typeof id !== 'string') {
    throw new Error('Node ID is required and must be a string');
  }
  const clean = id.trim();
  if (!NODE_ID_RE.test(clean)) {
    throw new Error(
      `Invalid node ID "${id}". Must match /^[a-z0-9][a-z0-9_-]{0,31}$/ (lowercase letters, digits, hyphens, underscores; 1-32 chars).`
    );
  }
  if (clean === 'all') {
    throw new Error('Node ID "all" is reserved');
  }
  return clean;
}

export function normalizeNodeOs(os, fallbackId = '', { strict = false } = {}) {
  const raw = typeof os === 'string' ? os.trim().toLowerCase() : '';
  if (!raw) {
    const id = String(fallbackId || '').trim().toLowerCase();
    if (id === 'mac' || id.startsWith('mac')) return 'macos';
    if (id === 'win' || id.startsWith('win')) return 'windows';
    return 'linux';
  }
  if (raw === 'macos' || raw === 'mac' || raw === 'darwin' || raw === 'osx') return 'macos';
  if (raw === 'windows' || raw === 'win' || raw === 'win32') return 'windows';
  if (raw === 'linux') return 'linux';
  if (strict) {
    throw new Error(`Invalid node os "${os}". Expected "macos", "windows", or "linux".`);
  }
  return 'linux';
}

export function normalizeNodeTags(tags) {
  let list = [];
  if (Array.isArray(tags)) {
    list = tags;
  } else if (typeof tags === 'string') {
    list = tags.split(',');
  } else {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item ?? '').trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 32) break;
  }
  return out;
}

export function normalizeNodeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(meta)) {
    const key = String(rawKey ?? '').trim().slice(0, 64);
    if (!key || FORBIDDEN_META_KEYS.has(key)) continue;
    if (rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal).trim().slice(0, 512);
    if (!val) continue;
    out[key] = val;
    count += 1;
    if (count >= 64) break;
  }
  return out;
}

export function normalizePublicBaseUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) return '';
  if (typeof rawUrl !== 'string') {
    throw new Error('publicBaseUrl must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid publicBaseUrl');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed publicBaseUrl: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported publicBaseUrl protocol: ${parsed.protocol}`);
  }
  return parsed.href.replace(/\/+$/, '');
}

export function normalizeNodeConfig(id, nodeRaw = {}, baseNode = null) {
  const cleanId = String(nodeRaw?.id || id || '').trim();
  const merged = { ...(baseNode || {}), ...(nodeRaw || {}) };
  const os = normalizeNodeOs(merged.os, cleanId);
  const transport = merged.transport === 'stdio' ? 'stdio' : 'ws';
  const fallbackShort =
    cleanId.slice(0, 4).toUpperCase() || (os === 'windows' ? 'WIN' : os === 'macos' ? 'MAC' : 'LNX');
  const short = String(merged.short || fallbackShort).trim().slice(0, 8).toUpperCase() || fallbackShort;
  const defaultCwd =
    merged.defaultCwd !== undefined && merged.defaultCwd !== null
      ? String(merged.defaultCwd)
      : transport === 'stdio'
        ? homedir()
        : os === 'windows'
          ? 'C:\\Users\\Public'
          : os === 'macos'
            ? '~'
            : '/home';

  const out = {
    ...merged,
    id: cleanId,
    label: String(merged.label || cleanId).trim() || cleanId,
    short,
    os,
    transport,
    defaultCwd,
    enabled: merged.enabled !== undefined ? Boolean(merged.enabled) : transport === 'stdio',
    tags: normalizeNodeTags(merged.tags),
    meta: normalizeNodeMeta(merged.meta),
  };

  if (transport === 'ws') {
    out.host = String(merged.host ?? '').trim();
    const portNum = Number(merged.port);
    out.port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 4871;
  } else {
    out.codexBin = merged.codexBin || detectLocalCodexBin();
    out.agyBin = merged.agyBin || detectLocalAgyBin();
  }
  return out;
}

function detectTailscaleIp() {
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address.startsWith('100.')) {
        const second = Number(entry.address.split('.')[1]);
        if (second >= 64 && second <= 127) {
          return entry.address;
        }
      }
    }
  }
  return null;
}

export function isWindowsAppsPath(p) {
  return /[\\/]WindowsApps[\\/]/i.test(String(p || ''));
}

export function findCodeModeHost(codexBin, plat = process.platform) {
  if (!codexBin || !/[\\/]/.test(codexBin)) return null;
  const hostName = plat === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host';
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

export function detectLocalCodexBin() {
  if (process.env.AGENT_CORD_CODEX_BIN && existsSync(process.env.AGENT_CORD_CODEX_BIN)) {
    return process.env.AGENT_CORD_CODEX_BIN;
  }
  const candidates = [];
  const pushUnique = (p) => {
    if (p && existsSync(p) && !candidates.includes(p)) candidates.push(p);
  };
  if (process.platform === 'win32') {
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
    for (const p of [
      join(homedir(), '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
      join(homedir(), '.codex', '.sandbox-bin', 'codex.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'codex', 'codex.exe'),
      join(homedir(), '.local', 'bin', 'codex.exe'),
    ]) {
      pushUnique(p);
    }
  } else {
    for (const p of [
      join(homedir(), '.local/bin/codex'),
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ]) {
      pushUnique(p);
    }
  }
  // Prefer candidates that have a companion codex-code-mode-host executable
  const withHost = candidates.find((p) => Boolean(findCodeModeHost(p)));
  if (withHost) return withHost;
  if (candidates.length > 0) return candidates[0];
  return 'codex';
}

export function detectLocalAgyBin() {
  if (process.env.AGENT_CORD_AGY_BIN && existsSync(process.env.AGENT_CORD_AGY_BIN)) {
    return process.env.AGENT_CORD_AGY_BIN;
  }
  const candidates = [
    join(homedir(), '.local/bin/agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return 'agy';
}

export const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra';
export const DEFAULT_AGY_MODEL = 'agy:gemini-4-neon';

export function detectLocalNodeId(platform = process.platform) {
  if (platform === 'win32') return 'win';
  if (platform === 'linux') return 'linux';
  return 'mac';
}

export function defaultConfig(platform = process.platform) {
  const tsIp = detectTailscaleIp() || '127.0.0.1';
  const localId = detectLocalNodeId(platform);
  const hostName = hostname();
  const makeNode = ({ id, short, os, localLabel, remoteLabel, remoteCwd }) => {
    const isLocal = id === localId;
    if (isLocal) {
      return {
        id,
        label: `${localLabel} (${hostName})`,
        short,
        os,
        transport: 'stdio',
        codexBin: detectLocalCodexBin(),
        agyBin: detectLocalAgyBin(),
        defaultCwd: homedir(),
        enabled: true,
        tags: [],
        meta: {},
      };
    }
    return {
      id,
      label: remoteLabel,
      short,
      os,
      transport: 'ws',
      host: '',
      port: 4871,
      defaultCwd: remoteCwd,
      enabled: false,
      tags: [],
      meta: {},
    };
  };

  return {
    version: 1,
    host: process.env.AGENT_CORD_HOST || '0.0.0.0',
    port: Number(process.env.AGENT_CORD_PORT || 4870),
    tailscaleIp: tsIp,
    publicBaseUrl: '',
    authToken: randomBytes(24).toString('hex'),
    notifications: defaultNotificationsConfig(),
    defaults: {
      model: DEFAULT_CODEX_MODEL,
      effort: 'medium',
      serviceTier: 'default',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    nodes: {
      mac: makeNode({
        id: 'mac',
        short: 'MAC',
        os: 'macos',
        localLabel: 'Mac',
        remoteLabel: 'Mac (Remote)',
        remoteCwd: '~',
      }),
      win: makeNode({
        id: 'win',
        short: 'WIN',
        os: 'windows',
        localLabel: 'Windows',
        remoteLabel: 'Windows PC (Remote)',
        remoteCwd: 'C:\\Users\\Public',
      }),
      linux: makeNode({
        id: 'linux',
        short: 'LNX',
        os: 'linux',
        localLabel: 'Linux',
        remoteLabel: 'Linux Server (Remote)',
        remoteCwd: '/home',
      }),
    },
  };
}

export function ensureDataDir(dir = DATA_DIR) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function loadConfig(configPath = CONFIG_PATH) {
  ensureDataDir(dirname(configPath));
  if (!existsSync(configPath)) {
    const cfg = defaultConfig();
    saveConfig(cfg, configPath);
    return cfg;
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const base = defaultConfig();
  const rawNodes = raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : null;
  const rawNodeEntries = rawNodes ? Object.entries(rawNodes) : [];
  const mergedNodes = {};
  if (rawNodeEntries.length > 0) {
    for (const [id, nodeRaw] of rawNodeEntries) {
      mergedNodes[id] = normalizeNodeConfig(id, nodeRaw, base.nodes[id] || null);
    }
  } else {
    for (const [id, nodeBase] of Object.entries(base.nodes)) {
      mergedNodes[id] = normalizeNodeConfig(id, nodeBase, nodeBase);
    }
  }
  let publicBaseUrl = '';
  if (typeof raw.publicBaseUrl === 'string' && raw.publicBaseUrl.trim()) {
    try {
      publicBaseUrl = normalizePublicBaseUrl(raw.publicBaseUrl);
    } catch {
      publicBaseUrl = '';
    }
  }
  let notifications = defaultNotificationsConfig();
  if (raw.notifications && typeof raw.notifications === 'object') {
    try {
      notifications = normalizeNotificationsConfig(raw.notifications);
    } catch {
      notifications = defaultNotificationsConfig();
    }
  }
  const merged = {
    ...base,
    ...raw,
    publicBaseUrl,
    notifications,
    defaults: { ...base.defaults, ...(raw.defaults || {}) },
    nodes: mergedNodes,
  };
  if (process.env.AGENT_CORD_PORT) merged.port = Number(process.env.AGENT_CORD_PORT);
  if (process.env.AGENT_CORD_HOST) merged.host = process.env.AGENT_CORD_HOST;
  return merged;
}

export function saveConfig(cfg, configPath = CONFIG_PATH) {
  ensureDataDir(dirname(configPath));
  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Ignore on platforms that do not support chmod.
  }
}

export function sanitizeConfigForClient(cfg) {
  return {
    port: cfg.port,
    tailscaleIp: cfg.tailscaleIp,
    publicBaseUrl: typeof cfg.publicBaseUrl === 'string' ? cfg.publicBaseUrl : '',
    notifications: sanitizeNotificationsForClient(cfg.notifications),
    defaults: cfg.defaults,
    nodes: cfg.nodes,
  };
}
