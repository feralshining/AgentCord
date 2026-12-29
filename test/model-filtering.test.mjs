import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUnsupportedCodexModel, RETIRED_OR_INTERNAL_CODEX_MODELS } from '../src/codex-client.mjs';
import { buildCheckpointCallout, classifyTurnError } from '../src/commands.mjs';
import { DEFAULT_AGY_MODEL, DEFAULT_CODEX_MODEL, findCodeModeHost, isWindowsAppsPath } from '../src/config.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const REMOTE_NODE = join(__dirname, '..', 'remote', 'remote-node.mjs');

test('isUnsupportedCodexModel excludes retired & internal models while preserving supported models and gpt-reserve', () => {
  for (const retired of [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.3-codex-spark',
    'gpt-daybreak-blue-latest',
    'gpt-daybreak-red-latest',
    'gpt-daybreak-custom',
    'codex-auto-review',
  ]) {
    assert.equal(isUnsupportedCodexModel(retired), true, `expected ${retired} to be filtered out`);
  }

  for (const supported of [
    'gpt-6.3-astra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-luna',
    'gpt-reserve',
  ]) {
    assert.equal(isUnsupportedCodexModel(supported), false, `expected ${supported} to remain available`);
  }

  assert.equal(isUnsupportedCodexModel({ id: 'gpt-6-sol', supportedInApi: false }), true);
  assert.equal(isUnsupportedCodexModel({ id: 'gpt-6-sol', supported_in_api: false }), true);
  assert.equal(isUnsupportedCodexModel({ id: 'gpt-6-sol', deprecated: true }), true);
  assert.equal(isUnsupportedCodexModel({ id: 'gpt-reserve', hidden: true, supportedInApi: true }), false);
});

test('classifyTurnError recognizes Codex and Antigravity unsupported-model errors without retry', () => {
  const codexErr = classifyTurnError({
    message: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
    codexErrorInfo: 'modelNotFound',
  });
  assert.equal(codexErr.category, 'model_unsupported');
  assert.equal(codexErr.code, 'modelNotFound');
  assert.equal(codexErr.retryable, false);

  const callout = buildCheckpointCallout({ errorInfo: codexErr });
  assert.match(callout, /지원 종료·미지원 모델 \(modelNotFound\)/);

  const agyErr = classifyTurnError('invalid model selection (--model "gemini-2.5-pro"): model gemini-2.5-pro is not recognized as a known model');
  assert.equal(agyErr.category, 'model_unsupported');
  assert.equal(agyErr.retryable, false);
});

