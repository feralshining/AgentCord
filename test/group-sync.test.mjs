import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildGroupContextDelta } from '../src/commands.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MOCK_AGY = join(__dirname, 'mock-agy.mjs');

chmodSync(MOCK_CODEX, 0o755);
chmodSync(MOCK_AGY, 0o755);

function extractDeltaBlock(content) {
  const start = content.indexOf('[그룹채팅 최근 타 참여자 발언');
  if (start === -1) return '';
  const end = content.lastIndexOf('[그룹채팅 발언 끝]');
  return end === -1 || end < start ? content.slice(start) : content.slice(start, end + '[그룹채팅 발언 끝]'.length);
}

test('buildGroupContextDelta unit behavior: filtering, seq bounds, single-model guard, and maxChars truncation', () => {
  const sampleMsgs = [
    { seq: 1, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'Old prompt before afterSeq' },
    { seq: 2, authorKind: 'codex', authorName: 'Codex · MAC', model: 'gpt-5.3-codex', status: 'completed', content: 'SELF_OLD_REPLY' },
    { seq: 3, authorKind: 'system', authorName: 'System', status: 'completed', content: 'SYSTEM_NOISE_999' },
    { seq: 4, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'USER_BETWEEN_PROMPT' },
    { seq: 5, authorKind: 'codex', authorName: 'Codex · MAC', model: 'gpt-5.3-codex', status: 'completed', content: 'OWN_MODEL_REPLY_MUST_EXCLUDE' },
    { seq: 6, authorKind: 'agy', authorName: 'Antigravity · MAC', model: 'agy:gemini-2.5-pro', status: 'completed', content: 'PEER_AGY_REPLY_INCLUDED' },
    { seq: 7, authorKind: 'agy', authorName: 'Antigravity · MAC', model: 'agy:gemini-2.5-pro', status: 'streaming', content: 'STREAMING_MUST_EXCLUDE' },
    { seq: 8, authorKind: 'agy', authorName: 'Antigravity · MAC', model: 'agy:gemini-2.5-pro', status: 'failed', content: 'FAILED_MUST_EXCLUDE' },
    { seq: 9, authorKind: 'agy', authorName: 'Antigravity · MAC', model: 'agy:gemini-2.5-pro', status: 'interrupted', content: 'INTERRUPTED_PEER_PARTIAL' },
    { seq: 10, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'CURRENT_PROMPT_AT_BEFORE_SEQ' },
  ];

  // 1. Excludes own model replies, system messages, streaming/failed, and respects afterSeq/beforeSeq
  const delta = buildGroupContextDelta(sampleMsgs, {
    channelSlug: 'arena',
    targetModel: 'gpt-5.3-codex',
    participants: ['gpt-5.3-codex', 'agy:gemini-2.5-pro'],
    afterSeq: 2,
    beforeSeq: 10,
    hasMultipleModels: true,
  });
  assert.match(delta, /\[그룹채팅 최근 타 참여자 발언 — #arena/);
  assert.match(delta, /당신: gpt-5\.3-codex · 참여 모델: gpt-5\.3-codex, agy:gemini-2.5-pro/);
  assert.ok(!delta.includes('Old prompt before afterSeq'), 'must respect afterSeq');
  assert.ok(!delta.includes('SELF_OLD_REPLY'), 'must respect afterSeq');
  assert.ok(!delta.includes('SYSTEM_NOISE_999'), 'must exclude system messages');
  assert.ok(!delta.includes('OWN_MODEL_REPLY_MUST_EXCLUDE'), 'must exclude own model replies');
  assert.ok(!delta.includes('STREAMING_MUST_EXCLUDE'), 'must exclude streaming messages');
  assert.ok(!delta.includes('FAILED_MUST_EXCLUDE'), 'must exclude failed messages');
  assert.ok(!delta.includes('CURRENT_PROMPT_AT_BEFORE_SEQ'), 'must respect beforeSeq');
  assert.ok(delta.includes('USER_BETWEEN_PROMPT'), 'must include intervening owner message');
  assert.ok(delta.includes('PEER_AGY_REPLY_INCLUDED'), 'must include peer model reply');
  assert.ok(delta.includes('INTERRUPTED_PEER_PARTIAL'), 'must include interrupted peer reply');
  assert.match(delta, /\[중단됨\]/);

  // 2. Returns '' in single-model channels with only owner notes (no peer model speech)
  const singleModelMemoOnly = buildGroupContextDelta(
    [
      { seq: 1, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'Personal memo 1' },
      { seq: 2, authorKind: 'codex', authorName: 'Codex · MAC', model: 'gpt-5.3-codex', status: 'completed', content: 'My own answer' },
      { seq: 3, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'Personal memo 2' },
    ],
    {
      channelSlug: 'solo',
      targetModel: 'gpt-5.3-codex',
      participants: ['gpt-5.3-codex'],
      afterSeq: 0,
      beforeSeq: 10,
      hasMultipleModels: false,
    }
  );
  assert.equal(singleModelMemoOnly, '');

  // Single-model channel where an ephemeral peer model spoke DOES produce delta
  const singleModelWithEphemeralPeer = buildGroupContextDelta(
    [
      { seq: 1, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: '@agy check this' },
      { seq: 2, authorKind: 'agy', authorName: 'Antigravity · MAC', model: 'agy:gemini-2.5-pro', status: 'completed', content: 'Ephemeral peer insight' },
    ],
    {
      channelSlug: 'solo',
      targetModel: 'gpt-5.3-codex',
      participants: ['gpt-5.3-codex'],
      afterSeq: 0,
      beforeSeq: 5,
      hasMultipleModels: false,
    }
  );
  assert.ok(singleModelWithEphemeralPeer.includes('Ephemeral peer insight'));

  // 3. Truncates safely within maxChars for both a single oversized message and multiple messages
  const hugeSingle = buildGroupContextDelta(
    [
      {
        seq: 5,
        authorKind: 'agy',
        authorName: 'Antigravity · MAC',
        model: 'agy:gemini-2.5-pro',
        status: 'completed',
        content: 'A'.repeat(4000),
      },
    ],
    {
      channelSlug: 'big',
      targetModel: 'gpt-5.3-codex',
      participants: ['gpt-5.3-codex', 'agy:gemini-2.5-pro'],
      afterSeq: 0,
      beforeSeq: 10,
      hasMultipleModels: true,
      maxChars: 450,
    }
  );
  assert.ok(hugeSingle.length <= 450, `expected <= 450 chars, got ${hugeSingle.length}`);
  assert.ok(hugeSingle.includes('... (생략됨)'));

  const multiTruncated = buildGroupContextDelta(
    Array.from({ length: 8 }, (_, idx) => ({
      seq: idx + 1,
      authorKind: 'agy',
      authorName: 'Antigravity · MAC',
      model: 'agy:gemini-2.5-pro',
      status: 'completed',
      content: `MSG_${idx + 1}_` + 'B'.repeat(180),
    })),
    {
      channelSlug: 'many',
      targetModel: 'gpt-5.3-codex',
      participants: ['gpt-5.3-codex', 'agy:gemini-2.5-pro'],
      afterSeq: 0,
      beforeSeq: 20,
      hasMultipleModels: true,
      maxChars: 650,
    }
  );
  assert.ok(multiTruncated.length <= 650, `expected <= 650 chars, got ${multiTruncated.length}`);
  assert.ok(multiTruncated.includes('MSG_8_'), 'must keep most recent message');
  assert.ok(!multiTruncated.includes('MSG_1_'), 'must drop oldest messages beyond maxChars');
});

test('CordStore migrates legacy channels with groupSync=true and empty modelSeenSeq', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-gs-mig-'));
  const dbPath = join(workDir, 'cord.db');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE channels (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, node_id TEXT NOT NULL,
      cwd TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, sandbox TEXT NOT NULL,
      approval_policy TEXT NOT NULL, thread_id TEXT, topic TEXT DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO channels VALUES ('c-legacy','legacy','legacy','mac','/tmp','gpt-5.3-codex','low','workspace-write','on-request',NULL,'',0,1000,1000);
  `);
  legacy.close();

  const store = new CordStore(dbPath);
  t.after(() => store.close());

  const ch = store.getChannel('c-legacy');
  assert.equal(ch.groupSync, true);
  assert.deepEqual(ch.modelSeenSeq, {});

  store.setChannelModelSeenSeq(ch.id, 'gpt-5.3-codex', 5);
  store.setChannelModelSeenSeq(ch.id, 'gpt-5.3-codex', 3); // monotonic max
  store.setChannelModelSeenSeq(ch.id, 'agy:gemini-2.5-pro', 7);
  const updated = store.getChannel(ch.id);
  assert.deepEqual(updated.modelSeenSeq, { 'gpt-5.3-codex': 5, 'agy:gemini-2.5-pro': 7 });
});

test('Hub E2E groupSync: parallel cross-model delta, partial catch-up, toggle OFF/ON, reset, new-thread carryover, /relay, and handoff inheritance', { timeout: 30000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-gs-e2e-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '100.64.0.10',
    authToken: 'group-sync-test-token',
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'low',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac GroupSync',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        agyBin: MOCK_AGY,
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
  await hub.engine.agyNodes.get('mac').ensureReady();

  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const req = async (path, body = undefined, method = body !== undefined ? 'POST' : 'GET') => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    assert.ok(res.ok, `${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  };

  const CODEX = 'gpt-5.3-codex';
  const AGY = 'agy:gemini-2.5-pro';

  // Create a 2-model channel (groupSync defaults to true)
  const { channel: ch } = await req('/api/channels', {
    name: 'group-chat',
    nodeId: 'mac',
    models: [CODEX, AGY],
    effort: 'low',
  });
  assert.equal(ch.groupSync, true);

  // --- (a) Turn 1 parallel -> Turn 2 parallel ---
  const t1 = await req(`/api/channels/${ch.id}/send`, {
    message: 'TURN1_PARALLEL_ALPHA',
    wait: true,
  });
  assert.equal(t1.status, 'completed');
  assert.equal(t1.replies.length, 2);
  const t1ByModel = new Map(t1.replies.map((r) => [r.model, r]));
  assert.equal(extractDeltaBlock(t1ByModel.get(CODEX).content), '', 'Turn 1 Codex must have no delta');
  assert.equal(extractDeltaBlock(t1ByModel.get(AGY).content), '', 'Turn 1 AGY must have no delta');

  const t2 = await req(`/api/channels/${ch.id}/send`, {
    message: 'TURN2_PARALLEL_BETA',
    wait: true,
  });
  assert.equal(t2.status, 'completed');
  assert.equal(t2.replies.length, 2);
  const t2ByModel = new Map(t2.replies.map((r) => [r.model, r]));

  const codexT2Delta = extractDeltaBlock(t2ByModel.get(CODEX).content);
  assert.ok(codexT2Delta.length > 0, 'Codex Turn 2 must receive group delta');
  assert.ok(codexT2Delta.includes('[AGY:gemini-2.5-pro-low|turn=1]'), 'Codex Turn 2 must receive AGY Turn 1 reply');
  assert.ok(codexT2Delta.includes('TURN1_PARALLEL_ALPHA'), 'Codex Turn 2 delta must include AGY Turn 1 content');
  assert.ok(
    !codexT2Delta.includes('MockCodex reply to "TURN1_PARALLEL_ALPHA"'),
    'Codex Turn 2 must NOT receive its own Turn 1 reply'
  );
  assert.ok(
    !t2ByModel.get(CODEX).content.includes('Channel history from #group-chat'),
    'Existing Codex thread must NOT receive historyCarryover'
  );

  const agyT2Delta = extractDeltaBlock(t2ByModel.get(AGY).content);
  assert.ok(agyT2Delta.length > 0, 'AGY Turn 2 must receive group delta');
  assert.ok(
    agyT2Delta.includes('MockCodex reply to "TURN1_PARALLEL_ALPHA"'),
    'AGY Turn 2 must receive Codex Turn 1 reply'
  );
  assert.ok(
    !agyT2Delta.includes('[AGY:gemini-2.5-pro-low|turn=1]'),
    'AGY Turn 2 must NOT receive its own Turn 1 reply'
  );
  assert.ok(
    !t2ByModel.get(AGY).content.includes('Channel history from #group-chat'),
    'Existing AGY thread must NOT receive historyCarryover'
  );

  // --- (b) Partial/catch-up turn (@mention style) ---
  const t3 = await req(`/api/channels/${ch.id}/send`, {
    models: [CODEX],
    ephemeralModels: true,
    message: 'CODEX_ONLY_MARKER_991',
    wait: true,
  });
  assert.equal(t3.status, 'completed');
  assert.equal(t3.model, CODEX);

  const t4 = await req(`/api/channels/${ch.id}/send`, {
    models: [AGY],
    ephemeralModels: true,
    message: 'AGY_CATCHUP_TURN4',
    wait: true,
  });
  assert.equal(t4.status, 'completed');
  assert.equal(t4.model, AGY);
  const agyT4Delta = extractDeltaBlock(t4.content);
  assert.ok(agyT4Delta.length > 0, 'AGY Turn 4 must receive catch-up delta');
  const t3PromptSeq = t3.promptMessage.seq;
  const t3CodexSeq = t3.replyMessage.seq;
  const t2AgySeq = t2ByModel.get(AGY).replyMessage.seq;
  assert.ok(
    agyT4Delta.includes(`--- #${t3PromptSeq} Owner ---\nCODEX_ONLY_MARKER_991`),
    'AGY Turn 4 must receive Turn 3 user prompt'
  );
  assert.ok(
    agyT4Delta.includes(`--- #${t3CodexSeq} Codex · MAC [gpt-5.3-codex] ---`),
    'AGY Turn 4 must receive Codex Turn 3 reply'
  );
  // AGY's own Turn 2 message (#t2AgySeq) must NOT be injected before Turn 3's prompt
  const beforeT3Prompt = agyT4Delta.slice(0, agyT4Delta.indexOf(`--- #${t3PromptSeq} Owner ---`));
  assert.ok(
    !beforeT3Prompt.includes(`--- #${t2AgySeq} Antigravity`),
    'AGY Turn 4 must NOT duplicate its own Turn 2 reply'
  );

  // --- (c) Toggle groupSync: false via PATCH /api/channels/:id ---
  const patchedOff = await req(`/api/channels/${ch.id}`, { groupSync: false }, 'PATCH');
  assert.equal(patchedOff.channel.groupSync, false);

  const t5 = await req(`/api/channels/${ch.id}/send`, {
    models: [CODEX],
    ephemeralModels: true,
    message: 'BLIND_ISOLATED_MARKER_772',
    wait: true,
  });
  assert.equal(t5.status, 'completed');
  assert.equal(extractDeltaBlock(t5.content), '', 'Codex Turn 5 must have no delta while groupSync=false');

  const t6 = await req(`/api/channels/${ch.id}/send`, {
    models: [AGY],
    ephemeralModels: true,
    message: 'AGY_BLIND_TURN6',
    wait: true,
  });
  assert.equal(t6.status, 'completed');
  assert.equal(extractDeltaBlock(t6.content), '', 'AGY Turn 6 must have no delta while groupSync=false');
  assert.ok(
    !t6.content.includes('BLIND_ISOLATED_MARKER_772'),
    'AGY Turn 6 must NOT receive BLIND_ISOLATED_MARKER_772 while groupSync=false'
  );

  // New model joining while groupSync=false must ALSO stay blind (no carryover leak)
  const blindNewModel = await req(`/api/channels/${ch.id}/send`, {
    models: ['gpt-5.2-codex'],
    ephemeralModels: true,
    message: 'NEW_MODEL_BLIND_CHECK',
    wait: true,
  });
  assert.equal(blindNewModel.status, 'completed');
  assert.ok(!blindNewModel.content.includes('BLIND_ISOLATED_MARKER_772'));
  assert.ok(!blindNewModel.content.includes('Channel history from #group-chat'));

  // --- (d) resetChannelThread clears modelSeenSeq; PATCH groupSync: true re-enables sync cleanly ---
  const resetRes = await req(`/api/channels/${ch.id}/reset-thread`, {});
  assert.deepEqual(resetRes.channel.modelSeenSeq, {});
  assert.deepEqual(resetRes.channel.modelThreads, {});

  const patchedOn = await req(`/api/channels/${ch.id}`, { groupSync: true }, 'PATCH');
  assert.equal(patchedOn.channel.groupSync, true);

  const postReset1 = await req(`/api/channels/${ch.id}/send`, {
    message: 'POST_RESET_FRESH_1',
    wait: true,
  });
  assert.equal(postReset1.status, 'completed');
  assert.equal(postReset1.replies.length, 2);
  for (const r of postReset1.replies) {
    assert.equal(extractDeltaBlock(r.content), '', 'First turn after reset must have no delta');
    assert.ok(!r.content.includes('Channel history from'), 'First turn after full reset must not carry over old history');
    assert.ok(!r.content.includes('BLIND_ISOLATED_MARKER_772'));
    assert.ok(!r.content.includes('CODEX_ONLY_MARKER_991'));
  }

  const postReset2 = await req(`/api/channels/${ch.id}/send`, {
    message: 'POST_RESET_SYNC_2',
    wait: true,
  });
  assert.equal(postReset2.status, 'completed');
  const pr2ByModel = new Map(postReset2.replies.map((r) => [r.model, r]));
  assert.ok(
    extractDeltaBlock(pr2ByModel.get(CODEX).content).includes('POST_RESET_FRESH_1'),
    'Re-enabled groupSync must share AGY post-reset reply to Codex'
  );
  assert.ok(
    extractDeltaBlock(pr2ByModel.get(AGY).content).includes('POST_RESET_FRESH_1'),
    'Re-enabled groupSync must share Codex post-reset reply to AGY'
  );

  // Brand-new models (both Codex & AGY) joining mid-channel with groupSync=true get historyCarryover ONLY (no groupDelta duplication)
  const midJoin = await req(`/api/channels/${ch.id}/send`, {
    models: ['gpt-5.2-codex'],
    ephemeralModels: true,
    message: 'MID_JOIN_NO_DUP',
    wait: true,
  });
  assert.equal(midJoin.status, 'completed');
  assert.ok(midJoin.content.includes('Channel history from #group-chat'), 'New mid-channel Codex thread receives historyCarryover');
  assert.ok(
    midJoin.content.includes('[End of channel history]\n\nMID_JOIN_NO_DUP'),
    'New mid-channel Codex thread must NOT insert groupDelta between historyCarryover and prompt'
  );
  assert.ok(
    !midJoin.content.includes('당신: gpt-5.2-codex'),
    'New mid-channel Codex thread must NOT receive a groupDelta header for itself'
  );

  const midJoinAgy = await req(`/api/channels/${ch.id}/send`, {
    models: ['agy:claude-opus-4-6'],
    ephemeralModels: true,
    message: 'MID_JOIN_AGY_NO_DUP',
    wait: true,
  });
  assert.equal(midJoinAgy.status, 'completed');
  assert.ok(midJoinAgy.content.includes('Channel history from #group-chat'), 'New mid-channel AGY thread receives historyCarryover');
  assert.ok(
    midJoinAgy.content.includes('[End of channel history]\n\nMID_JOIN_AGY_NO_DUP'),
    'New mid-channel AGY thread must NOT insert groupDelta between historyCarryover and prompt'
  );
  assert.ok(
    !midJoinAgy.content.includes('당신: agy:claude-opus-4-6'),
    'New mid-channel AGY thread must NOT receive a groupDelta header for itself'
  );

  // --- (e) /relay followed by a normal turn lets earlier speaker catch up on final speaker without self-duplication ---
  const { channel: relayCh } = await req('/api/channels', {
    name: 'relay-sync-room',
    nodeId: 'mac',
    models: [CODEX, AGY],
    effort: 'low',
  });
  const relayRes = await req(`/api/channels/${relayCh.id}/send`, {
    message: '/relay 2 RELAY_SYNC_TOPIC_555',
    wait: true,
  });
  assert.equal(relayRes.status, 'completed');
  assert.equal(relayRes.replies.length, 2);
  assert.equal(relayRes.replies[0].model, CODEX);
  assert.equal(relayRes.replies[1].model, AGY);

  const afterRelay = await req(`/api/channels/${relayCh.id}/send`, {
    message: 'AFTER_RELAY_NORMAL_TURN',
    wait: true,
  });
  assert.equal(afterRelay.status, 'completed');
  assert.equal(afterRelay.replies.length, 2);
  const arByModel = new Map(afterRelay.replies.map((r) => [r.model, r]));

  const codexAfterRelayDelta = extractDeltaBlock(arByModel.get(CODEX).content);
  assert.ok(codexAfterRelayDelta.length > 0, 'Earlier relay speaker (Codex) must catch up on final speaker (AGY)');
  assert.ok(
    codexAfterRelayDelta.includes('Antigravity · MAC [agy:gemini-2.5-pro]'),
    'Codex delta must include AGY final relay reply'
  );
  assert.ok(
    codexAfterRelayDelta.includes('Turn 2/2'),
    'Codex delta must include AGY Round 2 relay content'
  );
  assert.ok(
    !codexAfterRelayDelta.includes('Codex · MAC [gpt-5.3-codex]'),
    'Codex delta must NOT duplicate Codex own Round 1 relay turn'
  );

  const agyAfterRelayDelta = extractDeltaBlock(arByModel.get(AGY).content);
  assert.equal(
    agyAfterRelayDelta,
    '',
    'Final relay speaker (AGY) already saw Round 1 and spoke Round 2, so delta must be empty'
  );

  // --- (f) handoffChannelContext & forkChannel inherit groupSync cleanly ---
  const { channel: blindSrc } = await req('/api/channels', {
    name: 'blind-src',
    nodeId: 'mac',
    models: [CODEX, AGY],
    groupSync: false,
  });
  assert.equal(blindSrc.groupSync, false);

  const handoffInherited = await req(`/api/channels/${blindSrc.id}/handoff`, {
    createNew: true,
    newName: 'blind-handoff-inherit',
    mode: 'local',
    autoStart: false,
  });
  assert.equal(handoffInherited.targetChannel.groupSync, false, 'Handoff channel must inherit sourceCh.groupSync=false');

  const handoffOverride = await req(`/api/channels/${blindSrc.id}/handoff`, {
    createNew: true,
    newName: 'blind-handoff-override',
    mode: 'local',
    groupSync: true,
    autoStart: false,
  });
  assert.equal(handoffOverride.targetChannel.groupSync, true, 'Handoff channel must allow explicit groupSync override');

  const forked = await req(`/api/channels/${blindSrc.id}/fork`, { name: 'blind-fork' });
  assert.equal(forked.channel.groupSync, false, 'Forked channel must inherit sourceCh.groupSync=false');
});
