import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const REMOTE_NODE_SRC = join(__dirname, '..', 'remote', 'remote-node.mjs');
const SUPERVISOR_SRC = join(__dirname, '..', 'remote', 'supervisor.mjs');

async function waitForHealth(port, token, predicate = (h) => Boolean(h?.ok), timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(800),
      });
      if (res.ok) {
        const data = await res.json();
        if (predicate(data)) return data;
      }
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for /health on port ${port}`);
}

test('Hub automatically pushes self-update to outdated standalone remote-node and supervisor respawns seamlessly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cord-autoupdate-'));
  const token = 'autoupdate-secret-token-123456';
  const remotePort = 17110 + Math.floor(Math.random() * 200);

  const installedSup = join(dir, 'supervisor.mjs');
  const installedNode = join(dir, 'remote-node.mjs');
  const latestNodeText = readFileSync(REMOTE_NODE_SRC, 'utf8');
  const latestHash = createHash('sha256').update(latestNodeText, 'utf8').digest('hex');
  const staleNodeText = `${latestNodeText}\n// stale-remote-node-v1\n`;
  const staleHash = createHash('sha256').update(staleNodeText, 'utf8').digest('hex');

  copyFileSync(SUPERVISOR_SRC, installedSup);
  writeFileSync(installedNode, staleNodeText, { mode: 0o700 });
  writeFileSync(
    join(dir, 'node.env.json'),
    JSON.stringify({
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_CWD: dir,
    })
  );

  const supProc = spawn(process.execPath, [installedSup], {
    env: {
      ...process.env,
      AGENT_CORD_SUPERVISOR_RESTART_MS: '300',
      AGENT_CORD_SUPERVISOR_HEALTH_MS: '0',
      AGENT_CORD_UPDATE_CHECK_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try {
      supProc.kill('SIGTERM');
      await new Promise((r) => {
        if (supProc.exitCode !== null) return r();
        supProc.once('exit', r);
        setTimeout(() => { try { supProc.kill('SIGKILL'); } catch {} r(); }, 1500).unref();
      });
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Confirm stale remote-node is initially live with staleHash and selfUpdateSupported=true
  const initialHealth = await waitForHealth(remotePort, token, (h) => h?.remoteNodeHash === staleHash);
  assert.equal(initialHealth.selfUpdateSupported, true);
  assert.equal(initialHealth.isGitCheckout, false);

  // 2. Verify safety guards on /self-update BEFORE Hub updates it: bad hash -> 400, bad syntax -> 422
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const badHashRes = await fetch(`http://127.0.0.1:${remotePort}/self-update`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ remoteNodeSource: latestNodeText, remoteNodeHash: '0'.repeat(64) }),
  });
  assert.equal(badHashRes.status, 400);

  const badSyntaxSrc = `${' '.repeat(120)}export const broken = (((;`;
  const badSyntaxRes = await fetch(`http://127.0.0.1:${remotePort}/self-update`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ remoteNodeSource: badSyntaxSrc }),
  });
  assert.equal(badSyntaxRes.status, 422);
  // Original file must remain intact
  assert.equal(readFileSync(installedNode, 'utf8'), staleNodeText);

  // 3. Boot Hub -> Hub connects to remote node, sees hash mismatch, and AUTOMATICALLY self-updates it!
  const store = new CordStore(join(dir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '127.0.0.1',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'low',
      serviceTier: 'default',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      win: {
        id: 'win',
        label: 'AutoUpdate Win',
        short: 'WIN',
        os: 'windows',
        transport: 'ws',
        host: '127.0.0.1',
        port: remotePort,
        defaultCwd: dir,
        enabled: true,
      },
    },
  };
  const hub = createHubServer({ config, store, writePid: false });
  t.after(async () => {
    await hub.stop();
  });
  await hub.start();
  const hubBase = `http://127.0.0.1:${hub.server.address().port}`;

  // Hub /setup/remote-version exposes exact expected hash
  const verRes = await fetch(`${hubBase}/setup/remote-version`, { headers });
  assert.equal(verRes.status, 200);
  const ver = await verRes.json();
  assert.equal(ver.remoteNodeHash, latestHash);

  // Wait for remote-node to auto-update + respawn under supervisor with latestHash!
  const updatedHealth = await waitForHealth(remotePort, token, (h) => h?.remoteNodeHash === latestHash, 15_000);
  assert.equal(updatedHealth.remoteNodeHash, latestHash);
  assert.equal(existsSync(`${installedNode}.bak`), true);
  assert.equal(readFileSync(`${installedNode}.bak`, 'utf8'), staleNodeText);

  // Hub auto-reconnects and can execute a live turn on the auto-updated node
  await hub.engine.nodes.get('win').ensureReady(10_000);
  const ch = hub.engine.createChannel({ name: 'post-update', nodeId: 'win', models: ['gpt-5.3-codex'], effort: 'low' });
  const sendRes = await fetch(`${hubBase}/api/channels/${ch.id}/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message: 'turn after auto update', wait: true }),
  });
  assert.equal(sendRes.status, 200);
  const sendData = await sendRes.json();
  assert.equal(sendData.status, 'completed');
  assert.match(sendData.replyMessage.content, /turn after auto update/);
});

test('supervisor.mjs automatically rolls back to remote-node.mjs.bak after repeated startup crashes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cord-rollback-'));
  const token = 'rollback-secret-token-123456';
  const remotePort = 17320 + Math.floor(Math.random() * 200);

  const installedSup = join(dir, 'supervisor.mjs');
  const installedNode = join(dir, 'remote-node.mjs');
  const backupNode = `${installedNode}.bak`;

  copyFileSync(SUPERVISOR_SRC, installedSup);
  // Good backup copy
  copyFileSync(REMOTE_NODE_SRC, backupNode);
  // Broken current copy that exits immediately with code 1
  writeFileSync(installedNode, 'console.error("simulated startup crash"); process.exit(1);\n', { mode: 0o700 });
  writeFileSync(
    join(dir, 'node.env.json'),
    JSON.stringify({
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_CWD: dir,
    })
  );

  const supProc = spawn(process.execPath, [installedSup], {
    env: {
      ...process.env,
      AGENT_CORD_SUPERVISOR_RESTART_MS: '250',
      AGENT_CORD_SUPERVISOR_HEALTH_MS: '0',
      AGENT_CORD_UPDATE_CHECK_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try {
      supProc.kill('SIGTERM');
      await new Promise((r) => {
        if (supProc.exitCode !== null) return r();
        supProc.once('exit', r);
        setTimeout(() => { try { supProc.kill('SIGKILL'); } catch {} r(); }, 1500).unref();
      });
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // Supervisor should detect 2 fast crashes, restore .bak -> remote-node.mjs, and bring /health online!
  const health = await waitForHealth(remotePort, token, (h) => Boolean(h?.ok), 12_000);
  assert.equal(health.ok, true);
  assert.equal(existsSync(`${installedNode}.rolled-back`), true);
});
