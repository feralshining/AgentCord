import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildDeterministicHandoffSummary,
  buildHandoffTranscript,
  buildHistoryCarryover,
  buildPendingHandoffPromptPrefix,
  classifyTurnError,
  DEFAULT_GOAL_MAX_ROUNDS,
  detectEarlyDeferral,
  discoverSkills,
  extractChecklistStatus,
  formatHandoffCardMarkdown,
  GOAL_BLOCKED_MARKER,
  GOAL_COMPLETE_MARKER,
  parseGoalArgs,
  parseGoalCriticVerdict,
  parseHandoffArgs,
  parseLeadingInvocation,
  parseRelayArgs,
  parseReviewTarget,
} from '../src/commands.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');

test('Command parsers, skill discovery, and history carryover unit behavior', () => {
  assert.deepEqual(parseLeadingInvocation('/plan auth refactor'), { kind: 'mode', mode: 'plan', rest: 'auth refactor' });
  assert.deepEqual(parseLeadingInvocation('/summarize'), { kind: 'mode', mode: 'tldr', rest: '' });
  assert.deepEqual(parseLeadingInvocation('/grill-me API design'), { kind: 'mode', mode: 'grill', rest: 'API design' });
  assert.deepEqual(parseLeadingInvocation('/skill my-skill do thing'), { kind: 'skill', skill: 'my-skill', rest: 'do thing' });
  assert.deepEqual(parseLeadingInvocation('$my-skill check'), { kind: 'skill', skill: 'my-skill', rest: 'check' });
  assert.equal(parseLeadingInvocation('/Users/foo/bar.js'), null);
  assert.equal(parseLeadingInvocation('$100 budget'), null);

  assert.deepEqual(parseReviewTarget(''), { type: 'uncommittedChanges' });
  assert.deepEqual(parseReviewTarget('main'), { type: 'baseBranch', branch: 'main' });
  assert.deepEqual(parseReviewTarget('abc1234'), { type: 'commit', sha: 'abc1234' });
  assert.deepEqual(parseReviewTarget('check SQL injection'), { type: 'custom', instructions: 'check SQL injection' });

  assert.deepEqual(parseRelayArgs('5 debate'), { maxRounds: 5, topic: 'debate' });
  assert.deepEqual(parseRelayArgs('debate only', 4), { maxRounds: 4, topic: 'debate only' });

  const digest = buildHistoryCarryover(
    [
      { seq: 1, authorKind: 'owner', authorName: 'Owner', status: 'completed', content: 'old before reset' },
      { seq: 2, authorKind: 'system', authorName: 'System', status: 'completed', content: 'reset' },
      { seq: 3, authorKind: 'codex-mcp', authorName: 'Codex', status: 'completed', content: 'handoff payload XYZ' },
    ],
    { channelSlug: 'demo', afterSeq: 1 }
  );
  assert.ok(!digest.includes('old before reset'));
  assert.ok(digest.includes('handoff payload XYZ'));

  const dir = mkdtempSync(join(tmpdir(), 'agent-cord-skill-unit-'));
  try {
    const sdir = join(dir, '.agents', 'skills', 'demo-skill');
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo desc\n---\nFollow rule Alpha.');
    const found = discoverSkills({ cwd: dir, home: join(dir, 'empty-home') });
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'demo-skill');
    assert.equal(found[0].scope, 'project');
    assert.equal(found[0].description, 'Demo desc');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Error classifier: policy blocks are NEVER retryable; transient network drops ARE retryable
  const pol = classifyTurnError({ message: 'Blocked', codexErrorInfo: 'cyberPolicy' });
  assert.equal(pol.category, 'policy_blocked');
  assert.equal(pol.retryable, false);

  const daybreak = classifyTurnError('Interrupted due to Daybreak cyber_policy');
  assert.equal(daybreak.category, 'policy_blocked');
  assert.equal(daybreak.retryable, false);

  const net = classifyTurnError({
    message: 'stream disconnected',
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
  });
  assert.equal(net.category, 'transient');
  assert.equal(net.retryable, true);

  const ctx = classifyTurnError({ message: 'too long', codexErrorInfo: 'contextWindowExceeded' });
  assert.equal(ctx.category, 'context_exceeded');
  assert.equal(ctx.retryable, false);

  const rl = classifyTurnError({ message: 'slow down', codexErrorInfo: 'rateLimitExceeded' });
  assert.equal(rl.category, 'rate_limit');
  assert.equal(rl.retryable, false);

  // GOAL v2 parsers & detectors
  assert.deepEqual(parseGoalArgs('refactor auth'), {
    objective: 'refactor auth',
    maxRounds: DEFAULT_GOAL_MAX_ROUNDS,
    verifyCmd: null,
    criticModel: null,
    criticEnabled: true,
  });
  assert.deepEqual(
    parseGoalArgs('20 --verify "npm test" --critic gpt-5.3-codex finish everything'),
    {
      objective: 'finish everything',
      maxRounds: 20,
      verifyCmd: 'npm test',
      criticModel: 'gpt-5.3-codex',
      criticEnabled: true,
    }
  );
  assert.deepEqual(parseGoalArgs('--no-critic --rounds 8 quick check'), {
    objective: 'quick check',
    maxRounds: 8,
    verifyCmd: null,
    criticModel: null,
    criticEnabled: false,
  });

  const chk = extractChecklistStatus('- [x] done 1\n- [ ] pending A\n* [X] done 2\n- [ ] pending B');
  assert.equal(chk.total, 4);
  assert.equal(chk.done, 2);
  assert.deepEqual(chk.remaining, ['pending A', 'pending B']);

  assert.ok(detectEarlyDeferral('계획을 세웠습니다. 이대로 진행할까요?'));
  assert.ok(detectEarlyDeferral('수정은 끝났으나 테스트는 미검증으로 남습니다.'));
  assert.ok(detectEarlyDeferral('Would you like me to proceed?'));
  assert.equal(detectEarlyDeferral('모든 테스트(20/20) 통과를 확인했습니다.'), null);

  assert.deepEqual(parseGoalCriticVerdict('VERDICT: PASS\nLooks solid.'), {
    verdict: 'PASS',
    feedback: 'Looks solid.',
  });
  assert.deepEqual(parseGoalCriticVerdict('**VERDICT: RETRY**\n1. Run npm test'), {
    verdict: 'RETRY',
    feedback: '1. Run npm test',
  });
  assert.deepEqual(parseGoalCriticVerdict('VERDICT: BLOCKED\nNeeds OAuth login'), {
    verdict: 'BLOCKED',
    feedback: 'Needs OAuth login',
  });

  // Compressed Context Handoff parsers & helpers
  assert.deepEqual(
    parseHandoffArgs('--new tls-v2 --node win --model gpt-5.3-codex --autogoal --run continue TLS check'),
    {
      targetChannel: null,
      createNew: true,
      newName: 'tls-v2',
      nodeId: 'win',
      models: ['gpt-5.3-codex'],
      effort: null,
      cwd: null,
      autoGoal: true,
      mode: 'ai',
      compressorModel: null,
      autoStart: true,
      instructions: 'continue TLS check',
    }
  );
  assert.deepEqual(parseHandoffArgs('#existing-room --local inspect logs'), {
    targetChannel: 'existing-room',
    createNew: false,
    newName: null,
    nodeId: null,
    models: null,
    effort: null,
    cwd: null,
    autoGoal: undefined,
    mode: 'local',
    compressorModel: null,
    autoStart: false,
    instructions: 'inspect logs',
  });
  const tr = buildHandoffTranscript([
    { id: 'm1', seq: 1, authorKind: 'owner', authorName: 'Owner', content: 'Analyze game TLS', status: 'completed' },
    {
      id: 'm2',
      seq: 2,
      authorKind: 'codex',
      authorName: 'Codex',
      model: 'gpt-5.2-codex',
      content: 'Found TLS close path',
      status: 'completed',
      activities: [
        { kind: 'command', command: 'adb logcat -d', exitCode: 0, output: 'log output' },
        { kind: 'fileChange', changes: [{ kind: 'edit', path: '/tmp/tls.md' }] },
      ],
    },
  ]);
  assert.equal(tr.messageCount, 2);
  assert.equal(tr.commandsCount, 1);
  assert.deepEqual(tr.files, ['/tmp/tls.md']);
  const localSum = buildDeterministicHandoffSummary({
    sourceChannel: { slug: 'src', nodeId: 'win', cwd: 'C:\\work' },
    messages: [{ id: 'm1', seq: 1, authorKind: 'owner', authorName: 'Owner', content: 'Analyze TLS' }],
    files: ['/tmp/tls.md'],
    commands: [{ command: 'adb logcat', exitCode: 0 }],
    instructions: 'Check server close',
  });
  assert.match(localSum, /Analyze TLS/);
  assert.match(localSum, /\/tmp\/tls\.md/);
  const card = formatHandoffCardMarkdown({
    sourceChannel: { slug: 'src', nodeId: 'win' },
    summary: localSum,
    stats: { compressionPct: 88, messageCount: 12, filesCount: 1 },
    modeUsed: 'local',
  });
  assert.match(card, /^\[HANDOFF from=#src node=win mode=local saved=88% msgs=12 files=1\]/);
  const prefix = buildPendingHandoffPromptPrefix([
    { sourceSlug: 'src', sourceNodeId: 'win', summary: 'CORE_FACTS_123', instructions: 'Next step' },
  ]);
  assert.match(prefix, /COMPRESSED CONTEXT HANDOFF — from #src \(win\)/);
  assert.match(prefix, /CORE_FACTS_123/);
});

test('Modes (/plan, /boost, /goal, /relay, /skill), carryover, wait, compact, fork, undo', { timeout: 20000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-cmds-'));
  const skillDir = join(workDir, '.agents', 'skills', 'alpha-check');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: alpha-check\ndescription: Alpha rules\n---\nSECRET_SKILL_RULE_99');

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '100.64.0.10',
    authToken: 'cmds-token',
    defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'on-request' },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };
  const hub = createHubServer({ config, store, writePid: false, retryDelaysMs: [40, 80] });
  t.after(async () => {
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  await hub.start();
  await hub.engine.nodes.get('mac').ensureReady(5000);
  // Wait briefly for mock model/list catalog so /boost sees ultra
  for (let i = 0; i < 30 && hub.engine.nodes.get('mac').models.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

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

  // 1. Model-switch history carryover (preserves context across model changes)
  const first = await req('/api/send', {
    channel: 'handoff',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: 'HANDOFF_KEY_777 do step 1',
    wait: true,
  });
  assert.equal(first.status, 'completed');
  const switched = await req('/api/send', {
    channel: 'handoff',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: 'Continue please',
    wait: true,
  });
  assert.match(switched.content, /HANDOFF_KEY_777/);
  assert.match(switched.content, /Channel history from #handoff/);

  // After full reset-thread, old history must NOT leak into new thread
  await req(`/api/channels/${first.channel.id}/reset-thread`, {});
  const afterReset = await req('/api/send', {
    channel: 'handoff',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: 'Fresh start',
    wait: true,
  });
  assert.ok(!afterReset.content.includes('HANDOFF_KEY_777'));

  // 2. /plan forces readOnly sandboxPolicy (1-shot, channel stays workspace-write)
  const planRes = await req('/api/send', {
    channel: 'modes',
    node: 'mac',
    model: 'gpt-5.3-codex',
    effort: 'low',
    message: '/plan ECHO_SANDBOX design login',
    wait: true,
  });
  assert.match(planRes.content, /\[sandbox=readOnly\]/);
  assert.match(planRes.content, /PLAN MODE — READ-ONLY/);
  assert.equal(planRes.promptMessage.content, '[PLAN] ECHO_SANDBOX design login');
  assert.equal(planRes.channel.sandbox, 'workspace-write');

  // 3. /boost upgrades effort to ultra for 1 turn without changing channel default effort
  const boostRes = await req('/api/send', {
    channel: 'modes',
    node: 'mac',
    message: '/boost deep check',
    wait: true,
  });
  assert.match(boostRes.content, /effort=ultra/);
  assert.equal(boostRes.channel.effort, 'low');

  // 4. /review falls back cleanly to readOnly turn/start when review/start returns -32601
  const reviewRes = await req('/api/send', {
    channel: 'modes',
    node: 'mac',
    message: '/review ECHO_SANDBOX check auth',
    wait: true,
  });
  assert.match(reviewRes.content, /\[sandbox=readOnly\]/);
  assert.match(reviewRes.content, /REVIEW MODE — READ-ONLY/);

  // 5. /skill & GET /api/skills inject SKILL.md
  const skillsRes = await req(`/api/skills?node=mac&cwd=${encodeURIComponent(workDir)}`);
  assert.ok(skillsRes.skills.some((s) => s.name === 'alpha-check'));
  const skillRun = await req('/api/send', {
    channel: 'modes',
    node: 'mac',
    message: '$alpha-check verify this',
    wait: true,
  });
  assert.match(skillRun.content, /SECRET_SKILL_RULE_99/);
  assert.equal(skillRun.promptMessage.content, '[$alpha-check] verify this');

  // 6. /goal loops until <!-- GOAL_COMPLETE --> (2 rounds)
  const goalRes = await req('/api/send', {
    channel: 'goal-room',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: '/goal FINISH_ON_ROUND_2 finish everything',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(goalRes.status, 'completed');
  assert.equal(goalRes.goalRounds, 2);
  assert.ok(goalRes.content.includes(GOAL_COMPLETE_MARKER));
  assert.equal(goalRes.channel.activeGoal, null);

  // 7. /relay bounces between 2 models and stops early on <!-- RELAY_DONE -->
  const relayRes = await req('/api/send', {
    channel: 'relay-room',
    node: 'mac',
    models: ['gpt-5.3-codex', 'gpt-5.2-codex'],
    message: '/relay 4 FINISH_RELAY_2 discuss architecture',
    wait: true,
  });
  assert.equal(relayRes.status, 'completed');
  assert.equal(relayRes.replies.length, 2);
  assert.equal(relayRes.replies[0].model, 'gpt-5.3-codex');
  assert.equal(relayRes.replies[1].model, 'gpt-5.2-codex');
  assert.match(relayRes.replies[1].content, /직전 발언자\(gpt-5\.3-codex\)/);

  // 8. compact, fork, undo
  const chId = planRes.channel.id;
  const compactRes = await req(`/api/channels/${chId}/compact`, {});
  assert.equal(compactRes.ok, true);
  const forkRes = await req(`/api/channels/${chId}/fork`, { name: 'modes-branch' });
  assert.equal(forkRes.channel.slug, 'modes-branch');
  assert.ok(forkRes.channel.modelThreads['gpt-5.3-codex'].startsWith('thread-fork-'));
  const undoRes = await req(`/api/channels/${chId}/undo`, {});
  assert.equal(undoRes.ok, true);

  // 9. GET /api/channels/:id/wait blocks until background turn completes
  const bg = await req('/api/send', {
    channel: 'wait-room',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: 'WAIT_FOR_STEER async ping',
    wait: false,
  });
  assert.equal(bg.status, 'running');
  const waited = await req(
    `/api/channels/${bg.channel.id}/wait?afterSeq=${bg.promptMessage.seq}&timeoutSec=5`
  );
  assert.equal(waited.timedOut, false);
  assert.equal(waited.channel.running, false);
  assert.ok(waited.messages.some((m) => m.authorKind === 'codex' && m.status === 'completed'));

  // 10. Transient disconnect automatically retries and finishes without dropping
  const recovered = await req('/api/send', {
    channel: 'resilience-room',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: 'TRIGGER_TRANSIENT_ONCE keep going',
    wait: true,
  });
  assert.equal(recovered.status, 'completed');
  assert.match(recovered.content, /MockCodex reply to/);
  const resMsgs = (await req(`/api/channels/${recovered.channel.id}/messages`)).messages;
  assert.ok(resMsgs.some((m) => m.authorKind === 'system' && m.content.includes('일시적 연결 오류')));

  // 11. Policy block (cyberPolicy / Daybreak) NEVER retries, preserves partial output + checkpoint, and stops /goal immediately
  const blockedGoal = await req('/api/send', {
    channel: 'policy-room',
    node: 'mac',
    model: 'gpt-5.3-codex',
    message: '/goal TRIGGER_CYBER_POLICY test stop cleanly',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(blockedGoal.status, 'policy_blocked');
  assert.equal(blockedGoal.goalRounds, 1);
  assert.match(blockedGoal.content, /Partial analysis before policy stop/);
  assert.match(blockedGoal.content, /\[!CAUTION\]/);
  assert.match(blockedGoal.content, /cyberPolicy/);
  const polMsgs = (await req(`/api/channels/${blockedGoal.channel.id}/messages`)).messages;
  assert.equal(
    polMsgs.filter((m) => m.authorKind === 'codex').length,
    1,
    'policy_blocked must never auto-retry'
  );
  assert.ok(polMsgs.some((m) => m.authorKind === 'system' && m.content.includes('정책 차단으로 GOAL 루프를 즉시 중단')));

  // 12. Checkpoint endpoint reports policy_blocked state cleanly
  const cp = await req(`/api/channels/${blockedGoal.channel.id}/checkpoint`);
  assert.equal(cp.lastResponder.status, 'policy_blocked');
  assert.match(cp.markdown, /정책 차단\(policy_blocked\)/);

  // 13. GOAL v2 Gate 1: Rejects <!-- GOAL_COMPLETE --> if unchecked checklist items remain
  const uncheckedGoal = await req('/api/send', {
    channel: 'goal-v2-checklist',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: '/goal --no-critic UNCHECKED_CLAIM_ONCE finish both steps',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(uncheckedGoal.status, 'completed');
  assert.equal(uncheckedGoal.goalRounds, 2);
  assert.equal(uncheckedGoal.goalRejections, 1);
  assert.match(uncheckedGoal.content, /남은 체크리스트 항목/);

  // 14. GOAL v2 Gate 2: Rejects zero-action early deferral ("진행할까요?")
  const deferralGoal = await req('/api/send', {
    channel: 'goal-v2-deferral',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: '/goal --no-critic ZERO_ACTION_DEFERRAL_ONCE execute directly',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(deferralGoal.status, 'completed');
  assert.equal(deferralGoal.goalRounds, 2);
  assert.equal(deferralGoal.goalRejections, 1);
  assert.match(deferralGoal.content, /조기 완료 거부/);

  // 15. GOAL v2 Gate 3: Shell --verify gate rejects failing exit code and passes once fixed
  const verifyCmd = `node -e "process.exit(require('fs').existsSync('verify-ok.txt') ? 0 : 1)"`;
  const verifyGoal = await req('/api/send', {
    channel: 'goal-v2-verify',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: `/goal --no-critic --verify "${verifyCmd.replace(/"/g, '\\"')}" VERIFY_CREATE_FILE_ON_ROUND_2 create file`,
    verifyCmd,
    criticEnabled: false,
    maxRounds: 4,
    wait: true,
  });
  assert.equal(verifyGoal.status, 'completed');
  assert.equal(verifyGoal.goalRounds, 2);
  assert.equal(verifyGoal.goalRejections, 1);
  assert.match(verifyGoal.content, /필수 검증 명령 실패/);

  // 16. GOAL v2 Gate 4: Independent Adversarial Critic Gate rejects once and injects feedback into Round 2
  const criticGoal = await req('/api/send', {
    channel: 'goal-v2-critic',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: '/goal --critic gpt-5.3-codex CRITIC_REJECT_ONCE ship verified code',
    maxRounds: 5,
    wait: true,
  });
  assert.equal(criticGoal.status, 'completed');
  assert.equal(criticGoal.goalRounds, 2);
  assert.equal(criticGoal.goalRejections, 1);
  assert.match(criticGoal.content, /독립 검증 게이트 반려/);
  assert.match(criticGoal.content, /Run final integration verification/);
  const criticMsgs = (await req(`/api/channels/${criticGoal.channel.id}/messages`)).messages;
  // Ephemeral critic turn must NOT pollute chat with extra codex bubbles (only 2 worker replies)
  assert.equal(criticMsgs.filter((m) => m.authorKind === 'codex').length, 2);
  assert.ok(criticMsgs.some((m) => m.authorKind === 'system' && m.content.includes('독립 검증 통과')));

  // 17. GOAL v2 Marker Separation: <!-- GOAL_BLOCKED --> stops cleanly with status=blocked
  const blockedMarkerGoal = await req('/api/send', {
    channel: 'goal-v2-blocked',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: '/goal TRIGGER_GOAL_BLOCKED login to external portal',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(blockedMarkerGoal.status, 'blocked');
  assert.equal(blockedMarkerGoal.goalRounds, 1);
  assert.ok(blockedMarkerGoal.content.includes(GOAL_BLOCKED_MARKER));

  // 18. Channel-persistent autoGoal auto-promotes plain messages into GOAL v2 loop
  const autoCh = (
    await req('/api/channels', {
      name: 'auto-goal-room',
      nodeId: 'mac',
      model: 'gpt-5.2-codex',
      autoGoal: true,
    })
  ).channel;
  assert.equal(autoCh.autoGoal, true);
  // Verify persistence via PATCH toggle roundtrip
  const toggledOff = (await req(`/api/channels/${autoCh.id}`, { autoGoal: false }, 'PATCH')).channel;
  assert.equal(toggledOff.autoGoal, false);
  const toggledOn = (await req(`/api/channels/${autoCh.id}`, { autoGoal: true }, 'PATCH')).channel;
  assert.equal(toggledOn.autoGoal, true);

  const autoRun = await req(`/api/channels/${autoCh.id}/send`, {
    message: 'FINISH_ON_ROUND_2 complete plain prompt automatically',
    maxRounds: 4,
    wait: true,
  });
  assert.equal(autoRun.status, 'completed');
  assert.equal(autoRun.goalRounds, 2);
  assert.equal(autoRun.promptMessage.content, '[GOAL] FINISH_ON_ROUND_2 complete plain prompt automatically');

  // 19. Context Compression Handoff: preview compress (AI + local), new clean channel injection, & existing live-thread injection
  const srcRun = await req('/api/send', {
    channel: 'handoff-src',
    node: 'mac',
    model: 'gpt-5.2-codex',
    message: 'Investigate TLS disconnect on port 443 and record findings in report.md',
    wait: true,
  });
  assert.equal(srcRun.status, 'completed');
  const srcMsgsBefore = (await req(`/api/channels/${srcRun.channel.id}/messages`)).messages.length;

  // 19a. Preview AI compression (ephemeral read-only turn must NOT pollute source channel)
  const compAi = await req(`/api/channels/${srcRun.channel.id}/handoff/compress`, { mode: 'ai' });
  assert.equal(compAi.ok, true);
  assert.equal(compAi.modeUsed, 'ai');
  assert.match(compAi.summary, /COMPRESSED_FACT_TOKEN_8842/);
  const srcMsgsAfterComp = (await req(`/api/channels/${srcRun.channel.id}/messages`)).messages.length;
  assert.equal(srcMsgsAfterComp, srcMsgsBefore, 'ephemeral compression turn must not add messages to source channel');

  // 19b. Preview fast local 0-token compression
  const compLocal = await req(`/api/channels/${srcRun.channel.id}/handoff/compress`, { mode: 'local' });
  assert.equal(compLocal.ok, true);
  assert.equal(compLocal.modeUsed, 'local');
  assert.match(compLocal.summary, /Investigate TLS disconnect/);

  // 19c. Hand off into a brand-new clean channel (context-only injection, verify delivered ONCE on first turn)
  const handoffNew = await req(`/api/channels/${srcRun.channel.id}/handoff`, {
    createNew: true,
    newName: 'handoff-clean-dest',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    summary: compAi.summary,
    stats: compAi.stats,
    autoGoal: false,
    autoStart: false,
  });
  assert.equal(handoffNew.ok, true);
  assert.equal(handoffNew.targetChannel.slug, 'handoff-clean-dest');
  assert.equal(handoffNew.targetChannel.pendingHandoffCount, 1);
  assert.match(handoffNew.handoffMessage.content, /^\[HANDOFF from=#handoff-src/);

  const firstTurnInClean = await req(`/api/channels/${handoffNew.targetChannel.id}/send`, {
    message: 'Start step 2 now',
    wait: true,
  });
  assert.equal(firstTurnInClean.status, 'completed');
  assert.match(firstTurnInClean.content, /COMPRESSED CONTEXT HANDOFF — from #handoff-src/);
  assert.match(firstTurnInClean.content, /COMPRESSED_FACT_TOKEN_8842/);
  assert.equal(firstTurnInClean.channel.pendingHandoffCount, 0);

  // Second turn in the same channel must NOT re-inject the already-delivered handoff
  const secondTurnInClean = await req(`/api/channels/${handoffNew.targetChannel.id}/send`, {
    message: 'Follow up question',
    wait: true,
  });
  assert.ok(!secondTurnInClean.content.includes('COMPRESSED_FACT_TOKEN_8842'));

  // 19d. Hand off into an EXISTING channel whose Codex thread is ALREADY LIVE (handoff-clean-dest)
  const handoffExisting = await req(`/api/channels/${srcRun.channel.id}/handoff`, {
    targetChannel: handoffNew.targetChannel.id,
    createNew: false,
    mode: 'local',
    summary: 'EXISTING_THREAD_HANDOFF_PAYLOAD_991',
    instructions: 'Check delta immediately',
    autoStart: false,
  });
  assert.equal(handoffExisting.ok, true);
  assert.equal(handoffExisting.targetChannel.pendingHandoffCount, 1);
  const thirdTurnExisting = await req(`/api/channels/${handoffNew.targetChannel.id}/send`, {
    message: 'Proceed with existing thread',
    wait: true,
  });
  assert.match(thirdTurnExisting.content, /EXISTING_THREAD_HANDOFF_PAYLOAD_991/);
  assert.match(thirdTurnExisting.content, /Check delta immediately/);
  assert.equal(thirdTurnExisting.channel.pendingHandoffCount, 0);

  // 19e. /handoff slash command with --new and --run auto-starts immediately
  const slashHandoff = await req(`/api/channels/${srcRun.channel.id}/send`, {
    message: '/handoff --new slash-handoff-dest --local --run Verify final artifact',
    wait: true,
  });
  assert.equal(slashHandoff.ok, true);
  assert.equal(slashHandoff.started, true);
  assert.equal(slashHandoff.targetChannel.slug, 'slash-handoff-dest');
  assert.equal(slashHandoff.reply.status, 'completed');
  assert.match(slashHandoff.reply.content, /COMPRESSED CONTEXT HANDOFF — from #handoff-src/);
  assert.match(slashHandoff.reply.content, /Verify final artifact/);
});
