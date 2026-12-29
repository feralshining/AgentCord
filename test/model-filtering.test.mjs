import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUnsupportedCodexModel, RETIRED_OR_INTERNAL_CODEX_MODELS } from '../src/codex-client.mjs';
import { buildCheckpointCallout, classifyTurnError } from '../src/commands.mjs';
import { DEFAULT_AGY_MODEL, DEFAULT_CODEX_MODEL } from '../src/config.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');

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
