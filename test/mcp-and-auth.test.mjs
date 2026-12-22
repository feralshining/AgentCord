import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { buildCodexWorkerArgs } from '../src/codex-client.mjs';
import { createHubServer, validateExternalHttpUrl } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MCP_ENTRY = join(__dirname, '..', 'src', 'mcp-stdio.mjs');

test('MCP stdio exposes 6 lightweight tools and talks to Hub cleanly', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-mcp-test-'));
  const hubPort = 15870 + Math.floor(Math.random() * 500);
  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: 'mcp-test-token-abcdef',
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'low',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Test',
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
  await hub.start();
  await hub.engine.nodes.get('mac').ensureReady(5000);

  const mcp = spawn(process.execPath, [MCP_ENTRY, '--client=antigravity'], {
    // This fixture is a regular MCP caller even when the test runner is an AgentCord worker.
    env: { ...process.env, AGENT_CORD_HOME: workDir, AGENT_CORD_PORT: String(hubPort), AGENT_CORD_WORKER: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try {
      mcp.stdin.end();
      mcp.kill('SIGTERM');
    } catch {
      // ignore
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  const responses = new Map();
  let buf = '';
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && responses.has(msg.id)) {
        responses.get(msg.id)(msg);
        responses.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP RPC ${method} timed out`)), 5000);
      responses.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const init = await rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.equal(init.result.serverInfo.name, 'agent-cord');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const tools = await rpc(2, 'tools/list');
  const names = tools.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['cord_approve', 'cord_handoff', 'cord_nodes', 'cord_read', 'cord_send', 'cord_steer']);

  const nodesCall = await rpc(3, 'tools/call', { name: 'cord_nodes', arguments: {} });
  assert.ok(!nodesCall.result.isError);
  assert.match(nodesCall.result.content[0].text, /mac \(Mac Test\): online/);

  const sendCall = await rpc(4, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'mcp-smoke', node: 'mac', message: 'Check via MCP', wait: true },
  });
  assert.ok(!sendCall.result.isError);
  assert.match(sendCall.result.content[0].text, /MockCodex reply to "Check via MCP"/);

  // Verify Antigravity identity was persisted on the message
  const ch = store.getChannel('mcp-smoke');
  const msgs = store.listMessages(ch.id);
  assert.equal(msgs[0].authorKind, 'antigravity');
  assert.equal(msgs[1].authorKind, 'codex');

  // Verify cord_handoff compresses context and hands off to a new channel cleanly via MCP
  const handoffCall = await rpc(5, 'tools/call', {
    name: 'cord_handoff',
    arguments: {
      source_channel: 'mcp-smoke',
      create_new: true,
      new_name: 'mcp-handoff-dest',
      node: 'mac',
      mode: 'ai',
      auto_start: true,
      wait: true,
      instructions: 'Continue via MCP handoff',
    },
  });
  assert.ok(!handoffCall.result.isError, handoffCall.result.content?.[0]?.text);
  assert.match(handoffCall.result.content[0].text, /\[HANDOFF OK\] #mcp-smoke -> #mcp-handoff-dest/);
  assert.match(handoffCall.result.content[0].text, /COMPRESSED_FACT_TOKEN_8842/);
  assert.match(handoffCall.result.content[0].text, /Continue via MCP handoff/);

  // Verify remote setup endpoint serves zero-dependency script
  const setupRes = await fetch(`http://127.0.0.1:${hubPort}/setup/remote-node.mjs`);
  assert.equal(setupRes.status, 200);
  const setupJs = await setupRes.text();
  assert.match(setupJs, /AgentCord Remote Node Bridge/);
});

test('MCP --client=codex persists codex-mcp author and AGENT_CORD_WORKER blocks recursive send', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-codex-mcp-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.10',
      authToken: 'codex-mcp-token',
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
    },
    store,
    writePid: false,
  });
  await hub.start();
  const hubPort = hub.server.address().port;
  await hub.engine.nodes.get('mac').ensureReady(5000);

  const spawnMcp = (extraEnv = {}) => {
    const proc = spawn(process.execPath, [MCP_ENTRY, '--client=codex'], {
      env: { ...process.env, AGENT_CORD_HOME: workDir, AGENT_CORD_PORT: String(hubPort), ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const pending = new Map();
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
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
        const timer = setTimeout(() => reject(new Error(`RPC ${method} timeout`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    return { proc, rpc };
  };

  const caller = spawnMcp({ AGENT_CORD_WORKER: '0' });
  const worker = spawnMcp({ AGENT_CORD_WORKER: '1' });
  t.after(async () => {
    for (const p of [caller.proc, worker.proc]) {
      try {
        p.stdin.end();
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  await caller.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } });
  const note = await caller.rpc(2, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'codex-caller', node: 'mac', message: 'Hello from Codex MCP', note_only: true },
  });
  assert.ok(!note.result.isError);
  const ch = store.getChannel('codex-caller');
  const msgs = store.listMessages(ch.id);
  assert.equal(msgs[0].authorKind, 'codex-mcp');
  assert.equal(msgs[0].authorName, 'Codex');

  await worker.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } });
  const blocked = await worker.rpc(2, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'codex-caller', node: 'mac', message: 'Recursive loop' },
  });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /recursion guard/i);

  const workerNote = await worker.rpc(3, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'codex-caller', node: 'mac', message: 'Safe note', note_only: true },
  });
  assert.ok(!workerNote.result.isError);
});

