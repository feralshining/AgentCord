import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAgyModelsOutput, resolveAgyModelSlug } from '../src/antigravity-client.mjs';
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

test('parseAgyModelsOutput & resolveAgyModelSlug group efforts and clamp accurately', () => {
  const sample =
    '\r⠋ Fetching...\r' +
    'gemini-2.5-pro-low              Gemini 2.5 Pro (Low)\n' +
    'gemini-2.5-pro-xhigh            Gemini 2.5 Pro (XHigh)\n' +
    'claude-opus-4-6-high           Claude Opus 4.6 (High)\n' +
    'gemini-pro-orchestrator   Orchestrator\n';

  const parsed = parseAgyModelsOutput(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].id, 'agy:gemini-2.5-pro');
  assert.equal(parsed[0].displayName, 'Gemini 2.5 Pro');
  assert.equal(parsed[1].id, 'agy:claude-opus-4-6');
  assert.equal(parsed[2].id, 'agy:gemini-pro-orchestrator');

  assert.equal(resolveAgyModelSlug('agy:gemini-2.5-pro', 'persistent', parsed).slug, 'gemini-2.5-pro-xhigh');
  assert.equal(resolveAgyModelSlug('agy:claude-opus-4-6', 'xhigh', parsed).slug, 'claude-opus-4-6-high');
  assert.equal(resolveAgyModelSlug('agy:gemini-pro-orchestrator', 'high', parsed).slug, 'gemini-pro-orchestrator');
});

test('Cross-provider parallel (Codex + AGY Gemini + AGY Claude) locally and remotely via remote-node.mjs', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-agy-'));
  const token = 'agy-remote-test-token-999';
  const remotePort = 17871 + Math.floor(Math.random() * 400);
  const hubPort = 17870 + Math.floor(Math.random() * 400);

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
  const health = await fetch(`http://127.0.0.1:${remotePort}/health`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  assert.equal(health.agyAvailable, true);

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'high',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac',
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

  await hub.engine.nodes.get('mac').ensureReady(5000);
  await hub.engine.agyNodes.get('mac').ensureReady();
  await hub.engine.nodes.get('linux').ensureReady(5000);
  await hub.engine.agyNodes.get('linux').ensureReady();

  // 1. Local 3-way parallel across Codex (GPT) + AGY (Gemini 2.5 Pro) + AGY (Claude Opus 4.6)
  const localTri = await hub.engine.sendToCodex({
    channel: 'tri-arena',
    node: 'mac',
    models: ['gpt-5.3-codex', 'agy:gemini-2.5-pro', 'agy:claude-opus-4-6'],
    effort: 'xhigh',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'Evaluate caching strategy',
    wait: true,
  });

  assert.equal(localTri.status, 'completed');
  assert.equal(localTri.replies.length, 3);
  assert.ok(localTri.batchId);

  const byModel = new Map(localTri.replies.map((r) => [r.model, r]));
  assert.match(byModel.get('gpt-5.3-codex').content, /\[gpt-5\.3-codex\|effort=xhigh\]/);
  assert.match(byModel.get('agy:gemini-2.5-pro').content, /\[AGY:gemini-2.5-pro-xhigh\|turn=1\]/);
  // claude-opus-4-6 max supported effort is high -> clamped from xhigh to high!
  assert.match(byModel.get('agy:claude-opus-4-6').content, /\[AGY:claude-opus-4-6-high\|turn=1\]/);
  assert.equal(byModel.get('agy:gemini-2.5-pro').summary.commands.length, 1);

  // 2. Follow-up turn verifies warm persistent AGY worker reuse (turn=2!)
  const secondTurn = await hub.engine.sendToCodex({
    channel: 'tri-arena',
    node: 'mac',
    models: ['agy:gemini-2.5-pro'],
    effort: 'xhigh',
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'Follow-up question',
    wait: true,
  });
  assert.match(secondTurn.content, /\[AGY:gemini-2.5-pro-xhigh\|turn=2\]/);

  // 3. Remote Windows/Linux node AGY + Codex parallel fan-out via remote-node.mjs /agy/ws!
  const remoteDuo = await hub.engine.sendToCodex({
    channel: 'remote-duo',
    node: 'linux',
    models: ['gpt-5.3-codex', 'agy:gemini-2.5-flash'],
    effort: 'medium',
    authorKind: 'claude',
    authorName: 'Claude Desktop',
    message: 'Check remote node',
    wait: true,
  });
  assert.equal(remoteDuo.status, 'completed');
  assert.equal(remoteDuo.replies.length, 2);
  const remoteMap = new Map(remoteDuo.replies.map((r) => [r.model, r]));
  assert.match(remoteMap.get('gpt-5.3-codex').content, /Check remote node/);
  assert.match(remoteMap.get('agy:gemini-2.5-flash').content, /\[AGY:gemini-2.5-flash-medium\|turn=1\]/);
});
