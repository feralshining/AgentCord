#!/usr/bin/env node
/**
 * AgentCord Remote Node Supervisor (Zero-dependency, Windows & Linux)
 *
 * Keeps `remote-node.mjs` running persistently across crashes, Codex updates,
 * and hung event-loop states with automatic log rotation and bounded backoff.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const envPath = join(dir, 'node.env.json');
const entryPath = join(dir, 'remote-node.mjs');
const logPath = join(dir, 'node.log');
const errPath = join(dir, 'node.err.log');

const BASE_RESTART_MS = Number(process.env.AGENT_CORD_SUPERVISOR_RESTART_MS || 2000);
const MAX_RESTART_MS = Number(process.env.AGENT_CORD_SUPERVISOR_MAX_RESTART_MS || 15_000);
const HEALTH_INTERVAL_MS = Number(process.env.AGENT_CORD_SUPERVISOR_HEALTH_MS || 45_000);
const HEALTH_GRACE_MS = Number(process.env.AGENT_CORD_SUPERVISOR_GRACE_MS || 60_000);
const MAX_HEALTH_FAILURES = 3;

function rotateIfLarge(p, maxBytes = 5 * 1024 * 1024) {
  try {
    if (existsSync(p) && statSync(p).size > maxBytes) {
      renameSync(p, `${p}.old`);
    }
  } catch {
    // ignore log rotation failures
  }
}

function loadEnvConfig() {
  try {
    if (!existsSync(envPath)) return {};
    const raw = readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function probeLocalHealth(port, token) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: Number(port) || 4871,
        path: '/health',
        method: 'GET',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        timeout: 4000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

let child = null;
let stopping = false;
let restartTimer = null;
let healthTimer = null;
let consecutiveFastExits = 0;
let consecutiveHealthFails = 0;
let startedAt = 0;
let activeEnvCfg = {};

function clearHealthWatchdog() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  consecutiveHealthFails = 0;
}

function startHealthWatchdog(proc, envCfg, errStream) {
  clearHealthWatchdog();
  if (HEALTH_INTERVAL_MS <= 0) return;
  const port = Number(envCfg.AGENT_CORD_PORT || process.env.AGENT_CORD_PORT || 4871);
  const token = String(envCfg.AGENT_CORD_TOKEN || process.env.AGENT_CORD_TOKEN || '').trim();
  healthTimer = setInterval(async () => {
    if (stopping || child !== proc) return;
    if (Date.now() - startedAt < HEALTH_GRACE_MS) return;
    const ok = await probeLocalHealth(port, token);
    if (stopping || child !== proc) return;
    if (ok) {
      consecutiveHealthFails = 0;
      return;
    }
    consecutiveHealthFails++;
    if (consecutiveHealthFails >= MAX_HEALTH_FAILURES) {
      try {
        errStream.write(
          `[${new Date().toISOString()}] [supervisor] /health failed ${consecutiveHealthFails}x on port ${port}; restarting remote-node.mjs\n`
        );
      } catch {
        // ignore
      }
      consecutiveHealthFails = 0;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (child === proc && proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 3000).unref();
    }
  }, HEALTH_INTERVAL_MS);
  healthTimer.unref();
}

function startChild() {
  if (stopping) return;
  restartTimer = null;
  rotateIfLarge(logPath);
  rotateIfLarge(errPath);

  const envCfg = loadEnvConfig();
  activeEnvCfg = envCfg;
  const outStream = createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });
  const errStream = createWriteStream(errPath, { flags: 'a', encoding: 'utf8' });
  outStream.write(`[${new Date().toISOString()}] [supervisor] starting remote-node.mjs\n`);

  startedAt = Date.now();
  const proc = spawn(process.execPath, [entryPath], {
    env: { ...process.env, ...envCfg },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child = proc;

  proc.stdout.on('data', (chunk) => outStream.write(chunk));
  proc.stderr.on('data', (chunk) => errStream.write(chunk));
  proc.on('error', (err) => {
    errStream.write(`[${new Date().toISOString()}] [supervisor] spawn error: ${err.message}\n`);
  });

  startHealthWatchdog(proc, activeEnvCfg, errStream);

  proc.on('exit', (code, signal) => {
    clearHealthWatchdog();
    const uptimeMs = Date.now() - startedAt;
    if (uptimeMs >= 30_000) {
      consecutiveFastExits = 0;
    } else {
      consecutiveFastExits++;
    }
    const delayMs = Math.min(BASE_RESTART_MS * Math.pow(2, Math.max(0, consecutiveFastExits - 1)), MAX_RESTART_MS);
    outStream.write(
      `[${new Date().toISOString()}] [supervisor] exited code=${code} signal=${signal} uptime=${Math.round(uptimeMs / 1000)}s nextRestartMs=${delayMs}\n`
    );
    outStream.end();
    errStream.end();
    if (child === proc) child = null;
    if (!stopping) {
      restartTimer = setTimeout(startChild, delayMs);
    }
  });
}

function shutdown() {
  stopping = true;
  clearHealthWatchdog();
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  try {
    child?.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(0), 1200).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

startChild();