function rawHttp(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Proxied loopback requests require auth on HTTP & WS and issue Secure cookies over HTTPS', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-auth-test-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const token = 'funnel-secret-token-987654';
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '100.64.0.10',
    authToken: token,
    defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'on-request' },
    nodes: {
      mac: {
        id: 'mac',
        label: 'Mac Auth',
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
  const port = hub.server.address().port;

  // 1. Direct loopback without proxy headers still works
  const direct = await rawHttp(port, { path: '/api/bootstrap', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(direct.status, 200);
  const directPing = await rawHttp(port, { path: '/api/ping', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(JSON.parse(directPing.body).service, 'agent-cord');

  // 2. X-Forwarded-For from Tailscale Funnel must NOT bypass auth even via 127.0.0.1 socket
  const xffApi = await rawHttp(port, {
    path: '/api/bootstrap',
    headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '203.0.113.10' },
  });
  assert.equal(xffApi.status, 401);

  const xffRoot = await rawHttp(port, {
    path: '/',
    headers: { Host: 'example.tail.ts.net', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(xffRoot.status, 401);
  assert.match(xffRoot.body, /method="POST" action="\/auth"/);

  // 3. Non-loopback Host header without X-Forwarded-* must ALSO fail auth
  const hostOnly = await rawHttp(port, {
    path: '/api/bootstrap',
    headers: { Host: 'example.tail.ts.net' },
  });
  assert.equal(hostOnly.status, 401);

  // 4. Proxied /api/ping does not leak pid/service metadata
  const proxiedPing = await rawHttp(port, {
    path: '/api/ping',
    headers: { Host: 'example.tail.ts.net', 'X-Forwarded-For': '203.0.113.10' },
  });
  assert.deepEqual(JSON.parse(proxiedPing.body), { ok: true });

  // 5. Malformed percent-encoded cookie does not crash (returns 401)
  const badCookie = await rawHttp(port, {
    path: '/api/bootstrap',
    headers: { Host: 'example.tail.ts.net', Cookie: 'ac_token=%E0%A4%A; other=%ZZ' },
  });
  assert.equal(badCookie.status, 401);

  // 6. Proxied WebSocket without token is rejected with 401
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Host: 'example.tail.ts.net', 'X-Forwarded-For': '203.0.113.10' },
        });
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('unexpected-response', (_req, res) => reject(new Error(`WS ${res.statusCode}`)));
        ws.once('error', reject);
      }),
    /WS 401/
  );

  // 7. Wrong POST /auth token returns 401 with error banner
  const badLogin = await rawHttp(port, {
    method: 'POST',
    path: '/auth',
    headers: {
      Host: 'example.tail.ts.net',
      'X-Forwarded-Proto': 'https',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'token=wrong-token',
  });
  assert.equal(badLogin.status, 401);
  assert.match(badLogin.body, /올바르지 않습니다/);

  // 8. Valid POST /auth over HTTPS sets HttpOnly + Secure + Max-Age cookie and redirects to /
  const okLogin = await rawHttp(port, {
    method: 'POST',
    path: '/auth',
    headers: {
      Host: 'example.tail.ts.net',
      'X-Forwarded-Proto': 'https',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `token=${encodeURIComponent(token)}`,
  });
  assert.equal(okLogin.status, 303);
  assert.equal(okLogin.headers.location, '/');
  const setCookie = String(okLogin.headers['set-cookie']?.[0] || '');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=2592000/);

  // 9. Valid GET /?token=... also sets Secure cookie and 302 redirects to /
  const queryLogin = await rawHttp(port, {
    path: `/?token=${encodeURIComponent(token)}`,
    headers: { Host: 'example.tail.ts.net', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(queryLogin.status, 302);
  assert.equal(queryLogin.headers.location, '/');
  assert.match(String(queryLogin.headers['set-cookie']?.[0] || ''), /Secure/);

  // 10. Cookie grants access to proxied HTTP & WebSocket
  const cookieHeader = setCookie.split(';')[0];
  const authedApi = await rawHttp(port, {
    path: '/api/bootstrap',
    headers: { Host: 'example.tail.ts.net', 'X-Forwarded-For': '203.0.113.10', Cookie: cookieHeader },
  });
  assert.equal(authedApi.status, 200);

  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Host: 'example.tail.ts.net', 'X-Forwarded-For': '203.0.113.10', Cookie: cookieHeader },
    });
    ws.once('open', () => {
      ws.close();
      resolve();
    });
    ws.once('error', reject);
  });
});