test('Hub filters retired/internal models from model/list, preserves gpt-reserve, and evicts runtime modelNotFound models', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cord-model-filter-'));
  const prevFlag = process.env.MOCK_INCLUDE_RETIRED_MODELS;
  process.env.MOCK_INCLUDE_RETIRED_MODELS = '1';

  const store = new CordStore(join(dir, 'cord.db'));
  const token = 'model-filter-test-token-123456';
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '127.0.0.1',
    authToken: token,
    defaults: {
      model: DEFAULT_CODEX_MODEL,
      effort: 'low',
      serviceTier: 'default',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Test Mac',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        agyBin: '/nonexistent/agy',
        defaultCwd: dir,
        enabled: true,
      },
    },
  };

  // Before nodes come online, fallback catalog must contain zero retired models and include gpt-reserve + current defaults.
  const hub = createHubServer({ config, store, writePid: false, retryDelaysMs: [20] });
  const fallbackIds = hub.engine.getModelCatalog().map((m) => m.id);
  for (const retired of RETIRED_OR_INTERNAL_CODEX_MODELS) {
    assert.ok(!fallbackIds.includes(retired), `fallback catalog must not include ${retired}`);
  }
  for (const oldFallback of ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5', 'o3', 'agy:gemini-2.5-pro', 'agy:claude-opus-4-6']) {
    assert.ok(!fallbackIds.includes(oldFallback), `fallback catalog must not include legacy ${oldFallback}`);
  }
  assert.ok(fallbackIds.includes(DEFAULT_CODEX_MODEL));
  assert.ok(fallbackIds.includes('gpt-reserve'));
  assert.ok(fallbackIds.includes(DEFAULT_AGY_MODEL));
  assert.ok(fallbackIds.includes('agy:claude-opus-5-5'));

  await hub.start();
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  t.after(async () => {
    if (prevFlag === undefined) delete process.env.MOCK_INCLUDE_RETIRED_MODELS;
    else process.env.MOCK_INCLUDE_RETIRED_MODELS = prevFlag;
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  await hub.engine.nodes.get('mac').ensureReady(5000);
  await hub.engine.refreshNodeModels('mac');

  // 1. Live model/list must exclude retired/internal models while preserving gpt-reserve (hidden: true).
  const modelsRes = await fetch(`${base}/api/models?node=mac&refresh=1`, { headers });
  assert.equal(modelsRes.status, 200);
  const { models } = await modelsRes.json();
  const ids = models.map((m) => m.id);

  assert.ok(ids.includes('gpt-6.3-astra'));
  assert.ok(ids.includes('gpt-6-sol'));
  const reserve = models.find((m) => m.id === 'gpt-reserve');
  assert.ok(reserve, 'gpt-reserve must be preserved');
  assert.equal(reserve.hidden, true);

  for (const banned of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5', 'gpt-daybreak-blue-latest', 'codex-auto-review']) {
    assert.ok(!ids.includes(banned), `live catalog must exclude ${banned}`);
  }

  // 2. Runtime modelNotFound immediately evicts the rejected model from node catalog without retrying.
  const ch = hub.engine.createChannel({ name: 'evict-test', nodeId: 'mac', models: ['gpt-6-sol'], effort: 'low' });
  const sendRes = await fetch(`${base}/api/channels/${ch.id}/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: 'TRIGGER_MODEL_NOT_FOUND check eviction',
      models: ['gpt-6-sol'],
      wait: true,
    }),
  });
  assert.equal(sendRes.status, 200);
  const sendData = await sendRes.json();
  assert.equal(sendData.status, 'failed');
  assert.match(sendData.replyMessage.content, /지원 종료·미지원 모델 \(modelNotFound\)/);

  // Immediately after modelNotFound, gpt-6-sol must be removed from node catalog and stay absent even after refresh.
  const refreshRes = await fetch(`${base}/api/nodes/mac/refresh-models`, { method: 'POST', headers });
  assert.equal(refreshRes.status, 200);
  const refreshed = await refreshRes.json();
  const refreshedIds = refreshed.models.map((m) => m.id);
  assert.ok(!refreshedIds.includes('gpt-6-sol'), 'runtime modelNotFound model must be evicted from catalog');
  assert.ok(refreshedIds.includes('gpt-6.3-astra'));
  assert.ok(refreshedIds.includes('gpt-reserve'));
});

test('findCodeModeHost locates sibling, macOS bundle, and npm vendor hosts and identifies WindowsApps paths', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-cord-host-lookup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Sibling layout (Windows %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe)
  const winDir = join(root, 'win-bin');
  mkdirSync(winDir, { recursive: true });
  const winCodex = join(winDir, 'codex.exe');
  const winHost = join(winDir, 'codex-code-mode-host.exe');
  writeFileSync(winCodex, '');
  assert.equal(findCodeModeHost(winCodex, 'win32'), null);
  writeFileSync(winHost, '');
  assert.equal(findCodeModeHost(winCodex, 'win32'), winHost);

  // 2. macOS ChatGPT.app nested layout (CodexCLI.app/Contents/MacOS/codex -> ../../../bin/codex-code-mode-host)
  const macCodexDir = join(root, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS');
  const macBinDir = join(root, 'codex-cli', 'bin');
  mkdirSync(macCodexDir, { recursive: true });
  mkdirSync(macBinDir, { recursive: true });
  const macCodex = join(macCodexDir, 'codex');
  const macHost = join(macBinDir, 'codex-code-mode-host');
  writeFileSync(macCodex, '');
  writeFileSync(macHost, '');
  assert.equal(findCodeModeHost(macCodex, 'darwin'), macHost);

  // 3. npm @openai/codex/bin/codex.js -> @openai/codex-linux-x64/vendor/<triple>/bin/codex-code-mode-host
  const npmCodexDir = join(root, 'node_modules', '@openai', 'codex', 'bin');
  const npmVendorBin = join(root, 'node_modules', '@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin');
  mkdirSync(npmCodexDir, { recursive: true });
  mkdirSync(npmVendorBin, { recursive: true });
  const npmCodex = join(npmCodexDir, 'codex.js');
  const npmHost = join(npmVendorBin, 'codex-code-mode-host');
  writeFileSync(npmCodex, '');
  writeFileSync(npmHost, '');
  assert.equal(findCodeModeHost(npmCodex, 'linux'), npmHost);

  // 4. MSIX WindowsApps detection
  assert.equal(isWindowsAppsPath('C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'), true);
  assert.equal(isWindowsAppsPath('C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\abc123\\codex.exe'), false);
});

test('remote-node.mjs /health reports codeModeHostExists and Hub POST /api/nodes/:id/restart-codex recycles cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cord-restart-codex-'));
  const token = 'restart-codex-token-123456';
  const remotePort = 16910 + Math.floor(Math.random() * 200);

  const remoteProc = spawn(process.execPath, [REMOTE_NODE], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_CWD: dir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try {
      remoteProc.kill('SIGTERM');
      await new Promise((r) => {
        if (remoteProc.exitCode !== null) return r();
        remoteProc.once('exit', r);
        setTimeout(() => { try { remoteProc.kill('SIGKILL'); } catch {} r(); }, 1000).unref();
      });
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${remotePort}/health`, { headers: authHeaders, signal: AbortSignal.timeout(600) });
      if (r.ok) {
        health = await r.json();
        break;
      }
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(health?.ok, 'remote-node /health should respond');
  assert.equal(health.codexBinExists, true);
  assert.equal(typeof health.codeModeHostExists, 'boolean');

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
        label: 'Remote Win',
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
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  await hub.engine.nodes.get('win').ensureReady(5000);

  // Call Hub API POST /api/nodes/win/restart-codex -> recycles remote app-server and Hub auto-reconnects
  const restartRes = await fetch(`${base}/api/nodes/win/restart-codex`, { method: 'POST', headers: authHeaders });
  assert.equal(restartRes.status, 200);
  const restartData = await restartRes.json();
  assert.equal(restartData.ok, true);
  assert.equal(restartData.codexBinExists, true);

  // Wait for Hub WS client to reconnect cleanly and run a turn
  await new Promise((r) => setTimeout(r, 250));
  await hub.engine.nodes.get('win').ensureReady(8000);
  const ch = hub.engine.createChannel({ name: 'after-restart', nodeId: 'win', models: ['gpt-5.3-codex'], effort: 'low' });
  const sendRes = await fetch(`${base}/api/channels/${ch.id}/send`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ message: 'hello after codex restart', wait: true }),
  });
  assert.equal(sendRes.status, 200);
  const sendData = await sendRes.json();
  assert.equal(sendData.status, 'completed');
  assert.match(sendData.replyMessage.content, /hello after codex restart/);
});
