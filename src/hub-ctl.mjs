#!/usr/bin/env node
/**
 * AgentCord CLI entrypoint:
 *   agent-cord start | stop | restart | status | demo | mcp | mcp-config
 * Also auto-dispatches to MCP stdio server when invoked with `mcp`, `--mcp`, or `--client=...`
 * so `npx -y github:<user>/agent-cord --demo --client=claude` works out of the box.
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliArgs = process.argv.slice(2);
const firstArg = (cliArgs[0] || '').toLowerCase();
const wantsMcp =
  firstArg === 'mcp' ||
  cliArgs.includes('--mcp') ||
  cliArgs.some((a) => a.startsWith('--client='));

if (wantsMcp) {
  await import('./mcp-stdio.mjs');
} else if (firstArg === 'demo') {
  process.argv = [process.argv[0], join(__dirname, '..', 'scripts', 'demo.mjs'), ...cliArgs.slice(1)];
  await import('../scripts/demo.mjs');
} else if (firstArg === 'mcp-config' || firstArg === 'mcp:config') {
  process.argv = [process.argv[0], join(__dirname, '..', 'scripts', 'mcp-config.mjs'), ...cliArgs.slice(1)];
  await import('../scripts/mcp-config.mjs');
} else {
  const { ensureDataDir, loadConfig, LOG_PATH, PID_PATH } = await import('./config.mjs');
  const HUB_ENTRY = join(__dirname, 'hub.mjs');
  const cfg = loadConfig();
  const LOCAL_BASE = `http://127.0.0.1:${cfg.port}`;
  const forceLocal = cliArgs.includes('--local');
  const configuredRemoteUrl = !forceLocal
    ? (process.env.AGENT_CORD_HUB_URL || (typeof cfg.hubUrl === 'string' ? cfg.hubUrl : '') || '').trim().replace(/\/+$/, '')
    : '';
  const BASE = configuredRemoteUrl || LOCAL_BASE;
  const IS_REMOTE = !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(BASE);
  const AUTH_HEADERS = cfg.authToken ? { Authorization: `Bearer ${cfg.authToken}` } : {};

  async function ping(base = BASE) {
    try {
      const res = await fetch(`${base}/api/ping`, { headers: AUTH_HEADERS, signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function readPid() {
    if (!existsSync(PID_PATH)) return null;
    const n = Number(readFileSync(PID_PATH, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  async function stopHub() {
    const live = await ping(LOCAL_BASE);
    const pid = live?.pid || readPid();
    if (!pid) {
      console.log('[agent-cord] Hub is not running.');
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already stopped
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (!(await ping(LOCAL_BASE))) {
        try {
          unlinkSync(PID_PATH);
        } catch {
          // ignore
        }
        console.log(`[agent-cord] Stopped Hub (pid ${pid}).`);
        return;
      }
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    console.log(`[agent-cord] Force-stopped Hub (pid ${pid}).`);
  }

  async function startHub() {
    const existing = await ping(LOCAL_BASE);
    if (existing) {
      console.log(`[agent-cord] Hub already running on ${LOCAL_BASE} (pid ${existing.pid}).`);
      return;
    }
    ensureDataDir();
    const logFd = openSync(LOG_PATH, 'a');
    const child = spawn(process.execPath, [HUB_ENTRY], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const info = await ping(LOCAL_BASE);
      if (info) {
        console.log(`[agent-cord] Hub started on ${LOCAL_BASE} (pid ${info.pid}).`);
        return;
      }
    }
    console.error(`[agent-cord] Hub did not respond on ${LOCAL_BASE}. See ${LOG_PATH}`);
    process.exit(1);
  }

  const cmd = firstArg || 'status';
  if (cmd === 'start') {
    if (IS_REMOTE) {
      console.error(`[agent-cord] Configured for remote Hub (${BASE}). Pass --local to start a local Hub anyway.`);
      process.exit(1);
    }
    await startHub();
  } else if (cmd === 'stop') {
    await stopHub();
  } else if (cmd === 'restart') {
    if (IS_REMOTE) {
      console.error(`[agent-cord] Configured for remote Hub (${BASE}). Pass --local to restart a local Hub anyway.`);
      process.exit(1);
    }
    await stopHub();
    await startHub();
  } else if (cmd === 'status') {
    const info = await ping(BASE);
    if (!info) {
      console.log(`[agent-cord] Hub OFFLINE (${BASE})`);
      process.exit(1);
    }
    const boot = await fetch(`${BASE}/api/bootstrap`, { headers: AUTH_HEADERS }).then((r) => r.json());
    const meta = info.pid ? ` (pid ${info.pid}, uptime ${info.uptimeSec}s)` : ' (remote)';
    console.log(`[agent-cord] Hub ONLINE on ${BASE}${meta}`);
    for (const n of boot.nodes || []) {
      console.log(
        `  - ${n.id} (${n.short}): ${n.status}${n.latencyMs != null ? ` · ${n.latencyMs}ms` : ''} · codex=${n.codexStatus || n.status}(${n.codexModelsCount ?? 0}) · agy=${n.agyStatus || 'offline'}(${n.agyModelsCount ?? 0})`
      );
    }
  } else {
    console.error('Usage: agent-cord <start|stop|restart|status|demo|mcp|mcp-config>');
    process.exit(1);
  }
}
