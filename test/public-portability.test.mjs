import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startDemoHub } from '../scripts/demo.mjs';
import { DEFAULT_CODEX_MODEL, defaultConfig, detectLocalNodeId } from '../src/config.mjs';
import { buildMcpSnippets } from '../src/mcp-snippets.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const MCP_ENTRY = join(REPO_ROOT, 'src', 'mcp-stdio.mjs');
const MCP_CONFIG_SCRIPT = join(REPO_ROOT, 'scripts', 'mcp-config.mjs');

test('defaultConfig auto-detects local OS node and keeps remote nodes disabled with empty host', () => {
  assert.equal(detectLocalNodeId('darwin'), 'mac');
  assert.equal(detectLocalNodeId('win32'), 'win');
  assert.equal(detectLocalNodeId('linux'), 'linux');

  for (const [platform, expectedLocal] of [
    ['darwin', 'mac'],
    ['win32', 'win'],
    ['linux', 'linux'],
  ]) {
    const cfg = defaultConfig(platform);
    assert.equal(cfg.defaults.model, DEFAULT_CODEX_MODEL);
    assert.ok(cfg.authToken && cfg.authToken.length >= 32);

    const enabledNodes = Object.values(cfg.nodes).filter((n) => n.enabled);
    assert.equal(enabledNodes.length, 1, `only local node should be enabled on ${platform}`);
    assert.equal(enabledNodes[0].id, expectedLocal);
    assert.equal(enabledNodes[0].transport, 'stdio');

    for (const remote of Object.values(cfg.nodes).filter((n) => n.id !== expectedLocal)) {
      assert.equal(remote.enabled, false);
      assert.equal(remote.transport, 'ws');
      assert.equal(remote.host, '');
    }
  }
});

test('buildMcpSnippets and scripts/mcp-config.mjs generate valid snippets for all major MCP clients', () => {
  const snippets = buildMcpSnippets({ demo: true, repoSlug: 'example/agent-cord' });
  for (const key of ['claudeDesktop', 'cursor', 'antigravity', 'mixdog', 'npxDemo']) {
    const parsed = JSON.parse(snippets[key]);
    assert.ok(parsed.mcpServers);
  }
  assert.match(snippets.claudeCode, /claude mcp add agent-cord/);
  assert.match(snippets.codexCli, /\[mcp_servers\.agent-cord\]/);
  assert.match(snippets.npxDemo, /github:example\/agent-cord/);

  const cliOut = execFileSync(process.execPath, [MCP_CONFIG_SCRIPT, '--demo', '--json'], { encoding: 'utf8' });
  const cliJson = JSON.parse(cliOut);
  assert.ok(cliJson.claudeDesktop.includes('--demo'));
});

test('Demo Hub (npm run demo) boots isolated DB + mock providers and serves live 3-provider usage', async (t) => {
  const demo = await startDemoHub({ port: 0, token: 'demo-smoke-token', quiet: true });
  t.after(async () => {
    await demo.cleanup();
  });

  const headers = { Authorization: `Bearer ${demo.token}` };
  const base = `http://127.0.0.1:${demo.port}`;

  const bootRes = await fetch(`${base}/api/bootstrap`, { headers });
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  const slugs = boot.channels.map((c) => c.slug);
  assert.ok(slugs.includes('multi-model-arena'));
  assert.ok(slugs.includes('goal-autonomy'));
  assert.ok(slugs.includes('context-handoff'));

  const usageRes = await fetch(`${base}/api/usage?refresh=1&range=all`, { headers });
  assert.equal(usageRes.status, 200);
  const usage = await usageRes.json();
  assert.equal(usage.providers.codex.available, true);
  assert.equal(usage.providers.gemini.available, true);
  assert.equal(usage.providers.claude.available, true);
  assert.ok(usage.local.totals.turns >= 4);
  assert.ok(usage.local.byProvider.codex.totalTokens > 0);
  assert.ok(usage.local.byProvider.gemini.totalTokens > 0);
  assert.ok(usage.local.byProvider.claude.totalTokens > 0);
});

test('src/mcp-stdio.mjs --demo spawns demo hub, exposes 6 MCP tools, and executes cord_nodes', async (t) => {
  const demoPort = 18600 + Math.floor(Math.random() * 350);
  const child = spawn(
    process.execPath,
    [MCP_ENTRY, '--demo', `--port=${demoPort}`, '--client=claude'],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    }
  );

  t.after(async () => {
    try {
      child.stdin.end();
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 1500).unref();
    });
  });

  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout for ${method}`));
      }, 15_000);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const initRes = await rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.ok(initRes.result?.serverInfo?.name);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const listRes = await rpc(2, 'tools/list', {});
  const toolNames = (listRes.result?.tools || []).map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    'cord_approve',
    'cord_handoff',
    'cord_nodes',
    'cord_read',
    'cord_send',
    'cord_steer',
  ]);

  const nodesRes = await rpc(3, 'tools/call', { name: 'cord_nodes', arguments: {} });
  assert.notEqual(nodesRes.result?.isError, true);
  const textOut = (nodesRes.result?.content || []).map((c) => c.text || '').join('\n');
  assert.match(textOut, /gpt-5\.3-codex/);
  assert.match(textOut, /agy:gemini-2\.5-pro/);
});
