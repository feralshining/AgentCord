import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR = process.env.AGENT_CORD_HOME || join(homedir(), '.agent-cord');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');
export const DB_PATH = join(DATA_DIR, 'cord.db');
export const PID_PATH = join(DATA_DIR, 'hub.pid');
export const LOG_PATH = join(DATA_DIR, 'hub.log');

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

export function detectLocalCodexBin() {
  if (process.env.AGENT_CORD_CODEX_BIN && existsSync(process.env.AGENT_CORD_CODEX_BIN)) {
    return process.env.AGENT_CORD_CODEX_BIN;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          join(homedir(), '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
          join(homedir(), '.codex', '.sandbox-bin', 'codex.exe'),
          join(homedir(), '.local', 'bin', 'codex.exe'),
        ]
      : [
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          join(homedir(), '.local/bin/codex'),
        ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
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

export const DEFAULT_CODEX_MODEL = 'gpt-5.3-codex';
export const DEFAULT_AGY_MODEL = 'agy:gemini-2.5-pro';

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
    };
  };

  return {
    version: 1,
    host: process.env.AGENT_CORD_HOST || '0.0.0.0',
    port: Number(process.env.AGENT_CORD_PORT || 4870),
    tailscaleIp: tsIp,
    authToken: randomBytes(24).toString('hex'),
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

export function ensureDataDir() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

export function loadConfig() {
  ensureDataDir();
  if (!existsSync(CONFIG_PATH)) {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  const base = defaultConfig();
  const mergedNodes = { ...base.nodes };
  for (const [id, nodeRaw] of Object.entries(raw.nodes || {})) {
    mergedNodes[id] = { ...(base.nodes[id] || {}), ...(nodeRaw || {}) };
  }
  const merged = {
    ...base,
    ...raw,
    defaults: { ...base.defaults, ...(raw.defaults || {}) },
    nodes: mergedNodes,
  };
  if (process.env.AGENT_CORD_PORT) merged.port = Number(process.env.AGENT_CORD_PORT);
  if (process.env.AGENT_CORD_HOST) merged.host = process.env.AGENT_CORD_HOST;
  return merged;
}

export function saveConfig(cfg) {
  ensureDataDir();
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, CONFIG_PATH);
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // Ignore on platforms that do not support chmod.
  }
}

export function sanitizeConfigForClient(cfg) {
  return {
    port: cfg.port,
    tailscaleIp: cfg.tailscaleIp,
    defaults: cfg.defaults,
    nodes: cfg.nodes,
  };
}