test('buildCodexWorkerArgs disables agent-bridge safely and wires cross-node agent-cord MCP', (t) => {
  const codexHome = mkdtempSync(join(tmpdir(), 'agent-cord-codexhome-'));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));

  // 1. Empty config.toml -> no invalid plugin/mcp disable flags, but cross-node agent-cord is wired
  const emptyArgs = buildCodexWorkerArgs({
    nodeId: 'mac',
    enableCrossNodeMcp: true,
    mcpEntryPath: '/app/src/mcp-stdio.mjs',
    hubPort: 4870,
    codexHome,
  });
  assert.ok(!emptyArgs.some((a) => a.includes('agent-bridge')));
  assert.ok(emptyArgs.includes('mcp_servers.agent-cord.enabled=true'));
  assert.ok(emptyArgs.some((a) => a.includes('--worker-node=mac') && a.includes('--port=4870')));

  // 2. Config with agent-bridge plugin & mcp_servers -> both disabled in worker
  writeFileSync(
    join(codexHome, 'config.toml'),
    `
[plugins."agent-bridge@agent-bridge"]
enabled = true

[mcp_servers.agent-bridge]
command = "node"

[mcp_servers.agent-cord]
command = "node"
`
  );
  const workerArgs = buildCodexWorkerArgs({
    nodeId: 'mac',
    enableCrossNodeMcp: true,
    mcpEntryPath: '/app/src/mcp-stdio.mjs',
    hubPort: 4870,
    codexHome,
  });
  assert.ok(workerArgs.includes('plugins.agent-bridge@agent-bridge.enabled=false'));
  assert.ok(workerArgs.includes('mcp_servers.agent-bridge.enabled=false'));
  assert.ok(workerArgs.includes('mcp_servers.agent-cord.enabled=true'));

  // 3. Non-cross-node worker disables agent-cord when configured
  const blockedArgs = buildCodexWorkerArgs({
    nodeId: 'win',
    enableCrossNodeMcp: false,
    codexHome,
  });
  assert.ok(blockedArgs.includes('plugins.agent-bridge@agent-bridge.enabled=false'));
  assert.ok(blockedArgs.includes('mcp_servers.agent-cord.enabled=false'));
});

