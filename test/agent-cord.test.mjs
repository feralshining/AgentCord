import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MOCK_AGY = join(__dirname, 'mock-agy.mjs');
const REMOTE_NODE = join(__dirname, '..', 'remote', 'remote-node.mjs');

chmodSync(MOCK_CODEX, 0o755);

async function waitForHttp(url, headers = {}, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(800) });
      if (res.ok) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('End-to-end: Hub + local stdio node + remote-node.mjs WS + streaming + steer + approval', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-test-'));
  const token = 'test-secret-token-1234567890';
  const remotePort = 14871 + Math.floor(Math.random() * 500);
  const hubPort = 14870 + Math.floor(Math.random() * 500);

  // 1. Start zero-dep remote-node.mjs wrapping mock-codex
  const remoteProc = spawn(process.execPath, [REMOTE_NODE], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_AGY_BIN: MOCK_AGY,
      AGENT_CORD_CWD: workDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try {
      remoteProc.kill('SIGTERM');
      await new Promise((resolve) => {
        if (remoteProc.exitCode !== null) return resolve();
        remoteProc.once('exit', resolve);
        setTimeout(() => {
          try { remoteProc.kill('SIGKILL'); } catch {}
          resolve();
        }, 1000).unref();
      });
    } catch {
      // ignore
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  // Verify unauthorized request is rejected (401)
  await waitForHttp(`http://127.0.0.1:${remotePort}/health`, { Authorization: `Bearer ${token}` });
  const unauthRes = await fetch(`http://127.0.0.1:${remotePort}/health`);
  assert.equal(unauthRes.status, 401);

  const healthRes = await fetch(`http://127.0.0.1:${remotePort}/health`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'agent-cord-remote-node');

  // 2. Start Hub with local mac (stdio) and remote linux (ws -> remote-node.mjs)
  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'medium',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Local',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        agyBin: MOCK_AGY,
        defaultCwd: workDir,
        enabled: true,
      },
      linux: {
        id: 'linux',
        label: 'Linux Remote',
        short: 'LNX',
        os: 'linux',
        transport: 'ws',
        host: '127.0.0.1',
        port: remotePort,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };

  const hub = createHubServer({ config, store, writePid: false });
  t.after(async () => {
    await hub.stop();
  });
  await hub.start();

  // Wait for both local stdio and remote ws nodes to reach online
  await hub.engine.nodes.get('mac').ensureReady(8000);
  await hub.engine.nodes.get('linux').ensureReady(8000);

  // 3. Connect a Discord UI WebSocket client and capture real-time events
  const uiEvents = [];
  const uiWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws`);
  await new Promise((resolve, reject) => {
    uiWs.once('open', resolve);
    uiWs.once('error', reject);
  });
  uiWs.on('message', (buf) => {
    uiEvents.push(JSON.parse(buf.toString('utf8')));
  });
  t.after(() => uiWs.terminate());

  // 4. Test Claude -> Mac Codex streaming round-trip
  const macRes = await hub.engine.sendToCodex({
    channel: 'design-room',
    node: 'mac',
    authorKind: 'claude',
    authorName: 'Claude Desktop',
    message: 'Hello Mac Codex',
    wait: true,
  });
  assert.equal(macRes.status, 'completed');
  assert.match(macRes.content, /MockCodex reply to "Hello Mac Codex"/);
  assert.equal(macRes.summary.commands.length, 1);
  assert.equal(macRes.summary.commands[0].exitCode, 0);

  // Verify live streaming events reached UI WebSocket (allow loopback WS frame flush)
  for (let i = 0; i < 20 && !uiEvents.some((e) => e.type === 'message:delta'); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(uiEvents.some((e) => e.type === 'message:delta'), 'expected message:delta on UI WS');
  assert.ok(uiEvents.some((e) => e.type === 'message:live'), 'expected message:live on UI WS');

  // 5. Test Antigravity -> Remote Linux Codex via remote-node.mjs WS + mid-turn steer
  const steerTurnPromise = hub.engine.sendToCodex({
    channel: 'linux-ops',
    node: 'linux',
    authorKind: 'antigravity',
    authorName: 'Antigravity',
    message: 'WAIT_FOR_STEER check logs',
    wait: true,
  });
  let linuxCh = null;
  for (let i = 0; i < 40; i++) {
    linuxCh = store.getChannel('linux-ops');
    if (linuxCh && hub.engine._getChannelActiveTurns(linuxCh.id).some((t) => Boolean(t.turnId))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const steerRes = await hub.engine.steerTurn({
    channelId: linuxCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'focus on last 20 lines only',
  });
  assert.equal(steerRes.ok, true);

  const linuxDone = await steerTurnPromise;
  assert.equal(linuxDone.status, 'completed');
  assert.match(linuxDone.content, /focus on last 20 lines only/);

  // 6. Test live approval request & resolution via Hub
  const approvalPromise = hub.engine.sendToCodex({
    channel: 'linux-ops',
    node: 'linux',
    authorKind: 'claude',
    authorName: 'Claude Desktop',
    message: 'TRIGGER_APPROVAL clean cache',
    wait: true,
  });

  // Poll briefly for pending approval
  let approval = null;
  for (let i = 0; i < 30; i++) {
    const list = [...hub.engine.pendingApprovals.values()];
    if (list.length > 0) {
      approval = list[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(approval, 'expected pending command approval');
  assert.equal(approval.command, 'rm -rf ./tmp-cache');

  hub.engine.resolveApproval({ approvalId: approval.id, decision: 'accept', resolvedBy: 'Owner' });
  const approvalDone = await approvalPromise;
  assert.equal(approvalDone.status, 'completed');
  assert.match(approvalDone.content, /Approval decision=accept/);

  // 7. Verify remote-node.mjs cached initialize survives reconnect smoothly
  hub.engine.reconnectNode('linux');
  await hub.engine.nodes.get('linux').ensureReady(8000);
  const afterReconnect = await hub.engine.sendToCodex({
    channel: 'linux-ops',
    node: 'linux',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'Ping after reconnect',
    wait: true,
  });
  assert.equal(afterReconnect.status, 'completed');
  assert.match(afterReconnect.content, /Ping after reconnect/);
});
