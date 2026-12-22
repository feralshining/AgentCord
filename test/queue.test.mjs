import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');

async function waitUntil(fn, timeoutMs = 6000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test('Channel follow-up queue: FIFO auto-drain, reorder, steer-promote, pause on policy block, and safe restart', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-queue-'));
  const dbPath = join(workDir, 'cord.db');
  const hubPort = 17400 + Math.floor(Math.random() * 500);
  const store = new CordStore(dbPath);
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: 'queue-test-token',
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'low',
      serviceTier: 'default',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Queue',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };

  let hub = createHubServer({ config, store, writePid: false });
  t.after(async () => {
    try {
      await hub.stop();
    } catch {
      // ignore if already stopped
    }
    rmSync(workDir, { recursive: true, force: true });
  });
  await hub.start();
  await hub.engine.nodes.get('mac').ensureReady(5000);

  const base = `http://127.0.0.1:${hubPort}`;

  // 1. Create channel and start a slow turn (WAIT_FOR_STEER waits ~350ms)
  const createRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'queue-room', nodeId: 'mac', models: ['gpt-5.3-codex'] }),
  });
  assert.equal(createRes.status, 201);
  const { channel: ch } = await createRes.json();

  const firstRes = await fetch(`${base}/api/channels/${ch.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'WAIT_FOR_STEER turn-0', wait: false }),
  });
  assert.equal(firstRes.status, 200);

  // Wait until turn-0 is active
  await waitUntil(() => hub.engine._getChannelActiveTurns(ch.id).length === 1);

  // 2. Enqueue 3 messages while turn-0 is running (using both /queue and /api/send queueIfBusy)
  const q1 = await (
    await fetch(`${base}/api/channels/${ch.id}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'queued-first' }),
    })
  ).json();
  assert.equal(q1.queued, true);
  assert.equal(q1.position, 1);

  const q2 = await (
    await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: ch.slug, message: 'queued-second', queueIfBusy: true }),
    })
  ).json();
  assert.equal(q2.status, 'queued');
  assert.equal(q2.position, 2);

  const q3 = await (
    await fetch(`${base}/api/channels/${ch.id}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'queued-third-promote' }),
    })
  ).json();
  assert.equal(q3.queued, true);
  assert.equal(q3.position, 3);

  // 3. Reorder: move q2 UP ahead of q1, and promote q3 to immediate Steer on turn-0!
  const moveRes = await (
    await fetch(`${base}/api/channels/${ch.id}/queue/${q2.item.id}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'up' }),
    })
  ).json();
  assert.deepEqual(
    moveRes.queue.map((x) => x.message),
    ['queued-second', 'queued-first', 'queued-third-promote']
  );

  await waitUntil(() => Boolean(hub.engine._getChannelActiveTurns(ch.id)[0]?.turnId));
  const steerRes = await (
    await fetch(`${base}/api/channels/${ch.id}/queue/${q3.item.id}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  ).json();
  assert.equal(steerRes.ok, true);
  assert.equal(steerRes.channel.queueCount, 2);

  // 4. Wait for turn-0 (post-steer bubble) + both queued turns ('queued-second', then 'queued-first') to drain automatically!
  await waitUntil(() => {
    const msgs = store.listMessages(ch.id, { limit: 40 });
    const completedTextReplies = msgs.filter((m) => m.authorKind === 'codex' && m.status === 'completed' && m.content.trim());
    return completedTextReplies.length >= 3 && store.listQueue(ch.id).length === 0;
  }, 8000);

  const allMsgs = store.listMessages(ch.id, { limit: 40 });
  const codexReplies = allMsgs.filter((m) => m.authorKind === 'codex' && m.status === 'completed' && m.content.trim());
  assert.equal(codexReplies.length, 3);
  assert.match(codexReplies[0].content, /queued-third-promote/);
  assert.match(codexReplies[1].content, /queued-second/);
  assert.match(codexReplies[2].content, /queued-first/);

  // 5. Auto-pause on user interrupt: start a slow turn, queue a follow-up, then interrupt -> queue MUST pause!
  const pauseChRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'queue-pause-room', nodeId: 'mac', models: ['gpt-5.3-codex'] }),
  });
  const { channel: pauseCh } = await pauseChRes.json();

  await hub.engine.sendToCodex({
    channel: pauseCh.id,
    message: 'WAIT_FOR_STEER will-be-interrupted',
    wait: false,
  });
  await waitUntil(() => hub.engine._getChannelActiveTurns(pauseCh.id).length === 1);

  const pausedItem = await hub.engine.enqueueMessage({
    channel: pauseCh.id,
    message: 'must-not-auto-run-after-stop',
  });
  assert.equal(pausedItem.queued, true);

  await hub.engine.interruptTurn({ channelId: pauseCh.id, authorKind: 'owner', authorName: 'Owner' });
  await new Promise((r) => setTimeout(r, 450));
  const pausedState = hub.engine.listChannelQueue(pauseCh.id);
  assert.equal(pausedState.paused, true, 'interrupt must auto-pause the channel queue');
  assert.equal(pausedState.queue.length, 1, 'queued item must NOT auto-run after interrupt');

  // Clear and seed a restart item to verify Hub reboot safety
  hub.engine.clearChannelQueue(pauseCh.id);
  store.enqueueMessage({
    channelId: pauseCh.id,
    authorId: 'owner',
    authorName: 'Owner',
    authorKind: 'owner',
    message: 'after-restart-queued',
  });
  await hub.stop();

  // 6. Restart Hub on the same SQLite DB -> pre-existing queued items MUST boot paused (never fire unexpectedly!)
  const store2 = new CordStore(dbPath);
  const hub2 = createHubServer({ config, store: store2, writePid: false });
  hub = hub2;
  await hub2.start();
  await hub2.engine.nodes.get('mac').ensureReady(5000);

  const qAfterBoot = hub2.engine.listChannelQueue(pauseCh.id);
  assert.equal(qAfterBoot.queue.length, 1);
  assert.equal(qAfterBoot.paused, true, 'pre-existing queue items must boot safely paused');

  // Unpause -> should automatically drain and complete!
  const resumeRes = await (
    await fetch(`${base}/api/channels/${pauseCh.id}/queue/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: false }),
    })
  ).json();
  assert.equal(resumeRes.paused, false);

  await waitUntil(() => {
    const msgs = store2.listMessages(pauseCh.id, { limit: 30 });
    return msgs.some((m) => m.authorKind === 'codex' && m.status === 'completed' && m.content.includes('after-restart-queued'));
  }, 6000);
  assert.equal(store2.listQueue(pauseCh.id).length, 0);
});