test('Cross-node worker (--worker-node=mac) delegates to win while blocking own-node recursion & hijacks', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-crossnode-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.10',
      authToken: 'cross-node-token',
      defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'never' },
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
        win: {
          id: 'win',
          label: 'Windows Desktop',
          short: 'WIN',
          os: 'windows',
          transport: 'stdio',
          codexBin: MOCK_CODEX,
          defaultCwd: workDir,
          enabled: true,
        },
      },
    },
    store,
    writePid: false,
  });
  await hub.start();
  let workerMcp = null;
  t.after(async () => {
    try {
      workerMcp?.stdin.end();
      workerMcp?.kill('SIGTERM');
    } catch {
      // ignore
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  const hubPort = hub.server.address().port;
  await Promise.all([hub.engine.nodes.get('mac').ensureReady(5000), hub.engine.nodes.get('win').ensureReady(5000)]);

  // Pre-create an existing Mac channel that must NEVER be hijacked by a Mac worker
  hub.engine.createChannel({ name: 'mac-owner-room', slug: 'mac-owner-room', nodeId: 'mac', cwd: workDir });

  // Simulate Codex CLI stripping all AGENT_CORD_* env vars and passing only CLI args
  workerMcp = spawn(
    process.execPath,
    [MCP_ENTRY, '--client=codex-worker', '--worker-node=mac', `--port=${hubPort}`, `--home=${workDir}`],
    {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  const pending = new Map();
  let buf = '';
  workerMcp.stdout.setEncoding('utf8');
  workerMcp.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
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
      const timer = setTimeout(() => reject(new Error(`RPC ${method} timeout`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      workerMcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1.0' } });

  // 1. Same-node delegation (mac -> mac) MUST be blocked
  const sameNode = await rpc(2, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'new-mac-loop', node: 'mac', message: 'Loop onto mac' },
  });
  assert.equal(sameNode.result.isError, true);
  assert.match(sameNode.result.content[0].text, /recursion guard/i);

  // 2. Omitted node for brand-new channel MUST be blocked
  const omittedNode = await rpc(3, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'unspecified-node-room', message: 'Implicit mac loop' },
  });
  assert.equal(omittedNode.result.isError, true);
  assert.match(omittedNode.result.content[0].text, /recursion guard/i);

  // 3. Attempting to hijack existing mac channel by passing node="win" MUST be blocked & preserve nodeId=mac
  const hijack = await rpc(4, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'mac-owner-room', node: 'win', message: 'Hijack attempt' },
  });
  assert.equal(hijack.result.isError, true);
  assert.match(hijack.result.content[0].text, /cannot send to or hijack/i);
  assert.equal(store.getChannel('mac-owner-room').nodeId, 'mac');

  // 4. Steering existing mac channel MUST be blocked
  const steerMac = await rpc(5, 'tools/call', {
    name: 'cord_steer',
    arguments: { channel: 'mac-owner-room', action: 'reset_thread' },
  });
  assert.equal(steerMac.result.isError, true);
  assert.match(steerMac.result.content[0].text, /recursion guard/i);

  // 5. Delegating to remote node "win" MUST succeed and record Codex · MAC as sender
  const toWin = await rpc(6, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'imo-win-worker', node: 'win', message: 'Run on Windows', wait: true },
  });
  assert.ok(!toWin.result.isError, toWin.result.content?.[0]?.text);
  assert.match(toWin.result.content[0].text, /MockCodex reply to "Run on Windows"/);
  const winCh = store.getChannel('imo-win-worker');
  assert.equal(winCh.nodeId, 'win');
  const winMsgs = store.listMessages(winCh.id);
  assert.equal(winMsgs[0].authorKind, 'codex-mcp');
  assert.equal(winMsgs[0].authorName, 'Codex · MAC');
  assert.equal(winMsgs[1].authorName, 'Codex · WIN');

  // 6. Follow-up send to existing remote "win" channel works even without repeating node
  const followUp = await rpc(7, 'tools/call', {
    name: 'cord_send',
    arguments: { channel: 'imo-win-worker', message: 'Follow-up on Windows', wait: true },
  });
  assert.ok(!followUp.result.isError, followUp.result.content?.[0]?.text);
  assert.match(followUp.result.content[0].text, /MockCodex reply to "Follow-up on Windows"/);

  // 7. Steering/resetting remote "win" channel is allowed
  const resetWin = await rpc(8, 'tools/call', {
    name: 'cord_steer',
    arguments: { channel: 'imo-win-worker', action: 'reset_thread' },
  });
  assert.ok(!resetWin.result.isError, resetWin.result.content?.[0]?.text);
});

