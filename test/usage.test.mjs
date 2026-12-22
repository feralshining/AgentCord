import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAgyUsageOutput } from '../src/antigravity-client.mjs';
import { normalizeCodexRateLimits } from '../src/codex-client.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MOCK_AGY = join(__dirname, 'mock-agy.mjs');
const REMOTE_NODE = join(__dirname, '..', 'remote', 'remote-node.mjs');

chmodSync(MOCK_CODEX, 0o755);
chmodSync(MOCK_AGY, 0o755);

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

test('parseAgyUsageOutput parses JSON command.data.groups and TSV fallback', () => {
  const jsonPayload = {
    command: {
      data: {
        description: 'Quota',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-12-27T00:00:00Z' },
              { id: 'gemini-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.94, reset_time: '2026-12-22T15:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', name: 'Five hour', window: '5h', remaining_fraction: 1.0 },
              { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.14, reset_time: '2026-12-25T12:00:00Z' },
            ],
          },
        ],
      },
    },
  };

  const parsed = parseAgyUsageOutput(jsonPayload);
  assert.equal(parsed.gemini.windows.length, 2);
  // Sorted: 5h before weekly
  assert.equal(parsed.gemini.windows[0].id, '5h');
  assert.equal(parsed.gemini.windows[0].remainingPercent, 94);
  assert.equal(parsed.gemini.windows[0].usedPercent, 6);
  assert.equal(parsed.gemini.windows[1].id, 'weekly');
  assert.equal(parsed.gemini.windows[1].remainingPercent, 40);

  assert.equal(parsed.claude.windows.length, 2);
  assert.equal(parsed.claude.windows[0].remainingPercent, 100);
  assert.equal(parsed.claude.windows[0].resetsAt, null);
  assert.equal(parsed.claude.windows[1].remainingPercent, 14);
  assert.equal(parsed.claude.windows[1].usedPercent, 86);

  const tsv = [
    'Gemini Models\tFive hour\t88%\t2026-12-22T18:00:00Z',
    'Claude and GPT models\tWeekly\t55%\t2026-12-26T00:00:00Z',
  ].join('\n');
  const parsedTsv = parseAgyUsageOutput(tsv);
  assert.equal(parsedTsv.gemini.windows[0].remainingPercent, 88);
  assert.equal(parsedTsv.claude.windows[0].remainingPercent, 55);

  // Proto3 JSON omits zero-value `remaining_fraction` when a bucket is exhausted (0% remaining).
  // Parser must keep the exhausted window at 0% instead of dropping it!
  const protoZeroPayload = {
    response: 'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-22T15:00:00Z\n',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', reset_time: '2026-12-22T15:00:00Z' },
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', reset_time: '2026-12-27T00:00:00Z' },
            ],
          },
        ],
      },
    },
  };
  const parsedZero = parseAgyUsageOutput(protoZeroPayload);
  assert.equal(parsedZero.gemini.windows.length, 2);
  assert.equal(parsedZero.gemini.windows[0].id, '5h');
  assert.equal(parsedZero.gemini.windows[0].remainingPercent, 0);
  assert.equal(parsedZero.gemini.windows[0].usedPercent, 100);
  assert.equal(parsedZero.gemini.windows[1].id, 'weekly');
  assert.equal(parsedZero.gemini.windows[1].remainingPercent, 0);
  assert.equal(parsedZero.gemini.windows[1].usedPercent, 100);
});

test('normalizeCodexRateLimits converts Unix seconds resetsAt to ms and orders windows', () => {
  const rateRes = {
    ordinaryUsageAllowed: true,
    rateLimitResetCredits: { availableCount: 2 },
    rateLimits: {
      planType: 'prolite',
      primary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1798322307 },
      secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797900000 },
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
    },
  };
  const accRes = { account: { email: 'dev@example.com', planType: 'prolite' } };
  const norm = normalizeCodexRateLimits(rateRes, accRes, 'mac');

  assert.equal(norm.available, true);
  assert.equal(norm.sourceNode, 'mac');
  assert.equal(norm.planType, 'prolite');
  assert.equal(norm.email, 'dev@example.com');
  assert.equal(norm.resetCredits, 2);
  assert.equal(norm.windows.length, 2);
  // Shorter 5h window comes first
  assert.equal(norm.windows[0].id, '5h');
  assert.equal(norm.windows[0].remainingPercent, 88);
  assert.equal(norm.windows[0].resetsAt, 1797900000 * 1000);
  assert.equal(norm.windows[1].id, 'weekly');
  assert.equal(norm.windows[1].remainingPercent, 69);
  assert.equal(norm.windows[1].resetsAt, 1798322307 * 1000);
});

