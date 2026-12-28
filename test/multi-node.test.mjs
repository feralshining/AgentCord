import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  defaultConfig,
  loadConfig,
  normalizeNodeMeta,
  normalizeNodeTags,
  validateNodeId,
} from '../src/config.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MOCK_AGY = join(__dirname, 'mock-agy.mjs');
const REMOTE_NODE = join(__dirname, '..', 'remote', 'remote-node.mjs');
const MCP_ENTRY = join(__dirname, '..', 'src', 'mcp-stdio.mjs');

async function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      proc.kill('SIGTERM');
    }
    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve();
      proc.once('exit', resolve);
      setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 1000).unref();
    });
  } catch {
    // ignore
  }
}

async function waitForHttp(url, headers = {}, tries = 50) {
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

async function waitForEvent(events, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

test('validateNodeId, normalizeNodeTags, normalizeNodeMeta, and legacy config backward compatibility', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-multinode-cfg-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // Valid node IDs
  assert.equal(validateNodeId('mac'), 'mac');
  assert.equal(validateNodeId('win-worker-2'), 'win-worker-2');
  assert.equal(validateNodeId('gpu_01'), 'gpu_01');
  assert.equal(validateNodeId('a'), 'a');
  assert.equal(validateNodeId('a'.repeat(32)), 'a'.repeat(32));

  // Invalid node IDs
  for (const bad of ['', '   ', 'Win-Upper', 'has space', '-leading-dash', '_leading_under', 'bad.dot', 'all', 'a'.repeat(33), null, 123]) {
    assert.throws(() => validateNodeId(bad), /Invalid node ID|reserved|must be a string/);
  }

  // Tags & meta normalization
  assert.deepEqual(normalizeNodeTags([' gpu ', 'build', 'gpu', '', '  ', 'staging']), ['gpu', 'build', 'staging']);
  assert.deepEqual(normalizeNodeTags('alpha, beta , alpha, '), ['alpha', 'beta']);
  assert.deepEqual(normalizeNodeTags(null), []);

  const meta = normalizeNodeMeta({
    ' region ': ' ap-northeast ',
    rack: 42,
    empty: '   ',
    skipNull: null,
    constructor: 'evil',
    prototype: 'evil',
  });
  assert.deepEqual(meta, { region: 'ap-northeast', rack: '42' });
  assert.equal(Object.prototype.hasOwnProperty.call(meta, 'constructor'), false);

  // Default config includes publicBaseUrl and generic tags/meta
  const def = defaultConfig('darwin');
  assert.equal(def.publicBaseUrl, '');
  assert.deepEqual(def.nodes.mac.tags, []);
  assert.deepEqual(def.nodes.mac.meta, {});
  assert.deepEqual(def.nodes.win.tags, []);
  assert.deepEqual(def.nodes.linux.meta, {});

  // Legacy config.json without publicBaseUrl/tags/meta loads cleanly and preserves custom nodes
  const legacyPath = join(workDir, 'legacy-config.json');
  writeFileSync(
    legacyPath,
    JSON.stringify(
      {
        version: 1,
        host: '127.0.0.1',
        port: 4870,
        tailscaleIp: '100.64.0.10',
        authToken: 'legacy-token-1234567890abcdef',
        nodes: {
          mac: {
            id: 'mac',
            label: 'Legacy Mac',
            short: 'MAC',
            os: 'macos',
            transport: 'stdio',
            defaultCwd: '/Users/dev',
            enabled: true,
          },
          win: {
            id: 'win',
            label: 'Legacy Win',
            short: 'WIN',
            os: 'windows',
            transport: 'ws',
            host: '100.64.0.20',
            port: 4871,
            defaultCwd: 'C:\\Work',
            enabled: true,
          },
          linux: {
            id: 'linux',
            label: 'Legacy Linux',
            short: 'LNX',
            os: 'linux',
            transport: 'ws',
            host: '',
            port: 4871,
            defaultCwd: '/home/dev',
            enabled: false,
          },
          'build-arm64': {
            label: 'ARM64 Builder',
            os: 'linux',
            host: '100.64.0.30',
            port: 4875,
            tags: ['arm64', 'ci', 'arm64'],
            meta: { zone: 'eu-west', tier: 'spot' },
          },
        },
      },
      null,
      2
    )
  );

  const loaded = loadConfig(legacyPath);
  assert.equal(loaded.publicBaseUrl, '');
  assert.equal(loaded.nodes.mac.os, 'macos');
  assert.deepEqual(loaded.nodes.mac.tags, []);
  assert.deepEqual(loaded.nodes.mac.meta, {});
  assert.equal(loaded.nodes.win.host, '100.64.0.20');
  assert.equal(loaded.nodes.linux.enabled, false);
  assert.equal(loaded.nodes['build-arm64'].id, 'build-arm64');
  assert.equal(loaded.nodes['build-arm64'].short, 'BUIL');
  assert.equal(loaded.nodes['build-arm64'].transport, 'ws');
  assert.deepEqual(loaded.nodes['build-arm64'].tags, ['arm64', 'ci']);
  assert.deepEqual(loaded.nodes['build-arm64'].meta, { zone: 'eu-west', tier: 'spot' });
});

test('Dynamic multi-node CRUD, config publicBaseUrl, remote-setup, live execution & MCP on custom node ID', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-multinode-e2e-'));
  const configPath = join(workDir, 'config.json');
  const token = 'multinode-secret-token-123456';
  const remotePort = 16871 + Math.floor(Math.random() * 400);

  // Start a zero-dep remote-node.mjs wrapping mock-codex & mock-agy for our custom node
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
    await killProcessTree(remoteProc);
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // ignore lingering lock on temp dir
    }
  });

  await waitForHttp(`http://127.0.0.1:${remotePort}/health`, { Authorization: `Bearer ${token}` });

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '100.64.0.10',
    publicBaseUrl: '',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'low',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Hub',
        short: 'MAC',
        os: 'macos',
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        agyBin: MOCK_AGY,
        defaultCwd: workDir,
        enabled: true,
        tags: ['hub'],
        meta: { role: 'primary' },
      },
    },
  };

  const hub = createHubServer({ config, store, writePid: false, configPath });
  await hub.start();
  const hubPort = hub.server.address().port;
  const base = `http://127.0.0.1:${hubPort}`;
  await hub.engine.nodes.get('mac').ensureReady(8000);

  // Connect UI WebSocket to observe node:added, node:removed, config:update events
  const uiEvents = [];
  const uiWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws`);
  await new Promise((resolve, reject) => {
    uiWs.once('open', resolve);
    uiWs.once('error', reject);
  });
  uiWs.on('message', (buf) => {
    uiEvents.push(JSON.parse(buf.toString('utf8')));
  });

  let mcpProc = null;
  t.after(async () => {
    try {
      mcpProc?.stdin.end();
      mcpProc?.kill('SIGTERM');
    } catch {
      // ignore
    }
    uiWs.terminate();
    await hub.stop();
  });

  // 1. Reject invalid node IDs and duplicate IDs via POST /api/nodes
  const badIdRes = await fetch(`${base}/api/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'Invalid ID!', os: 'windows' }),
  });
  assert.equal(badIdRes.status, 400);

  const dupMacRes = await fetch(`${base}/api/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'mac', os: 'macos' }),
  });
  assert.equal(dupMacRes.status, 400);

  // 2. Create custom node `win-worker-2` pointing to our live remote-node.mjs
  const createRes = await fetch(`${base}/api/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'win-worker-2',
      label: 'Windows Worker 2',
      short: 'win2',
      os: 'windows',
      host: '127.0.0.1',
      port: remotePort,
      defaultCwd: workDir,
      enabled: true,
      tags: ['gpu', 'build', 'gpu'],
      meta: { region: 'kr-seoul', rack: 'b2' },
    }),
  });
  assert.equal(createRes.status, 201);
  const { node: createdNode } = await createRes.json();
  assert.equal(createdNode.id, 'win-worker-2');
  assert.equal(createdNode.short, 'WIN2');
  assert.equal(createdNode.os, 'windows');
  assert.equal(createdNode.transport, 'ws');
  assert.deepEqual(createdNode.tags, ['gpu', 'build']);
  assert.deepEqual(createdNode.meta, { region: 'kr-seoul', rack: 'b2' });

  const addedEv = await waitForEvent(uiEvents, (e) => e.type === 'node:added' && e.data?.id === 'win-worker-2');
  assert.ok(addedEv, 'expected node:added WS event');

  // Wait for custom remote node to connect and reach online
  await hub.engine.nodes.get('win-worker-2').ensureReady(8000);

  // Verify duplicate create is rejected
  const dupCustomRes = await fetch(`${base}/api/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'win-worker-2', os: 'windows' }),
  });
  assert.equal(dupCustomRes.status, 400);

  // 3. PATCH /api/nodes/win-worker-2 updates metadata, tags, short, label and persists to config.json
  const patchRes = await fetch(`${base}/api/nodes/win-worker-2`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'Windows Worker 2 Updated',
      short: 'W2',
      tags: ['gpu', 'ci', 'windows-box'],
      meta: { region: 'kr-seoul', pool: 'fast' },
    }),
  });
  assert.equal(patchRes.status, 200);
  const { node: patchedNode } = await patchRes.json();
  assert.equal(patchedNode.label, 'Windows Worker 2 Updated');
  assert.equal(patchedNode.short, 'W2');
  assert.deepEqual(patchedNode.tags, ['gpu', 'ci', 'windows-box']);
  assert.deepEqual(patchedNode.meta, { region: 'kr-seoul', pool: 'fast' });

  // Verify persistence across config reload
  const reloaded1 = loadConfig(configPath);
  assert.equal(reloaded1.nodes['win-worker-2'].label, 'Windows Worker 2 Updated');
  assert.equal(reloaded1.nodes['win-worker-2'].short, 'W2');
  assert.deepEqual(reloaded1.nodes['win-worker-2'].tags, ['gpu', 'ci', 'windows-box']);
  assert.deepEqual(reloaded1.nodes['win-worker-2'].meta, { region: 'kr-seoul', pool: 'fast' });

  // 4. PATCH /api/config (publicBaseUrl) + GET /api/remote-setup?nodeId=win-worker-2
  const badUrlRes = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicBaseUrl: 'javascript:alert(1)' }),
  });
  assert.equal(badUrlRes.status, 400);

  const cfgPatchRes = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicBaseUrl: 'https://cord.example.com/' }),
  });
  assert.equal(cfgPatchRes.status, 200);
  const { config: updatedCfg } = await cfgPatchRes.json();
  assert.equal(updatedCfg.publicBaseUrl, 'https://cord.example.com');

  const cfgEv = await waitForEvent(uiEvents, (e) => e.type === 'config:update' && e.data?.publicBaseUrl === 'https://cord.example.com');
  assert.ok(cfgEv, 'expected config:update WS event');

  const reloaded2 = loadConfig(configPath);
  assert.equal(reloaded2.publicBaseUrl, 'https://cord.example.com');

  const setupRes = await fetch(`${base}/api/remote-setup?nodeId=win-worker-2`);
  assert.equal(setupRes.status, 200);
  const setupInfo = await setupRes.json();
  assert.equal(setupInfo.publicBaseUrl, 'https://cord.example.com');
  assert.equal(setupInfo.baseUrl, 'https://cord.example.com');
  assert.equal(setupInfo.nodeId, 'win-worker-2');
  assert.equal(setupInfo.os, 'windows');
  assert.match(setupInfo.tailscaleUiUrl, /^https:\/\/cord\.example\.com\/\?token=/);
  assert.match(setupInfo.windowsCommand, /-HubUrl "https:\/\/cord\.example\.com"/);
  assert.match(setupInfo.windowsCommand, new RegExp(`-Bind "127\\.0\\.0\\.1" -Port ${remotePort}`));
  assert.match(setupInfo.linuxCommand, new RegExp(`AGENT_CORD_BIND="127\\.0\\.0\\.1" AGENT_CORD_PORT="${remotePort}"`));
  assert.equal(setupInfo.command, setupInfo.windowsCommand);

  const unknownSetupRes = await fetch(`${base}/api/remote-setup?nodeId=no-such-node`);
  assert.equal(unknownSetupRes.status, 404);

  // Clear publicBaseUrl back to empty and verify fallback
  const clearCfgRes = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicBaseUrl: '' }),
  });
  assert.equal(clearCfgRes.status, 200);
  const setupFallback = await (await fetch(`${base}/api/remote-setup`)).json();
  assert.equal(setupFallback.publicBaseUrl, '');
  assert.equal(setupFallback.baseUrl, `http://100.64.0.10:${config.port}`);

  // 5. Verify developer instructions dynamically list win-worker-2
  const macCh = hub.engine.createChannel({ name: 'mac-hub-room', slug: 'mac-hub-room', nodeId: 'mac', cwd: workDir });
  const devInstr = hub.engine._buildDeveloperInstructions(macCh, hub.config.nodes.mac);
  assert.match(devInstr, /"win-worker-2"/);
  assert.doesNotMatch(devInstr, /node="win"\|"linux"/);

  // 6. Create a channel and execute a turn on custom node `win-worker-2` via Hub API
  const chCreateRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'custom-worker-room', nodeId: 'win-worker-2', cwd: workDir }),
  });
  assert.equal(chCreateRes.status, 201);
  const { channel: customCh } = await chCreateRes.json();
  assert.equal(customCh.nodeId, 'win-worker-2');

  const apiSendRes = await fetch(`${base}/api/channels/${encodeURIComponent(customCh.id)}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Hello custom node via API', wait: true }),
  });
  assert.equal(apiSendRes.status, 200);
  const apiSendData = await apiSendRes.json();
  assert.equal(apiSendData.status, 'completed');
  assert.match(apiSendData.content, /MockCodex reply to "Hello custom node via API"/);

  // 7. Verify MCP server exposes dynamic schemas (no hardcoded enum) and works with custom node ID
  mcpProc = spawn(process.execPath, [MCP_ENTRY, '--client=claude', `--port=${hubPort}`, `--home=${workDir}`], {
    env: { ...process.env, AGENT_CORD_HOME: workDir, AGENT_CORD_PORT: String(hubPort), AGENT_CORD_TOKEN: token, AGENT_CORD_WORKER: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let mcpBuf = '';
  mcpProc.stdout.setEncoding('utf8');
  mcpProc.stdout.on('data', (chunk) => {
    mcpBuf += chunk;
    let idx;
    while ((idx = mcpBuf.indexOf('\n')) !== -1) {
      const line = mcpBuf.slice(0, idx).trim();
      mcpBuf = mcpBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP RPC ${method} timed out`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  await rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'multi-node-test', version: '1.0.0' },
  });
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const toolsRes = await rpc(2, 'tools/list');
  const byName = Object.fromEntries(toolsRes.result.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.cord_send.inputSchema.properties.node.enum, undefined);
  assert.equal(byName.cord_read.inputSchema.properties.node.enum, undefined);
  assert.equal(byName.cord_nodes.inputSchema.properties.reconnect.enum, undefined);
  assert.equal(byName.cord_handoff.inputSchema.properties.node.enum, undefined);

  const nodesMcp = await rpc(3, 'tools/call', { name: 'cord_nodes', arguments: {} });
  assert.ok(!nodesMcp.result.isError);
  const nodesText = nodesMcp.result.content[0].text;
  assert.match(nodesText, /win-worker-2 \(Windows Worker 2 Updated\): online/);
  assert.match(nodesText, /os=windows/);
  assert.match(nodesText, /tags=\[gpu, ci, windows-box\]/);
  assert.match(nodesText, /meta=\{region=kr-seoul, pool=fast\}/);

  const sendMcp = await rpc(4, 'tools/call', {
    name: 'cord_send',
    arguments: {
      channel: 'mcp-custom-worker',
      node: 'win-worker-2',
      cwd: workDir,
      message: 'Hello custom node via MCP',
      wait: true,
    },
  });
  assert.ok(!sendMcp.result.isError, sendMcp.result.content?.[0]?.text);
  assert.match(sendMcp.result.content[0].text, /MockCodex reply to "Hello custom node via MCP"/);
  assert.equal(store.getChannel('mcp-custom-worker').nodeId, 'win-worker-2');

  // 8. DELETE /api/nodes/:id validation & success
  // Reject deleting local stdio node
  const delLocalRes = await fetch(`${base}/api/nodes/mac`, { method: 'DELETE' });
  assert.equal(delLocalRes.status, 400);

  // Reject deleting unknown node
  const delUnknownRes = await fetch(`${base}/api/nodes/does-not-exist`, { method: 'DELETE' });
  assert.equal(delUnknownRes.status, 400);

  // Reject deleting node while a turn is active on it
  const pendingTurn = hub.engine.sendToCodex({
    channel: customCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'WAIT_FOR_STEER hold open for delete check',
    wait: true,
  });
  for (let i = 0; i < 40; i++) {
    if (hub.engine._getChannelActiveTurns(customCh.id).some((turn) => Boolean(turn.turnId))) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const delBusyRes = await fetch(`${base}/api/nodes/win-worker-2`, { method: 'DELETE' });
  assert.equal(delBusyRes.status, 400);
  await hub.engine.steerTurn({
    channelId: customCh.id,
    authorKind: 'owner',
    authorName: 'Owner',
    message: 'finish now',
  });
  await pendingTurn;

  // Now delete idle remote node cleanly
  const delOkRes = await fetch(`${base}/api/nodes/win-worker-2`, { method: 'DELETE' });
  assert.equal(delOkRes.status, 200);
  const delData = await delOkRes.json();
  assert.deepEqual(delData, { ok: true, id: 'win-worker-2' });

  const removedEv = await waitForEvent(uiEvents, (e) => e.type === 'node:removed' && e.data?.id === 'win-worker-2');
  assert.ok(removedEv, 'expected node:removed WS event');
  assert.equal(hub.engine.nodes.has('win-worker-2'), false);
  assert.equal(hub.engine.agyNodes.has('win-worker-2'), false);

  // Confirm deletion persisted to config.json
  const reloaded3 = loadConfig(configPath);
  assert.equal(reloaded3.nodes['win-worker-2'], undefined);
  assert.ok(reloaded3.nodes.mac);
});