test('Hub normalizes Codex fileChange object kind ({ type, move_path }) without [object Object]', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-filechange-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.10',
      authToken: 'fc-token',
      defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'never' },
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
    },
    store,
    writePid: false,
  });
  await hub.start();
  await hub.engine.nodes.get('mac').ensureReady(5000);
  t.after(async () => {
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  // Simulate Codex app-server fileChange item notification with object kind
  const ch = hub.engine.createChannel({ name: 'fc-test', slug: 'fc-test', nodeId: 'mac', cwd: workDir });
  const msg = store.appendMessage({
    channelId: ch.id,
    authorId: 'codex-mac',
    authorName: 'Codex · MAC',
    authorKind: 'codex',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    content: '',
    status: 'streaming',
    activities: [],
  });
  const turnState = {
    provider: 'codex',
    turnKey: `${ch.id}:gpt-5.3-codex`,
    channelId: ch.id,
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    threadId: 'thr-fc-1',
    turnId: 'turn-fc-1',
    messageId: msg.id,
    startedAt: Date.now(),
    phase: '작업 중...',
    content: '',
    agentItemTexts: new Map(),
    agentItemOrder: [],
    items: new Map(),
    itemOrder: [],
    persistTimer: null,
    resolveDone: () => {},
    settled: false,
  };
  hub.engine.activeTurns.set(turnState.turnKey, turnState);
  hub.engine.threadToTurnKey.set('mac:thr-fc-1', turnState.turnKey);

  hub.engine._handleCodexNotification({
    nodeId: 'mac',
    method: 'item/completed',
    params: {
      threadId: 'thr-fc-1',
      item: {
        id: 'fc-item-1',
        type: 'fileChange',
        status: 'completed',
        changes: [
          { path: '/tmp/foo.ps1', kind: { type: 'update', move_path: '/tmp/bar.ps1' }, diff: '@@ -1 +1 @@\n-old\n+new' },
          { path: '/tmp/added.txt', kind: { type: 'add' }, diff: '+hello' },
        ],
      },
    },
  });

  const saved = hub.engine._snapshotActivities(turnState);
  if (turnState.persistTimer) clearTimeout(turnState.persistTimer);
  hub.engine.activeTurns.delete(turnState.turnKey);
  hub.engine.threadToTurnKey.delete('mac:thr-fc-1');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'fileChange');
  assert.equal(saved[0].changes[0].kind, 'update');
  assert.equal(saved[0].changes[0].movePath, '/tmp/bar.ps1');
  assert.equal(saved[0].changes[1].kind, 'add');
  assert.match(saved[0].changes[0].diff, /\+new/);
});