test('CordStore.getUsageStats computes exact monotonic Codex deltas, AGY totals, and range filters', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-usage-store-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const store = new CordStore(join(workDir, 'cord.db'));
  t.after(() => store.close());

  const ch = store.createChannel({
    name: 'usage-math',
    slug: 'usage-math',
    nodeId: 'mac',
    cwd: workDir,
    models: ['gpt-5.3-codex'],
    effort: 'medium',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });

  // Turn 1 (cumulative 100k)
  store.appendMessage({
    channelId: ch.id,
    authorId: 'codex:gpt-5.3-codex',
    authorName: 'Codex',
    authorKind: 'codex',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    content: 'turn 1',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 100_000, inputTokens: 80_000, outputTokens: 20_000, cachedInputTokens: 40_000 } },
    durationMs: 2000,
  });

  // Turn 2 on same thread (cumulative 250k => delta must be 150k, NOT 250k!)
  store.appendMessage({
    channelId: ch.id,
    authorId: 'codex:gpt-5.3-codex',
    authorName: 'Codex',
    authorKind: 'codex',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    content: 'turn 2',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 250_000, inputTokens: 200_000, outputTokens: 50_000, cachedInputTokens: 120_000 } },
    durationMs: 4000,
  });

  // Turn 3 after thread reset (cumulative drops to 40k => treated as fresh 40k!)
  store.appendMessage({
    channelId: ch.id,
    authorId: 'codex:gpt-5.3-codex',
    authorName: 'Codex',
    authorKind: 'codex',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    content: 'turn 3 after reset',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 40_000, inputTokens: 30_000, outputTokens: 10_000, cachedInputTokens: 10_000 } },
    durationMs: 3000,
  });

  // AGY Gemini multi-turn cumulative usage (real `agy` CLI reports cumulative totals & separate cache_read_tokens)
  store.appendMessage({
    channelId: ch.id,
    authorId: 'agy:gemini-2.5-pro',
    authorName: 'Gemini 2.5 Pro',
    authorKind: 'agy',
    nodeId: 'mac',
    model: 'agy:gemini-2.5-pro',
    content: 'gemini reply 1',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 12_000, inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 6_000 } },
    durationMs: 1500,
  });

  // AGY Gemini turn 2 on same conversation (cumulative grows from 12k/6k -> 17k/18k; delta must be +5k non-cached & +12k cache!)
  store.appendMessage({
    channelId: ch.id,
    authorId: 'agy:gemini-2.5-pro',
    authorName: 'Gemini 2.5 Pro',
    authorKind: 'agy',
    nodeId: 'mac',
    model: 'agy:gemini-2.5-pro',
    content: 'gemini reply 2',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 17_000, inputTokens: 14_000, outputTokens: 3_000, cacheReadTokens: 18_000 } },
    durationMs: 2500,
  });

  // AGY Claude turn (aged 10 days back to verify range filtering!)
  const oldClaude = store.appendMessage({
    channelId: ch.id,
    authorId: 'agy:claude-opus-4-6',
    authorName: 'Claude Opus 4.6',
    authorKind: 'agy',
    nodeId: 'mac',
    model: 'agy:claude-opus-4-6',
    content: 'old claude reply',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 8_000, inputTokens: 6_500, outputTokens: 1_500, cacheReadTokens: 2_000 } },
    durationMs: 2500,
  });
  const tenDaysAgo = Date.now() - 10 * 86400_000;
  store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(tenDaysAgo, oldClaude.id);

  const todayStats = store.getUsageStats({ range: 'today' });
  assert.equal(todayStats.byProvider.codex.turns, 3);
  assert.equal(todayStats.byProvider.codex.totalTokens, 290_000);
  assert.equal(todayStats.byProvider.codex.inputTokens, 230_000);
  assert.equal(todayStats.byProvider.codex.cachedTokens, 130_000);
  assert.equal(todayStats.byProvider.codex.effectiveTokens, 160_000);
  assert.equal(todayStats.byProvider.codex.avgDurationMs, 3000);

  // AGY Gemini normalized cache-inclusive total across both cumulative turns = 14k uncached + 18k cached + 3k output = 35k
  assert.equal(todayStats.byProvider.gemini.turns, 2);
  assert.equal(todayStats.byProvider.gemini.totalTokens, 35_000);
  assert.equal(todayStats.byProvider.gemini.inputTokens, 32_000);
  assert.equal(todayStats.byProvider.gemini.uncachedInputTokens, 14_000);
  assert.equal(todayStats.byProvider.gemini.cachedTokens, 18_000);
  assert.equal(todayStats.byProvider.gemini.effectiveTokens, 17_000);
  assert.equal(todayStats.byProvider.claude.turns, 0);

  // Cross-provider invariant: cachedTokens <= inputTokens <= totalTokens ALWAYS holds
  assert.equal(todayStats.totals.totalTokens, 325_000);
  assert.ok(todayStats.totals.cachedTokens <= todayStats.totals.inputTokens);
  assert.ok(todayStats.totals.inputTokens <= todayStats.totals.totalTokens);

  // Client timezone offset test (UTC+9 => tzOffsetMin = -540)
  const kstStats = store.getUsageStats({ range: 'today', tzOffsetMin: -540 });
  assert.equal(kstStats.range, 'today');
  assert.ok(kstStats.sinceMs > 0 && kstStats.sinceMs <= Date.now());

  const allStats = store.getUsageStats({ range: 'all' });
  assert.equal(allStats.byProvider.claude.turns, 1);
  // Old Claude normalized cache-inclusive total = 6.5k + 2k + 1.5k = 10k
  assert.equal(allStats.byProvider.claude.totalTokens, 10_000);
  assert.equal(allStats.byProvider.claude.effectiveTokens, 8_000);
  assert.equal(allStats.totals.totalTokens, 335_000);
  assert.equal(allStats.byModel.length, 3);
  assert.equal(allStats.byModel[0].model, 'gpt-5.3-codex');
});

