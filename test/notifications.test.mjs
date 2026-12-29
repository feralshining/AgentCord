import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  encodeHeaderValue,
  normalizeNotificationsConfig,
  normalizeNotificationUrl,
  sanitizeNotificationsForClient,
  sendNotification,
} from '../src/notifier.mjs';

test('normalizeNotificationUrl normalizes bare ntfy topics and rejects invalid schemes', () => {
  assert.equal(normalizeNotificationUrl('my-secret-topic', 'ntfy'), 'https://ntfy.sh/my-secret-topic');
  assert.equal(normalizeNotificationUrl('https://ntfy.example.com/alerts/', 'ntfy'), 'https://ntfy.example.com/alerts');
  assert.throws(() => normalizeNotificationUrl('javascript:alert(1)', 'webhook'));
  assert.throws(() => normalizeNotificationUrl('bad topic with spaces', 'ntfy'));
});

test('normalizeNotificationsConfig preserves token and sanitizes for client', () => {
  const first = normalizeNotificationsConfig({
    enabled: true,
    provider: 'ntfy',
    url: 'agentcord-demo',
    token: 'secret-token-123',
    events: { handoff: true, done: true, error: true, reply: false },
  });
  assert.equal(first.url, 'https://ntfy.sh/agentcord-demo');
  assert.equal(first.token, 'secret-token-123');

  const second = normalizeNotificationsConfig({ enabled: true, url: 'agentcord-demo-2' }, first);
  assert.equal(second.token, 'secret-token-123');

  const pub = sanitizeNotificationsForClient(second);
  assert.equal(pub.hasToken, true);
  assert.equal('token' in pub, false);
});

test('encodeHeaderValue leaves ASCII untouched and RFC2047-encodes Korean', () => {
  assert.equal(encodeHeaderValue('AgentCord Ready'), 'AgentCord Ready');
  const encoded = encodeHeaderValue('[#ops] HANDOFF 확인 요청');
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  const b64 = encoded.slice('=?UTF-8?B?'.length, -2);
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), '[#ops] HANDOFF 확인 요청');
});

test('sendNotification delivers ntfy headers + Click URL + Korean UTF-8 body', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const res = await sendNotification(
      { enabled: true, provider: 'ntfy', url: `http://127.0.0.1:${port}/cord-test`, token: 'tk_abc' },
      {
        event: 'handoff',
        channelId: 'ch-123',
        channelName: 'ops',
        title: '[#ops] HANDOFF 확인 요청',
        message: '**확인 필요**\n<!-- HANDOFF -->\n전화 확인 부탁드립니다.',
        priority: 'urgent',
        tags: 'rotating_light,bell',
      },
      { hubBaseUrl: 'http://100.64.0.1:4870' }
    );
    assert.equal(res.ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/cord-test');
    assert.equal(received[0].headers.priority, 'urgent');
    assert.equal(received[0].headers.tags, 'rotating_light,bell');
    assert.equal(received[0].headers.authorization, 'Bearer tk_abc');
    assert.equal(received[0].headers.click, 'http://100.64.0.1:4870/#channel=ch-123');
    assert.match(received[0].headers.title, /^=\?UTF-8\?B\?/);
    assert.equal(received[0].body.includes('HANDOFF'), false);
    assert.equal(received[0].body.includes('전화 확인 부탁드립니다.'), true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