test('POST /api/open-external validates URLs, compact=1 trims heavy activities, and gzip compresses payloads', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-ext-perf-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const openedUrls = [];
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.10',
      authToken: 'ext-perf-token-1234',
      defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'never' },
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
    },
    store,
    writePid: false,
    openExternal: async (url) => {
      openedUrls.push(url);
      return { ok: true, url };
    },
  });
  await hub.start();
  t.after(async () => {
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  const port = hub.server.address().port;

  // 1. validateExternalHttpUrl allows http/https and rejects unsafe protocols
  assert.equal(validateExternalHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.throws(() => validateExternalHttpUrl('file:///etc/passwd'), /Unsupported URL protocol/);
  assert.throws(() => validateExternalHttpUrl('javascript:alert(1)'), /Unsupported URL protocol/);

  // 2. POST /api/open-external opens valid https URL
  const okOpen = await rawHttp(port, {
    method: 'POST',
    path: '/api/open-external',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/openai' }),
  });
  assert.equal(okOpen.status, 200);
  assert.deepEqual(openedUrls, ['https://github.com/openai']);

  // 3. POST /api/open-external rejects unsafe protocol
  const badOpen = await rawHttp(port, {
    method: 'POST',
    path: '/api/open-external',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'file:///etc/hosts' }),
  });
  assert.equal(badOpen.status, 400);
  assert.equal(openedUrls.length, 1);

  // 4. Compact messages omit heavy command output & file diffs, while /api/messages/:id/activities returns full details
  const ch = hub.engine.createChannel({ name: 'heavy-room', slug: 'heavy-room', nodeId: 'mac', cwd: workDir });
  const bigOutput = 'LOG_LINE\n'.repeat(1000);
  const bigDiff = '+added line\n'.repeat(400);
  const msg = store.appendMessage({
    channelId: ch.id,
    authorId: 'codex-mac',
    authorName: 'Codex · MAC',
    authorKind: 'codex',
    nodeId: 'mac',
    model: 'gpt-5.3-codex',
    content: 'Completed with heavy logs. '.repeat(60),
    status: 'completed',
    activities: [
      { id: 'a1', kind: 'command', command: 'npm test', status: 'completed', exitCode: 0, output: bigOutput },
      { id: 'a2', kind: 'fileChange', status: 'completed', changes: [{ kind: 'update', path: '/tmp/x.js', diff: bigDiff }] },
    ],
  });

  const compactRes = await fetch(`http://127.0.0.1:${port}/api/channels/${ch.id}/messages?limit=40&compact=1`);
  assert.equal(compactRes.status, 200);
  const compactData = await compactRes.json();
  assert.equal(compactData.messages.length, 1);
  assert.equal(compactData.messages[0].activitiesCompacted, true);
  assert.equal(compactData.messages[0].activities[0].output, undefined);
  assert.equal(compactData.messages[0].activities[0].compacted, true);
  assert.equal(compactData.messages[0].activities[1].changes[0].diff, undefined);

  const fullActsRes = await fetch(`http://127.0.0.1:${port}/api/messages/${msg.id}/activities`);
  assert.equal(fullActsRes.status, 200);
  const fullActsData = await fullActsRes.json();
  assert.equal(fullActsData.activities[0].output, bigOutput);
  assert.equal(fullActsData.activities[1].changes[0].diff, bigDiff);

  // 5. Gzip compression activates for payloads >= 1 KB when Accept-Encoding: gzip is sent
  const gzRes = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: `/api/channels/${ch.id}/messages?limit=40`,
        headers: { 'Accept-Encoding': 'gzip' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  const decoded = JSON.parse(gunzipSync(gzRes.raw).toString('utf8'));
  assert.equal(decoded.messages[0].id, msg.id);
  assert.ok(gzRes.raw.length < bigOutput.length / 4);
});

test('remote-node.mjs survives missing AGENT_CORD_CODEX_BIN and stays responsive without crashing', async (t) => {
  const remotePort = 16900 + Math.floor(Math.random() * 400);
  const remoteScript = join(__dirname, '..', 'remote', 'remote-node.mjs');
  const proc = spawn(process.execPath, [remoteScript], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: 'resilience-tok',
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CODEX_BIN: '/nonexistent/codex-updated-away',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  });

  // Wait for /health
  let health = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const res = await fetch(`http://127.0.0.1:${remotePort}/health`, {
        headers: { Authorization: 'Bearer resilience-tok' },
      });
      if (res.ok) {
        health = await res.json();
        break;
      }
    } catch {
      // retry
    }
  }
  assert.ok(health?.ok, 'remote-node /health should respond even when AGENT_CORD_CODEX_BIN points to deleted version');
  assert.notEqual(health.codexBin, '/nonexistent/codex-updated-away');
});