test('Remote /agy/usage + Hub GET /api/usage returns live Codex, Gemini, Claude quotas and local stats', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-usage-e2e-'));
  const token = 'usage-e2e-token-777';
  const remotePort = 18171 + Math.floor(Math.random() * 400);
  const hubPort = 18170 + Math.floor(Math.random() * 400);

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

  await waitForHttp(`http://127.0.0.1:${remotePort}/health`, { Authorization: `Bearer ${token}` });

  // Directly verify remote-node GET /agy/usage endpoint
  const remoteUsageRes = await fetch(`http://127.0.0.1:${remotePort}/agy/usage`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(remoteUsageRes.status, 200);
  const remoteUsage = await remoteUsageRes.json();
  assert.equal(remoteUsage.ok, true);
  assert.equal(remoteUsage.json.command.data.groups.length, 2);

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '127.0.0.1',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'medium',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      // Simulate Ubuntu Hub where only the remote Mac node has Codex + AGY!
      mac: {
        id: 'mac',
        label: 'Mac Remote',
        short: 'MAC',
        os: 'macos',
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

  await hub.engine.nodes.get('mac').ensureReady(5000);
  await hub.engine.agyNodes.get('mac').ensureReady();

  // Run 2 consecutive AGY turns on the same channel to verify cumulative delta tracking E2E!
  await hub.engine.sendToCodex({
    channel: 'usage-check',
    node: 'mac',
    models: ['agy:gemini-2.5-pro', 'agy:claude-opus-4-6'],
    effort: 'medium',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'Quick ping 1 for usage stats',
    wait: true,
  });
  await hub.engine.sendToCodex({
    channel: 'usage-check',
    node: 'mac',
    models: ['agy:gemini-2.5-pro', 'agy:claude-opus-4-6'],
    effort: 'medium',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'Quick ping 2 for cumulative delta check',
    wait: true,
  });

  const apiRes = await fetch(`http://127.0.0.1:${hubPort}/api/usage?refresh=1&range=all&tzOffsetMin=-540`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(apiRes.status, 200);
  const snap = await apiRes.json();

  assert.ok(snap.fetchedAt > 0);
  assert.equal(snap.range, 'all');

  // Codex live quota via remote WS JSON-RPC
  assert.equal(snap.providers.codex.available, true);
  assert.equal(snap.providers.codex.sourceNode, 'mac');
  assert.equal(snap.providers.codex.planType, 'prolite');
  assert.equal(snap.providers.codex.resetCredits, 1);
  assert.equal(snap.providers.codex.windows.length, 2);
  assert.equal(snap.providers.codex.windows[0].id, '5h');
  assert.equal(snap.providers.codex.windows[0].remainingPercent, 76);
  assert.equal(snap.providers.codex.windows[1].id, 'weekly');
  assert.equal(snap.providers.codex.windows[1].remainingPercent, 31);

  // Gemini & Claude live quotas via remote /agy/usage
  assert.equal(snap.providers.gemini.available, true);
  assert.equal(snap.providers.gemini.sourceNode, 'mac');
  assert.equal(snap.providers.gemini.windows[0].remainingPercent, 94);
  assert.equal(snap.providers.gemini.windows[1].remainingPercent, 26);

  assert.equal(snap.providers.claude.available, true);
  assert.equal(snap.providers.claude.sourceNode, 'mac');
  assert.equal(snap.providers.claude.windows[0].remainingPercent, 82);
  assert.equal(snap.providers.claude.windows[1].remainingPercent, 14);

  // Local SQLite stats reflect exact 2-turn cumulative deltas (2 * (1200 + 800 + 45) = 4090, NOT 3x overcount!)
  assert.equal(snap.local.byProvider.gemini.turns, 2);
  assert.equal(snap.local.byProvider.gemini.totalTokens, 4090);
  assert.equal(snap.local.byProvider.gemini.effectiveTokens, 2490);
  assert.equal(snap.local.byProvider.gemini.cachedTokens, 1600);
  assert.equal(snap.local.byProvider.claude.turns, 2);
  assert.equal(snap.local.byProvider.claude.totalTokens, 4090);
  assert.equal(snap.local.byProvider.claude.effectiveTokens, 2490);

  // Live Codex account/rateLimits/updated notification updates cache immediately!
  hub.engine._handleCodexNotification({
    nodeId: 'mac',
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        planType: 'prolite',
        primary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1798322307 },
      },
    },
  });
  assert.equal(hub.engine.usageCache.providers.codex.windows[0].remainingPercent, 45);
});
