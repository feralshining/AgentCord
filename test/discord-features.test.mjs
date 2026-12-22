import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
test('Discord HTTP and WS actions, reply context and ephemeral routing', { timeout: 15000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-discord-'));
  const hubPort = 0;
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
  const host = '127.0.0.1:' + hub.server.address().port;
  const socket = new WebSocket('ws://' + host + '/ws?token=' + config.authToken);
  const events = [];
  socket.on('message', (raw) => events.push(JSON.parse(raw)));
  await once(socket, 'open');
  const request = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch('http://' + host + '/api/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + config.authToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const { channel, message } = await request('send', {
    channel: 'discord',
    node: 'mac',
    message: 'context-123',
    noteOnly: true,
  });
  const base = 'channels/' + channel.id;
  const action = 'messages/' + message.id;
  const target = 'gpt-5.2-codex';
  const turn = await request(base + '/send', {
    models: [target],
    ephemeralModels: true,
    replyToId: message.id,
    message: 'question',
    wait: true,
  });
  assert.deepEqual(
    turn.replies.map((r) => r.model),
    [target]
  );
  assert.match(turn.replies[0].content, /Replying to .*context-123.*question/s);
  const history = await request(base + '/messages');
  assert.deepEqual(history.channel.models, channel.models);
  const prompt = history.messages.find((m) => m.content === 'question');
  assert.equal(prompt.replyToId, message.id);
  assert.deepEqual(prompt.replyTo, {
    id: message.id,
    authorName: message.authorName,
    authorKind: message.authorKind,
    model: message.model,
    snippet: message.content,
  });
  assert.equal((await request(action + '/pin', {})).message.pinned, true);
  assert.deepEqual(
    (await request(base + '/pins')).pins.map((m) => m.id),
    [message.id]
  );
  assert.equal((await request(action + '/pin', {})).message.pinned, false);
  assert.deepEqual((await request(base + '/pins')).pins, []);
  for (const expected of [{ '🔥': ['owner'] }, {}]) {
    assert.deepEqual((await request(action + '/react', { emoji: '🔥', actorId: 'owner' })).message.reactions, expected);
  }
  await request(action, undefined, 'DELETE');
  const remaining = (await request(base + '/messages')).messages;
  assert.ok(!remaining.some((m) => m.id === message.id));
  assert.equal(remaining.find((m) => m.id === prompt.id).replyTo, null);
  for (let i = 0; i < 50 && !events.some((e) => e.type === 'message:delete'); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events.find((e) => e.type === 'message:delete')?.data, { id: message.id, channelId: channel.id });
  assert.equal(events.filter((e) => e.type === 'message:update' && e.data.id === message.id).length, 4);
  socket.close();
});