test('Hub serves universal Windows auto-restart installer & supervisor.mjs respawns crashed child', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-win-install-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.10',
      authToken: 'win-install-token',
      defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'never' },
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
        win: {
          id: 'win',
          label: 'Win',
          short: 'WIN',
          os: 'windows',
          transport: 'ws',
          host: '100.64.0.20',
          port: 4871,
          defaultCwd: 'C:\\Users\\test\\Documents',
          enabled: false,
        },
      },
    },
    store,
    writePid: false,
  });
  await hub.start();
  let supProc = null;
  t.after(async () => {
    try {
      supProc?.kill('SIGTERM');
    } catch {
      // ignore
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  const port = hub.server.address().port;

  // 1. Setup endpoints serve supervisor.mjs and install-windows.ps1 cleanly
  const supRes = await fetch(`http://127.0.0.1:${port}/setup/supervisor.mjs`);
  assert.equal(supRes.status, 200);
  const supCode = await supRes.text();
  assert.match(supCode, /AgentCord Remote Node Supervisor/);

  const psRes = await fetch(`http://127.0.0.1:${port}/setup/install-windows.ps1`);
  assert.equal(psRes.status, 200);
  const psCode = await psRes.text();
  assert.match(psCode, /Register-ScheduledTask/);
  assert.match(psCode, /StartupFolderFallback/);

  const setupMeta = await (await fetch(`http://127.0.0.1:${port}/api/remote-setup`)).json();
  assert.match(setupMeta.windowsCommand, /\/setup\/install-windows\.ps1/);

  // 2. Verify supervisor.mjs auto-respawns a crashing remote-node.mjs in isolated temp dir
  writeFileSync(join(workDir, 'supervisor.mjs'), supCode);
  writeFileSync(join(workDir, 'node.env.json'), JSON.stringify({ TEST_FLAG: '1' }));
  const countFile = join(workDir, 'starts.txt');
  writeFileSync(
    join(workDir, 'remote-node.mjs'),
    `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(countFile)}, 'x\\n'); process.exit(1);`
  );
  supProc = spawn(process.execPath, [join(workDir, 'supervisor.mjs')], {
    env: {
      ...process.env,
      AGENT_CORD_SUPERVISOR_RESTART_MS: '100',
      AGENT_CORD_SUPERVISOR_MAX_RESTART_MS: '200',
      AGENT_CORD_SUPERVISOR_HEALTH_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let starts = 0;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const { readFileSync } = await import('node:fs');
      starts = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length;
      if (starts >= 2) break;
    } catch {
      // wait for first spawn
    }
  }
  assert.ok(starts >= 2, `supervisor.mjs should auto-restart crashed remote-node.mjs (observed starts=${starts})`);
});

test('MCP stdio connects via AGENT_CORD_HUB_URL with Bearer auth and linux-hosted Hub defaults local node to linux', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-linux-hub-'));
  const store = new CordStore(join(workDir, 'cord.db'));
  const hub = createHubServer({
    config: {
      version: 1,
      host: '127.0.0.1',
      port: 0,
      tailscaleIp: '100.64.0.30',
      authToken: 'ubuntu-hub-secret-token',
      defaults: { model: 'gpt-5.3-codex', effort: 'low', sandbox: 'workspace-write', approvalPolicy: 'never' },
      nodes: {
        linux: {
          id: 'linux',
          label: 'Ubuntu Hub',
          short: 'LNX',
          os: 'linux',
          transport: 'stdio',
          codexBin: MOCK_CODEX,
          defaultCwd: workDir,
          enabled: true,
        },
      },
    },
    store,
    writePid: false,
  });
  await hub.start();
  let mcp = null;
  t.after(async () => {
    try {
      mcp?.stdin.end();
      mcp?.kill('SIGTERM');
    } catch {
      // ignore
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });
  await hub.engine.nodes.get('linux').ensureReady(5000);
  const hubPort = hub.server.address().port;

  // Verify default general channel used local stdio node 'linux' instead of hardcoded 'mac'
  const defCh = store.getChannel('general');
  assert.equal(defCh.nodeId, 'linux');
  assert.equal(hub.engine._localNodeId(), 'linux');

  // Verify MCP stdio honors --hub-url + --token cleanly
  mcp = spawn(
    process.execPath,
    [MCP_ENTRY, '--client=antigravity', `--hub-url=http://127.0.0.1:${hubPort}`, '--token=ubuntu-hub-secret-token'],
    {
      env: { ...process.env, AGENT_CORD_HOME: workDir, AGENT_CORD_WORKER: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  const pending = new Map();
  let buf = '';
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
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
      const timer = setTimeout(() => reject(new Error(`RPC ${method} timeout`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1.0' } });
  const nodesRes = await rpc(2, 'tools/call', { name: 'cord_nodes', arguments: {} });
  assert.ok(!nodesRes.result.isError);
  assert.match(nodesRes.result.content[0].text, /linux \(Ubuntu Hub\): online/);
});
