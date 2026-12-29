#!/usr/bin/env node
/**
 * AgentCord Remote Node Supervisor (Zero-dependency, Windows & Linux)
 *
 * Keeps `remote-node.mjs` running persistently across crashes, Codex updates,
 * and hung event-loop states with automatic log rotation and bounded backoff.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);
const dir = dirname(selfPath);
const envPath = join(dir, 'node.env.json');
const entryPath = join(dir, 'remote-node.mjs');
const entryBackupPath = `${entryPath}.bak`;
const logPath = join(dir, 'node.log');
const errPath = join(dir, 'node.err.log');
const IS_GIT_CHECKOUT = existsSync(join(dir, '..', '.git'));

const BASE_RESTART_MS = Number(process.env.AGENT_CORD_SUPERVISOR_RESTART_MS || 2000);
const MAX_RESTART_MS = Number(process.env.AGENT_CORD_SUPERVISOR_MAX_RESTART_MS || 15_000);
const HEALTH_INTERVAL_MS = Number(process.env.AGENT_CORD_SUPERVISOR_HEALTH_MS || 45_000);
const HEALTH_GRACE_MS = Number(process.env.AGENT_CORD_SUPERVISOR_GRACE_MS || 60_000);
const UPDATE_CHECK_MS = Number(process.env.AGENT_CORD_UPDATE_CHECK_MS || 10 * 60 * 1000);
const MAX_HEALTH_FAILURES = 3;

function fileSha256(p) {
  try {
    if (!existsSync(p)) return null;
    return createHash('sha256').update(readFileSync(p)).digest('hex');
  } catch {
    return null;
  }
}

function checkNodeSyntax(filePath) {
  try {
    const args = filePath.endsWith('.mjs') ? ['--check', filePath] : ['--input-type=module', '--check'];
    const opts = {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      ...(filePath.endsWith('.mjs') ? {} : { input: readFileSync(filePath) }),
    };
    const res = spawnSync(process.execPath, args, opts);
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function swapScriptSafely(targetPath, sourceText, expectedHash) {
  const buf = Buffer.from(sourceText, 'utf8');
  const actualHash = createHash('sha256').update(buf).digest('hex');
  if (expectedHash && actualHash !== String(expectedHash).toLowerCase()) {
    return { ok: false, reason: 'sha256 mismatch' };
  }
  const tmpPath = `${targetPath}.pull-${process.pid}-${Date.now()}.mjs`;
  writeFileSync(tmpPath, buf, { mode: 0o700 });
  try {
    if (!checkNodeSyntax(tmpPath)) {
      return { ok: false, reason: 'syntax check failed' };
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
    return { ok: true, hash: actualHash };
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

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

function probeLocalHealthDetail(port, token) {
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
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ ok: false, data: null });
          try {
            resolve({ ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch {
            resolve({ ok: true, data: null });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, data: null });
    });
    req.on('error', () => resolve({ ok: false, data: null }));
    req.end();
  });
}

async function probeLocalHealth(port, token) {
  const res = await probeLocalHealthDetail(port, token);
  return res.ok;
}

let child = null;
let stopping = false;
let restartTimer = null;
let healthTimer = null;
let updateTimer = null;
let updateStartupTimer = null;
let updateInFlight = false;
let consecutiveFastExits = 0;
let consecutiveCrashExits = 0;
let consecutiveHealthFails = 0;
let startedAt = 0;
let activeEnvCfg = {};

function appendSupervisorLog(line) {
  try {
    const s = createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });
    s.end(`[${new Date().toISOString()}] [supervisor] ${line}\n`);
  } catch {
    // ignore
  }
}

async function checkHubForPullUpdate() {
  if (stopping || updateInFlight) return;
  const envCfg = loadEnvConfig();
  const autoDisabled =
    process.env.AGENT_CORD_AUTO_UPDATE === '0' ||
    String(envCfg.AGENT_CORD_AUTO_UPDATE || '') === '0';
  if (autoDisabled) return;
  if (IS_GIT_CHECKOUT && process.env.AGENT_CORD_ALLOW_GIT_SELF_UPDATE !== '1') return;

  const hubUrl = String(envCfg.AGENT_CORD_HUB_URL || process.env.AGENT_CORD_HUB_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const token = String(envCfg.AGENT_CORD_TOKEN || process.env.AGENT_CORD_TOKEN || '').trim();
  const port = Number(envCfg.AGENT_CORD_PORT || process.env.AGENT_CORD_PORT || 4871);
  if (!hubUrl || !token || !/^https?:\/\//i.test(hubUrl)) return;

  updateInFlight = true;
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const verRes = await fetch(`${hubUrl}/setup/remote-version`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!verRes.ok) return;
    const ver = await verRes.json();
    const curNodeHash = fileSha256(entryPath);
    const curSupHash = fileSha256(selfPath);

    if (ver.supervisorHash && curSupHash && ver.supervisorHash !== curSupHash) {
      const supRes = await fetch(`${hubUrl}/setup/supervisor.mjs`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (supRes.ok) {
        const text = await supRes.text();
        const swap = swapScriptSafely(selfPath, text, ver.supervisorHash);
        if (swap.ok) appendSupervisorLog(`pulled updated supervisor.mjs (${swap.hash.slice(0, 12)})`);
      }
    }

    if (ver.remoteNodeHash && curNodeHash && ver.remoteNodeHash !== curNodeHash) {
      // Never interrupt an active turn during background pull update
      if (child && child.exitCode === null) {
        const h = await probeLocalHealthDetail(port, token);
        if (h.ok && Number(h.data?.activeTurns || 0) > 0) return;
      }
      const nodeRes = await fetch(`${hubUrl}/setup/remote-node.mjs`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!nodeRes.ok) return;
      const text = await nodeRes.text();
      const swap = swapScriptSafely(entryPath, text, ver.remoteNodeHash);
      if (!swap.ok) {
        appendSupervisorLog(`skipped remote-node.mjs update: ${swap.reason}`);
        return;
      }
      appendSupervisorLog(`pulled updated remote-node.mjs (${swap.hash.slice(0, 12)}); restarting child`);
      if (child && child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Hub temporarily unreachable; retry next cycle
  } finally {
    updateInFlight = false;
  }
}

function startPullUpdateLoop() {
  if (UPDATE_CHECK_MS <= 0) return;
  updateStartupTimer = setTimeout(() => {
    checkHubForPullUpdate().catch(() => {});
  }, Math.min(15_000, UPDATE_CHECK_MS));
  updateStartupTimer.unref?.();
  updateTimer = setInterval(() => {
    checkHubForPullUpdate().catch(() => {});
  }, UPDATE_CHECK_MS);
  updateTimer.unref?.();
}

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
    let delayMs;
    if (code === 0 && !signal) {
      // Clean exit (e.g. intentional self-update restart): respawn quickly with zero backoff penalty
      consecutiveFastExits = 0;
      consecutiveCrashExits = 0;
      delayMs = Math.min(500, BASE_RESTART_MS);
    } else if (uptimeMs >= 30_000) {
      consecutiveFastExits = 0;
      consecutiveCrashExits = 0;
      delayMs = BASE_RESTART_MS;
    } else {
      consecutiveFastExits++;
      if (uptimeMs < 10_000 && code !== 0) {
        consecutiveCrashExits++;
        if (consecutiveCrashExits >= 2 && existsSync(entryBackupPath) && checkNodeSyntax(entryBackupPath)) {
          try {
            copyFileSync(entryBackupPath, entryPath);
            renameSync(entryBackupPath, `${entryPath}.rolled-back`);
            consecutiveCrashExits = 0;
            consecutiveFastExits = 0;
            errStream.write(
              `[${new Date().toISOString()}] [supervisor] rolled back remote-node.mjs from .bak after repeated fast crashes\n`
            );
          } catch {
            // ignore rollback error
          }
        }
      }
      delayMs = Math.min(BASE_RESTART_MS * Math.pow(2, Math.max(0, consecutiveFastExits - 1)), MAX_RESTART_MS);
    }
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
  if (updateStartupTimer) {
    clearTimeout(updateStartupTimer);
    updateStartupTimer = null;
  }
  if (updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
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
startPullUpdateLoop();
