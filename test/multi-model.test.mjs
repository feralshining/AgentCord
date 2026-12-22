import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');

test('Schema migration & stale streaming recovery on existing DB', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-mig-'));
  const dbPath = join(workDir, 'cord.db');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // Create a legacy v0.1 schema without models_json/model_threads_json/model/batch_id
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE channels (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, node_id TEXT NOT NULL,
      cwd TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, sandbox TEXT NOT NULL,
      approval_policy TEXT NOT NULL, thread_id TEXT, topic TEXT DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT NOT NULL,
      author_name TEXT NOT NULL, author_kind TEXT NOT NULL, node_id TEXT, turn_id TEXT,
      content TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
      activities_json TEXT NOT NULL DEFAULT '[]', token_usage_json TEXT, duration_ms INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO channels VALUES ('c1','general','general','mac','/tmp','gpt-5.3-codex','low','workspace-write','on-request','thr-old','',0,1000,1000);
    INSERT INTO messages VALUES ('m1','c1',1,'codex-mac','Codex','codex','mac','t1','partial output','streaming','[]',NULL,NULL,1000,1000);
  `);
  legacy.close();

  const store = new CordStore(dbPath);
  t.after(() => store.close());

  const recovered = store.recoverStaleStreamingMessages();
  assert.equal(recovered, 1);

  const ch = store.getChannel('c1');
  assert.deepEqual(ch.models, ['gpt-5.3-codex']);
  assert.equal(ch.modelThreads['gpt-5.3-codex'], 'thr-old');
  assert.equal(ch.serviceTier, 'default');

  const msg = store.getMessage('m1');
  assert.equal(msg.status, 'interrupted');
  assert.match(msg.content, /허브 재시작으로 중단됨/);
});

test('Multi-model parallel fan-out, per-model effort clamp, targeted steer, search & export', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-multi-'));
  const hubPort = 16870 + Math.floor(Math.random() * 500);
  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: 'multi-test-token',
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'persistent',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Multi',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };

  const hub = createHubServer({ config, store, writePid: false });
  t.after(async () => {
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  await hub.start();
  await hub.engine.nodes.get('mac').ensureReady(5000);
  // Wait briefly for model/list catalog to populate so effort clamping sees exact capabilities
  for (let i = 0; i < 20 && (hub.engine.nodes.get('mac').models?.length || 0) === 0; i++) {
    await new Promise((r) => setTimeout(r, 30));
  }

  // 1. Send to 3 models in parallel with effort="persistent"
  //    gpt-5.3-codex -> persistent, gpt-5.2-codex -> clamped to ultra, o3 -> clamped to max!
  const res = await hub.engine.sendToCodex({
    channel: 'arena',
    node: 'mac',
    models: ['gpt-5.3-codex', 'gpt-5.2-codex', 'o3'],
    effort: 'persistent',
    authorKind: 'claude',
    authorName: 'Claude Desktop',
    message: 'Compare architectures',
    wait: true,
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.replies.length, 3);
  assert.ok(res.batchId, 'expected shared batchId for multi-model fan-out');

  const byModel = new Map(res.replies.map((r) => [r.model, r]));
  assert.match(byModel.get('gpt-5.3-codex').content, /\[gpt-5\.3-codex\|effort=persistent\]/);
  assert.match(byModel.get('gpt-5.2-codex').content, /\[gpt-5\.2-codex\|effort=ultra\]/);
  assert.match(byModel.get('o3').content, /\[o3\|effort=max\]/);

  // Verify 3 distinct persistent thread IDs saved on the channel
  const arena = store.getChannel('arena');
  const threadIds = new Set(Object.values(arena.modelThreads));
  assert.equal(threadIds.size, 3, 'each model must own an independent Codex thread');

  // 2. Targeted steer: run 2 models concurrently, steer ONLY gpt-5.2-codex
  const dualPromise = hub.engine.sendToCodex({
    channel: 'arena',
    node: 'mac',
    models: ['gpt-5.3-codex', 'gpt-5.2-codex'],
    effort: 'low',
    authorKind: 'antigravity',
    authorName: 'Antigravity',
    message: 'WAIT_FOR_STEER parallel task',
    wait: true,
  });
  for (let i = 0; i < 40; i++) {
    const turns = hub.engine._getChannelActiveTurns(arena.id);
    if (turns.length >= 2 && turns.every((t) => Boolean(t.turnId))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const steerRes = await hub.engine.steerTurn({
    channelId: arena.id,
    model: 'gpt-5.2-codex',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'keep it under 3 bullets',
  });
  assert.deepEqual(steerRes.models, ['gpt-5.2-codex']);

  const dualDone = await dualPromise;
  const dualMap = new Map(dualDone.replies.map((r) => [r.model, r]));
  assert.match(dualMap.get('gpt-5.2-codex').content, /keep it under 3 bullets/);
  assert.doesNotMatch(dualMap.get('gpt-5.3-codex').content, /keep it under 3 bullets/);

  // 3. Test search API and Markdown export endpoint
  const searchRes = await fetch(`http://127.0.0.1:${hubPort}/api/channels/arena/messages?q=o3`);
  const searchJson = await searchRes.json();
  assert.ok(searchJson.messages.some((m) => m.model === 'o3'));

  const exportRes = await fetch(`http://127.0.0.1:${hubPort}/api/channels/arena/export`);
  assert.equal(exportRes.status, 200);
  const md = await exportRes.text();
  assert.match(md, /# #arena \(MAC\)/);
  assert.match(md, /gpt-5\.3-codex/);
  assert.match(md, /gpt-5\.2-codex/);

  // 4. Test Codex Fast mode (serviceTier: 'fast' -> 'priority' RPC, then toggle off -> 'default' on same thread)
  const fastCreate = await fetch(`http://127.0.0.1:${hubPort}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'fast-lane', nodeId: 'mac', models: ['gpt-5.3-codex'], serviceTier: 'fast' }),
  });
  assert.equal(fastCreate.status, 201);
  const { channel: fastCh } = await fastCreate.json();
  assert.equal(fastCh.serviceTier, 'fast');

  const fastTurn = await hub.engine.sendToCodex({
    channel: fastCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'ECHO_TIER first fast turn',
    wait: true,
  });
  assert.equal(fastTurn.status, 'completed');
  assert.match(fastTurn.content, /\[tier=priority\|threadTier=priority\]/);
  assert.equal(fastTurn.replyMessage.serviceTier, 'fast');
  const savedThreadId = store.getChannel(fastCh.id).threadId;
  assert.ok(savedThreadId);

  // Toggle Fast OFF via /api/send(fast: false) without resetting the thread
  const stdRes = await fetch(`http://127.0.0.1:${hubPort}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: fastCh.slug,
      fast: false,
      authorKind: 'antigravity',
      authorName: 'Antigravity',
      message: 'ECHO_TIER back to standard speed',
      wait: true,
    }),
  });
  assert.equal(stdRes.status, 200);
  const stdTurn = await stdRes.json();
  assert.equal(stdTurn.status, 'completed');
  assert.equal(stdTurn.channel.serviceTier, 'default');
  assert.equal(stdTurn.channel.threadId, savedThreadId, 'toggling Fast must preserve existing thread');
  assert.match(stdTurn.content, /\[tier=default\|threadTier=priority\]/);
  assert.equal(stdTurn.replyMessage.serviceTier, 'default');

  // 5. Export Korean-named channel must use RFC 6266 ASCII fallback + UTF-8 filename* (no ERR_INVALID_CHAR)
  const koCreate = await fetch(`http://127.0.0.1:${hubPort}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '클라 변조', nodeId: 'mac', models: ['gpt-5.3-codex'] }),
  });
  assert.equal(koCreate.status, 201);
  const { channel: koCh } = await koCreate.json();
  const koExport = await fetch(`http://127.0.0.1:${hubPort}/api/channels/${encodeURIComponent(koCh.id)}/export`);
  assert.equal(koExport.status, 200);
  const disp = koExport.headers.get('content-disposition') || '';
  assert.match(disp, /filename="[a-zA-Z0-9._-]+\.md"/);
  assert.ok(disp.includes(`filename*=UTF-8''${encodeURIComponent(`${koCh.slug}.md`)}`));
  const koMd = await koExport.text();
  assert.match(koMd, /# #클라 변조 \(MAC\)/);

  // 6. Multi-agentMessage item separation (\n\n) & chronological Steer message split
  const multiItemTurn = await hub.engine.sendToCodex({
    channel: koCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'MULTI_ITEM check spacing',
    wait: true,
  });
  assert.equal(multiItemTurn.status, 'completed');
  assert.match(multiItemTurn.content, /첫 번째 중간 보고입니다\.\n\n\[gpt-5\.3-codex/);

  const steerSplitPromise = hub.engine.sendToCodex({
    channel: koCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'WAIT_FOR_STEER_WITH_PRETEXT run task',
    wait: true,
  });
  for (let i = 0; i < 40; i++) {
    const active = hub.engine._getChannelActiveTurns(koCh.id)[0];
    if (active?.turnId && active.content.includes('개입 이전 작업 설명입니다.')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const splitSteerRes = await hub.engine.steerTurn({
    channelId: koCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: '관리자 후보만 집중 확인하세요',
  });
  const splitDone = await steerSplitPromise;
  assert.equal(splitDone.status, 'completed');

  const chMsgs = store.listMessages(koCh.id, { limit: 30 });
  const steerIdx = chMsgs.findIndex((m) => m.id === splitSteerRes.message.id);
  assert.ok(steerIdx > 0, 'steer message must exist after pre-steer AI bubble');
  const preBubble = chMsgs[steerIdx - 1];
  const postBubble = chMsgs[steerIdx + 1];
  assert.equal(preBubble.authorKind, 'codex');
  assert.equal(preBubble.status, 'completed');
  assert.match(preBubble.content, /개입 이전 작업 설명입니다\./);
  assert.doesNotMatch(preBubble.content, /관리자 후보만 집중 확인하세요/);
  assert.ok(postBubble, 'post-steer reply must appear as a new message BELOW the STEER message');
  assert.equal(postBubble.authorKind, 'codex');
  assert.equal(postBubble.replyToId, splitSteerRes.message.id);
  assert.match(postBubble.content, /관리자 후보만 집중 확인하세요/);
  assert.doesNotMatch(postBubble.content, /개입 이전 작업 설명입니다\./);
});
