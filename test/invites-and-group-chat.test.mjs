import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createHubServer } from '../src/hub.mjs';
import { encodeQrMatrix, renderQrSvg } from '../src/qr.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const MOCK_AGY = join(__dirname, 'mock-agy.mjs');
const REMOTE_NODE = join(__dirname, '..', 'remote', 'remote-node.mjs');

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
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 1000).unref();
    });
  } catch {
    // ignore
  }
}

async function waitForHttp(url, headers = {}, tries = 60) {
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

function extractCookie(setCookieHeader, name) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const first = String(raw).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      return first.trim();
    }
  }
  return null;
}

const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=',
  'base64'
);

test('1. Zero-dependency offline QR encoder (src/qr.mjs) generates valid ISO/IEC 18004 matrices and SVGs', () => {
  const shortUrl = 'https://cord.example.com/join/abc123XYZ';
  const shortMat = encodeQrMatrix(shortUrl);
  assert.ok(shortMat.version >= 2 && shortMat.version <= 5);
  assert.equal(shortMat.size, 17 + shortMat.version * 4);
  assert.equal(shortMat.modules.length, shortMat.size);
  assert.equal(shortMat.modules[0].length, shortMat.size);

  // Verify 3 finder patterns (7x7 outer ring dark, inner 5x5 ring light, 3x3 center dark)
  const checkFinder = (r0, c0) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const expected =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        assert.equal(shortMat.modules[r0 + r][c0 + c], expected, `finder mismatch at (${r0 + r},${c0 + c})`);
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, shortMat.size - 7);
  checkFinder(shortMat.size - 7, 0);

  // Fixed dark module at (size - 8, 8)
  assert.equal(shortMat.modules[shortMat.size - 8][8], true);

  // Timing patterns on row 6 and col 6 between finders
  for (let i = 8; i < shortMat.size - 8; i++) {
    assert.equal(shortMat.modules[6][i], i % 2 === 0);
    assert.equal(shortMat.modules[i][6], i % 2 === 0);
  }

  // Verify ISO/IEC 18004 Format Info BCH(15,5) on both copies
  const verifyFormatBch = (mat) => {
    const s = mat.size;
    let copy1 = 0;
    for (let i = 0; i <= 5; i++) if (mat.modules[i][8]) copy1 |= 1 << i;
    if (mat.modules[7][8]) copy1 |= 1 << 6;
    if (mat.modules[8][8]) copy1 |= 1 << 7;
    if (mat.modules[8][7]) copy1 |= 1 << 8;
    for (let i = 9; i <= 14; i++) if (mat.modules[8][14 - i]) copy1 |= 1 << i;

    let copy2 = 0;
    for (let i = 0; i <= 7; i++) if (mat.modules[8][s - 1 - i]) copy2 |= 1 << i;
    for (let i = 8; i <= 14; i++) if (mat.modules[s - 15 + i][8]) copy2 |= 1 << i;

    assert.equal(copy1, copy2, 'format info copies must match');
    const unmasked = copy1 ^ 0x5412;
    let rem = unmasked;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    }
    assert.equal(rem, 0, 'format info BCH(15,5) remainder must be 0');
    assert.equal((unmasked >>> 13) & 3, 0b00, 'ECC level M indicator must be 00');
    assert.equal((unmasked >>> 10) & 7, mat.mask, 'format info mask must match selected mask');
  };
  verifyFormatBch(shortMat);

  // Long URL (> 220 UTF-8 bytes) auto-scales version cleanly (V11+ at ECC M)
  const longUrl = `https://cord.example.com/join/${'a'.repeat(210)}?room=${encodeURIComponent('협업-테스트')}`;
  assert.ok(Buffer.byteLength(longUrl, 'utf8') > 240);
  const longMat = encodeQrMatrix(longUrl);
  assert.ok(longMat.version >= 11, `expected version >= 11, got ${longMat.version}`);
  assert.equal(longMat.size, 17 + longMat.version * 4);
  verifyFormatBch(longMat);

  // Verify ISO/IEC 18004 Version Info BCH(18,6) on V7+ both copies
  let ver1 = 0;
  let ver2 = 0;
  for (let i = 0; i < 18; i++) {
    const a = Math.floor(i / 3);
    const b = longMat.size - 11 + (i % 3);
    if (longMat.modules[b][a]) ver1 |= 1 << i;
    if (longMat.modules[a][b]) ver2 |= 1 << i;
  }
  assert.equal(ver1, ver2, 'version info copies must match');
  assert.equal(ver1 >>> 12, longMat.version, 'version info top 6 bits must match version');
  let vRem = ver1;
  for (let i = 17; i >= 12; i--) {
    if ((vRem >>> i) & 1) vRem ^= 0x1f25 << (i - 12);
  }
  assert.equal(vRem, 0, 'version info BCH(18,6) remainder must be 0');

  const svg = renderQrSvg(shortUrl, { size: 220, margin: 4, dark: '#111827', light: '#ffffff' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /width="220" height="220"/);
  assert.match(svg, /shape-rendering="crispEdges"/);
  assert.match(svg, /fill="#ffffff"/);
  assert.match(svg, /fill="#111827"/);
  assert.match(svg, /<path /);
  assert.match(svg, /<\/svg>$/);

  const longSvg = renderQrSvg(longUrl);
  assert.match(longSvg, /^<svg /);
  assert.match(longSvg, /<\/svg>$/);
});

test('2-6. Scoped invites, WS isolation, cross-node parallel @nodeId, orchestrator swap, hub uploads & export', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-phase2-'));
  const uploadDir = join(workDir, 'uploads');
  const outsideFile = join(workDir, 'secret-outside.txt');
  writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE_UPLOAD_DIR', 'utf8');

  const configPath = join(workDir, 'config.json');
  const token = 'phase2-master-token-9876543210';
  const portA = 17200 + Math.floor(Math.random() * 200);
  const portB = portA + 1;

  const remoteA = spawn(process.execPath, [REMOTE_NODE], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(portA),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_AGY_BIN: MOCK_AGY,
      AGENT_CORD_CWD: workDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const remoteB = spawn(process.execPath, [REMOTE_NODE], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(portB),
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
      AGENT_CORD_AGY_BIN: MOCK_AGY,
      AGENT_CORD_CWD: workDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    await Promise.all([killProcessTree(remoteA), killProcessTree(remoteB)]);
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // ignore lingering lock on Windows temp dir
    }
  });

  await Promise.all([
    waitForHttp(`http://127.0.0.1:${portA}/health`, { Authorization: `Bearer ${token}` }),
    waitForHttp(`http://127.0.0.1:${portB}/health`, { Authorization: `Bearer ${token}` }),
  ]);

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: 0,
    tailscaleIp: '100.64.0.10',
    publicBaseUrl: 'https://cord.example.com',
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
        meta: { role: 'coordinator' },
      },
      'win-a': {
        id: 'win-a',
        label: 'Windows Worker A',
        short: 'WINA',
        os: 'windows',
        transport: 'ws',
        host: '127.0.0.1',
        port: portA,
        defaultCwd: workDir,
        enabled: true,
        tags: ['worker', 'gpu'],
        meta: { slot: 'alpha' },
      },
      'win-b': {
        id: 'win-b',
        label: 'Windows Worker B',
        short: 'WINB',
        os: 'windows',
        transport: 'ws',
        host: '127.0.0.1',
        port: portB,
        defaultCwd: workDir,
        enabled: true,
        tags: ['worker', 'build'],
        meta: { slot: 'beta' },
      },
      'offline-box': {
        id: 'offline-box',
        label: 'Offline Worker',
        short: 'OFF',
        os: 'linux',
        transport: 'ws',
        host: '127.0.0.1',
        port: 19999,
        defaultCwd: '/tmp',
        enabled: false,
        tags: [],
        meta: {},
      },
    },
  };

  const hub = createHubServer({ config, store, writePid: false, uploadDir, configPath });
  await hub.start();
  const hubPort = hub.server.address().port;
  const base = `http://127.0.0.1:${hubPort}`;
  await Promise.all([
    hub.engine.nodes.get('mac').ensureReady(8000),
    hub.engine.agyNodes.get('mac').ensureReady(8000),
    hub.engine.nodes.get('win-a').ensureReady(8000),
    hub.engine.nodes.get('win-b').ensureReady(8000),
  ]);

  const openSockets = [];
  t.after(async () => {
    for (const s of openSockets) {
      try {
        s.terminate();
      } catch {
        // ignore
      }
    }
    await hub.stop();
  });

  const adminHeaders = { Authorization: `Bearer ${token}` };

  // Create two channels: room-alpha (group chat mention mode) and room-secret (uninvited)
  const alphaRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'room-alpha',
      slug: 'room-alpha',
      nodeId: 'mac',
      cwd: workDir,
      triggerMode: 'mention',
    }),
  });
  assert.equal(alphaRes.status, 201);
  const { channel: roomAlpha } = await alphaRes.json();
  assert.equal(roomAlpha.triggerMode, 'mention');

  const secretRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'room-secret',
      slug: 'room-secret',
      nodeId: 'mac',
      cwd: workDir,
    }),
  });
  assert.equal(secretRes.status, 201);
  const { channel: roomSecret } = await secretRes.json();

  // --- 2. Scoped Invite Lifecycle & Security ---
  const createInvRes = await fetch(`${base}/api/channels/${encodeURIComponent(roomAlpha.id)}/invites`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      role: 'member',
      label: 'Alpha Team Invite',
      defaultAuthorName: 'Alice',
      expiresInHours: 24,
      maxUses: 1,
    }),
  });
  assert.equal(createInvRes.status, 201);
  const { invite: memberInv, joinUrl, qrSvg } = await createInvRes.json();
  assert.match(joinUrl, new RegExp(`^https://cord\\.example\\.com/join/${memberInv.code}$`));
  assert.match(qrSvg, /^<svg /);
  assert.equal(memberInv.scope, 'channel');
  assert.equal(memberInv.channelId, roomAlpha.id);

  // GET /join/:code renders mobile-friendly HTML with pre-filled name
  const joinPageRes = await fetch(`${base}/join/${encodeURIComponent(memberInv.code)}`, {
    headers: { 'X-Forwarded-For': '203.0.113.5' },
  });
  assert.equal(joinPageRes.status, 200);
  const joinHtml = await joinPageRes.text();
  assert.match(joinHtml, /#room-alpha/);
  assert.match(joinHtml, /value="Alice"/);

  // POST /join/:code (JSON mode) issues ac_session cookie and increments use_count
  const joinPostRes = await fetch(`${base}/join/${encodeURIComponent(memberInv.code)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Forwarded-For': '203.0.113.5',
    },
    body: JSON.stringify({ name: 'Alice Park' }),
  });
  assert.equal(joinPostRes.status, 200);
  const joinData = await joinPostRes.json();
  assert.equal(joinData.ok, true);
  assert.equal(joinData.redirect, '/?ch=room-alpha');
  assert.equal(joinData.me.authorName, 'Alice Park');
  assert.equal(joinData.me.scope, 'channel');
  assert.equal(joinData.me.role, 'member');
  const memberCookie = extractCookie(joinPostRes.headers.get('set-cookie'), 'ac_session');
  assert.ok(memberCookie, 'expected ac_session cookie');

  // Second join against maxUses=1 invite must fail (410), while Alice's issued session remains valid!
  const exhaustedRes = await fetch(`${base}/join/${encodeURIComponent(memberInv.code)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: 'Bob' }),
  });
  assert.equal(exhaustedRes.status, 410);

  const memberHeaders = { Cookie: memberCookie, 'X-Forwarded-For': '203.0.113.5' };

  // GET /api/me and GET /api/bootstrap for channel-scoped member
  const meRes = await fetch(`${base}/api/me`, { headers: memberHeaders });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.authorName, 'Alice Park');
  assert.equal(me.scope, 'channel');
  assert.equal(me.channelId, roomAlpha.id);
  assert.equal(me.isAdmin, false);

  const bootRes = await fetch(`${base}/api/bootstrap`, { headers: memberHeaders });
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  assert.equal(boot.channels.length, 1);
  assert.equal(boot.channels[0].id, roomAlpha.id);
  assert.equal(boot.config.tailscaleIp, undefined);
  for (const n of boot.nodes) {
    assert.equal(n.host, undefined);
    assert.equal(n.codexBin, undefined);
    assert.equal(n.agyBin, undefined);
  }

  // Channel-scoped member gets 403 on other channels and admin endpoints
  const forbiddenChecks = [
    ['GET', `/api/channels/${roomSecret.id}/messages`],
    ['POST', `/api/channels/${roomSecret.id}/send`, { message: 'sneak' }],
    ['GET', `/api/channels/${roomSecret.id}/export`],
    ['POST', '/api/nodes', { id: 'evil-node', os: 'linux' }],
    ['PATCH', '/api/config', { publicBaseUrl: 'https://evil.example' }],
    ['GET', '/api/remote-setup'],
    ['GET', '/api/invites'],
    ['POST', '/api/channels', { name: 'unauth-room' }],
    ['DELETE', `/api/channels/${roomAlpha.id}`],
    ['GET', '/api/usage'],
  ];
  for (const [m, p, body] of forbiddenChecks) {
    const r = await fetch(`${base}${p}`, {
      method: m,
      headers: body ? { ...memberHeaders, 'Content-Type': 'application/json' } : memberHeaders,
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 403, `expected 403 for member ${m} ${p}, got ${r.status}`);
  }

  // Connect WS as Alice (channel-scoped member)
  const memberWsEvents = [];
  const memberWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws`, { headers: memberHeaders });
  openSockets.push(memberWs);
  await new Promise((resolve, reject) => {
    memberWs.once('open', resolve);
    memberWs.once('error', reject);
  });
  memberWs.on('message', (buf) => {
    memberWsEvents.push(JSON.parse(buf.toString('utf8')));
  });
  const memberWsClosed = new Promise((resolve) => memberWs.once('close', (code) => resolve(code)));

  // Post a message to room-secret as Admin -> Alice's WS must NOT receive it!
  await fetch(`${base}/api/channels/${roomSecret.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Secret message for owner only', noteOnly: true }),
  });

  // --- 3. Multi-Human + Cross-Node Parallel @nodeId Routing ---
  // Plain message from Alice in mention-mode room-alpha -> saves as status='chat', NO Codex turn, real authorName!
  const chatRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...memberHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'Hey team, let us sync before pinging workers!',
      authorName: 'FakeOwnerAttempt',
      authorKind: 'owner',
      wait: true,
    }),
  });
  assert.equal(chatRes.status, 200);
  const chatData = await chatRes.json();
  assert.equal(chatData.status, 'chat');
  assert.equal(chatData.promptMessage.authorName, 'Alice Park');
  assert.equal(chatData.promptMessage.authorKind, 'member');
  assert.equal(chatData.promptMessage.authorId, me.authorId);

  // Wait briefly and verify WS received roomAlpha's message and ZERO roomSecret messages
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(
    memberWsEvents.some((e) => e.type === 'message:new' && e.data?.channelId === roomAlpha.id),
    'expected Alice WS to receive room-alpha message'
  );
  assert.equal(
    memberWsEvents.some((e) => e.data?.channelId === roomSecret.id || e.data?.id === roomSecret.id),
    false,
    'Alice WS must NEVER receive room-secret events'
  );

  // Parallel cross-node @win-a @win-b using the EXACT SAME model (gpt-5.3-codex) inside room-alpha!
  const fanoutRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...memberHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: '@win-a @win-b check status in parallel',
      wait: true,
    }),
  });
  assert.equal(fanoutRes.status, 200);
  const fanoutData = await fanoutRes.json();
  assert.equal(fanoutData.status, 'completed');
  assert.equal(fanoutData.replies.length, 2);
  const replyNodeIds = fanoutData.replies.map((r) => r.replyMessage.nodeId).sort();
  assert.deepEqual(replyNodeIds, ['win-a', 'win-b']);
  for (const r of fanoutData.replies) {
    assert.equal(r.replyMessage.channelId, roomAlpha.id);
    assert.equal(r.replyMessage.model, 'gpt-5.3-codex');
    assert.match(r.content, /Alice Park/);
    assert.match(r.content, /@win-a @win-b check status in parallel/);
  }
  const freshAlphaAfterFanout = store.getChannel(roomAlpha.id);
  assert.ok(freshAlphaAfterFanout.modelThreads['win-a::gpt-5.3-codex'], 'expected isolated thread key for win-a');
  assert.ok(freshAlphaAfterFanout.modelThreads['win-b::gpt-5.3-codex'], 'expected isolated thread key for win-b');
  assert.notEqual(
    fanoutData.replies[0].replyMessage.id,
    fanoutData.replies[1].replyMessage.id,
    'expected distinct reply messages for win-a and win-b'
  );

  // --- Viewer role restriction ---
  const viewerInvRes = await fetch(`${base}/api/channels/${roomAlpha.id}/invites`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'viewer', defaultAuthorName: 'Viewer Kim' }),
  });
  const { invite: viewerInv } = await viewerInvRes.json();
  const viewerJoinRes = await fetch(`${base}/join/${encodeURIComponent(viewerInv.code)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: 'Viewer Kim' }),
  });
  const viewerCookie = extractCookie(viewerJoinRes.headers.get('set-cookie'), 'ac_session');
  const viewerHeaders = { Cookie: viewerCookie, 'X-Forwarded-For': '203.0.113.9' };

  const viewerRead = await fetch(`${base}/api/channels/${roomAlpha.id}/messages`, { headers: viewerHeaders });
  assert.equal(viewerRead.status, 200);

  const viewerPost = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...viewerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'I should be blocked' }),
  });
  assert.equal(viewerPost.status, 403);

  const viewerUpload = await fetch(`${base}/api/channels/${roomAlpha.id}/uploads?name=test.png`, {
    method: 'POST',
    headers: { ...viewerHeaders, 'Content-Type': 'image/png' },
    body: VALID_PNG_1X1,
  });
  assert.equal(viewerUpload.status, 403);

  // --- 5. Hub-Local Channel Upload & Path-Traversal Guard ---
  // Create a channel pointing to OFFLINE node `offline-box`: Hub-local upload must STILL succeed!
  const offChRes = await fetch(`${base}/api/channels`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'offline-worker-room', nodeId: 'offline-box', cwd: '/tmp' }),
  });
  const { channel: offCh } = await offChRes.json();

  const upPngOff = await fetch(`${base}/api/channels/${offCh.id}/uploads?name=shot.png`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'image/png' },
    body: VALID_PNG_1X1,
  });
  assert.equal(upPngOff.status, 201);
  const upPngOffData = await upPngOff.json();
  assert.equal(upPngOffData.isImage, true);
  assert.equal(upPngOffData.isVideo, false);

  // Member uploads PNG & MP4 to room-alpha
  const upPngRes = await fetch(`${base}/api/channels/${roomAlpha.id}/uploads?name=preview.png`, {
    method: 'POST',
    headers: { ...memberHeaders, 'Content-Type': 'image/png' },
    body: VALID_PNG_1X1,
  });
  assert.equal(upPngRes.status, 201);
  const upPng = await upPngRes.json();
  assert.equal(upPng.isImage, true);

  const upMp4Res = await fetch(`${base}/api/channels/${roomAlpha.id}/uploads?name=clip.mp4`, {
    method: 'POST',
    headers: { ...memberHeaders, 'Content-Type': 'video/mp4' },
    body: Buffer.from('00000018667479706d703432', 'hex'),
  });
  assert.equal(upMp4Res.status, 201);
  const upMp4 = await upMp4Res.json();
  assert.equal(upMp4.isVideo, true);
  assert.equal(upMp4.mime, 'video/mp4');

  // Serve uploaded media cleanly
  const fetchMediaOk = await fetch(`${base}${upPng.previewUrl}`, { headers: viewerHeaders });
  assert.equal(fetchMediaOk.status, 200);
  assert.equal(fetchMediaOk.headers.get('content-type'), 'image/png');

  const fetchVideoOk = await fetch(`${base}${upMp4.previewUrl}`, { headers: viewerHeaders });
  assert.equal(fetchVideoOk.status, 200);
  assert.equal(fetchVideoOk.headers.get('content-type'), 'video/mp4');

  // Path-traversal attempts on /api/channels/:id/media & /files MUST return 403!
  for (const badPath of ['../secret-outside.txt', '..\\secret-outside.txt', outsideFile, '../cord.db']) {
    const travMedia = await fetch(
      `${base}/api/channels/${roomAlpha.id}/media?path=${encodeURIComponent(badPath)}`,
      { headers: adminHeaders }
    );
    assert.equal(travMedia.status, 403, `expected 403 media traversal for ${badPath}, got ${travMedia.status}`);

    const travFile = await fetch(
      `${base}/api/channels/${roomAlpha.id}/files?path=${encodeURIComponent(badPath)}`,
      { headers: adminHeaders }
    );
    assert.equal(travFile.status, 403, `expected 403 file traversal for ${badPath}, got ${travFile.status}`);
  }

  // --- Revoke Alice's invite: immediate 401 on cookie + immediate WS close ---
  const revokeRes = await fetch(`${base}/api/invites/${encodeURIComponent(memberInv.id)}`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(revokeRes.status, 200);

  const wsCloseCode = await Promise.race([
    memberWsClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('WS was not closed after invite revoke')), 3000)),
  ]);
  assert.equal(wsCloseCode, 4001);

  const afterRevokeRes = await fetch(`${base}/api/me`, { headers: memberHeaders });
  assert.equal(afterRevokeRes.status, 401);

  // --- 4. Channel Orchestrator Designation & Live Swap ---
  const setOrchRes = await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orchestrator: {
        nodeId: 'mac',
        model: 'gpt-5.3-codex',
        label: 'Architect',
        instructions: 'Always split work cleanly between worker nodes.',
      },
    }),
  });
  assert.equal(setOrchRes.status, 200);
  const { channel: alphaWithOrch } = await setOrchRes.json();
  assert.equal(alphaWithOrch.orchestrator.nodeId, 'mac');
  assert.equal(alphaWithOrch.orchestrator.model, 'gpt-5.3-codex');
  assert.equal(alphaWithOrch.orchestrator.label, 'Architect');

  // Verify generic orchestrator developer instructions include worker nodes + tags + meta + custom instructions
  const orchInstr = hub.engine._buildDeveloperInstructions(alphaWithOrch, hub.config.nodes.mac, {
    execNodeId: 'mac',
    orchestratorRole: alphaWithOrch.orchestrator,
  });
  assert.match(orchInstr, /Channel Orchestrator \(Architect\)/);
  assert.match(orchInstr, /"win-a"/);
  assert.match(orchInstr, /"win-b"/);
  assert.match(orchInstr, /slot=alpha/);
  assert.match(orchInstr, /Always split work cleanly between worker nodes\./);

  // Route @orchestrator to designated Codex model
  const orchTurn1 = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@orchestrator plan this release', wait: true }),
  });
  assert.equal(orchTurn1.status, 200);
  const orch1Data = await orchTurn1.json();
  assert.equal(orch1Data.status, 'completed');
  assert.equal(orch1Data.model, 'gpt-5.3-codex');
  assert.match(orch1Data.replyMessage.authorName, /Architect/);

  // Live swap orchestrator to gpt-5.2-codex
  const swap1Res = await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orchestrator: {
        nodeId: 'mac',
        model: 'gpt-5.2-codex',
        label: 'Lead Architect',
      },
    }),
  });
  assert.equal(swap1Res.status, 200);

  const orchTurn2 = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@orchestrator revise plan', wait: true }),
  });
  assert.equal(orchTurn2.status, 200);
  const orch2Data = await orchTurn2.json();
  assert.equal(orch2Data.status, 'completed');
  assert.equal(orch2Data.model, 'gpt-5.2-codex');
  assert.match(orch2Data.replyMessage.authorName, /Lead Architect/);

  // Live swap orchestrator to Antigravity Gemini model (agy:gemini-2.5-pro)
  const swap2Res = await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orchestrator: {
        nodeId: 'mac',
        model: 'agy:gemini-2.5-pro',
        label: 'Gemini Planner',
      },
    }),
  });
  assert.equal(swap2Res.status, 200);

  const orchTurn3 = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@orchestrator final check', wait: true }),
  });
  assert.equal(orchTurn3.status, 200);
  const orch3Data = await orchTurn3.json();
  assert.equal(orch3Data.status, 'completed');
  assert.equal(orch3Data.model, 'agy:gemini-2.5-pro');
  assert.match(orch3Data.replyMessage.authorName, /Gemini Planner/);

  // --- 6. Generic Export API (JSON pinnedOnly + Markdown) ---
  // Pin Alice's chat message and add a reaction
  const pinRes = await fetch(`${base}/api/messages/${encodeURIComponent(chatData.promptMessage.id)}/pin`, {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(pinRes.status, 200);

  const reactRes = await fetch(`${base}/api/messages/${encodeURIComponent(chatData.promptMessage.id)}/react`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ emoji: '👍' }),
  });
  assert.equal(reactRes.status, 200);

  // Viewer can export JSON with pinnedOnly=1
  const expJsonRes = await fetch(`${base}/api/channels/${roomAlpha.id}/export?format=json&pinnedOnly=1`, {
    headers: viewerHeaders,
  });
  assert.equal(expJsonRes.status, 200);
  const expJson = await expJsonRes.json();
  assert.equal(expJson.channel.slug, 'room-alpha');
  assert.equal(expJson.channel.triggerMode, 'mention');
  assert.equal(expJson.channel.orchestrator.model, 'agy:gemini-2.5-pro');
  assert.ok(expJson.channel.exportedAt);
  assert.equal(expJson.messages.length, 1);
  assert.equal(expJson.messages[0].id, chatData.promptMessage.id);
  assert.equal(expJson.messages[0].pinned, true);
  assert.deepEqual(expJson.messages[0].reactions['👍'], ['owner']);

  // Markdown export includes metadata, pins, reactions, and messages
  const expMdRes = await fetch(`${base}/api/channels/${roomAlpha.id}/export?format=md`, {
    headers: viewerHeaders,
  });
  assert.equal(expMdRes.status, 200);
  const expMd = await expMdRes.text();
  assert.match(expMd, /# #room-alpha/);
  assert.match(expMd, /Trigger Mode: `mention`/);
  assert.match(expMd, /Orchestrator: `mac \/ agy:gemini-2\.5-pro`/);
  assert.match(expMd, /Alice Park/);
  assert.match(expMd, /👍 1/);

  // --- 7. PC Session Invite (Participants) + Single-PC @hostname Targeted Instruction ---
  // Give win-a a realistic hostname label/meta
  await fetch(`${base}/api/nodes/win-a`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'DESKTOP-TEST-A', short: 'TSTA', meta: { hostname: 'DESKTOP-TEST-A' } }),
  });
  await fetch(`${base}/api/nodes/win-b`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'DESKTOP-TEST-B', short: 'TSTB', meta: { hostname: 'DESKTOP-TEST-B' } }),
  });

  // Invite ONLY win-a and win-b into room-alpha (not mac)
  const invARes = await fetch(`${base}/api/channels/${roomAlpha.id}/participants`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'win-a', model: 'gpt-5.3-codex', cwd: workDir }),
  });
  assert.equal(invARes.status, 200);
  const invBRes = await fetch(`${base}/api/channels/${roomAlpha.id}/participants`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'win-b', model: 'gpt-5.2-codex', cwd: workDir }),
  });
  assert.equal(invBRes.status, 200);
  const invBJson = await invBRes.json();
  assert.equal(invBJson.channel.participants.length, 2);

  // Tag ONLY ONE PC by hostname (@DESKTOP-TEST-B) -> ONLY win-b executes using its invited model (gpt-5.2-codex)!
  const singleTagRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@DESKTOP-TEST-B only you handle this task', wait: true }),
  });
  assert.equal(singleTagRes.status, 200);
  const singleTagData = await singleTagRes.json();
  assert.equal(singleTagData.status, 'completed');
  assert.equal(singleTagData.replies.length, 1);
  assert.equal(singleTagData.replies[0].nodeId, 'win-b');
  assert.equal(singleTagData.replies[0].model, 'gpt-5.2-codex');

  // @all fans out ONLY to invited participants (win-a + win-b), NOT uninvited mac!
  const allInvitedRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@all report invited nodes only', wait: true }),
  });
  assert.equal(allInvitedRes.status, 200);
  const allInvitedData = await allInvitedRes.json();
  assert.equal(allInvitedData.status, 'completed');
  assert.deepEqual(
    allInvitedData.replies.map((r) => r.nodeId).sort(),
    ['win-a', 'win-b']
  );

  // Per-orchestrator / per-participant effort + orchestrator.autoDispatch (1-hop worker auto-dispatch, loop-safe)
  const autoDispatchPatch = await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      effort: 'low',
      participants: [
        { nodeId: 'win-a', model: 'gpt-5.3-codex', effort: 'high', cwd: workDir },
        { nodeId: 'win-b', model: 'gpt-5.2-codex', effort: 'low', cwd: workDir },
      ],
      orchestrator: {
        nodeId: 'win-a',
        model: 'gpt-5.3-codex',
        effort: 'high',
        autoDispatch: true,
        label: 'Lead',
      },
    }),
  });
  assert.equal(autoDispatchPatch.status, 200);
  const autoPatched = await autoDispatchPatch.json();
  assert.equal(autoPatched.channel.orchestrator.effort, 'high');
  assert.equal(autoPatched.channel.orchestrator.autoDispatch, true);
  assert.equal(autoPatched.channel.participants.find((p) => p.nodeId === 'win-b').effort, 'low');

  const beforeMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=50`, { headers: adminHeaders })).json()).messages;
  const beforeMaxSeq = beforeMsgs.reduce((acc, m) => Math.max(acc, m.seq || 0), 0);

  // Trigger ONLY orchestrator (@Lead — user does NOT mention @win-b); mock Lead replies "@win-b ... (effort=high)" -> autoDispatch wakes win-b at effort=low!
  const dispatchRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@Lead MOCK_DISPATCH_NODE:win-b', wait: true }),
  });
  assert.equal(dispatchRes.status, 200);
  const dispatchData = await dispatchRes.json();
  assert.equal(dispatchData.status, 'completed');
  assert.equal(dispatchData.replies.length, 1, 'initial turn must only run orchestrator');
  assert.equal(dispatchData.replies[0].nodeId, 'win-a');
  assert.match(dispatchData.replies[0].content, /effort=high/, 'orchestrator must run at its own high effort');

  // Wait up to 4s for win-b's auto-dispatched reply to complete
  let winBDispatched = null;
  for (let i = 0; i < 40; i++) {
    const afterMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=50`, { headers: adminHeaders })).json()).messages;
    const newer = afterMsgs.filter((m) => (m.seq || 0) > beforeMaxSeq);
    winBDispatched = newer.find((m) => m.nodeId === 'win-b' && m.status === 'completed');
    if (winBDispatched) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(winBDispatched, 'expected win-b to be auto-dispatched from orchestrator reply mentioning @win-b');
  assert.match(winBDispatched.content, /effort=low/, 'worker must run at its own low effort');

  // Mentioning the orchestrator by its node ID (@win-a) instead of @Lead must STILL preserve orchestrator role & autoDispatch!
  const beforeNodeOrchMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=50`, { headers: adminHeaders })).json()).messages;
  const beforeNodeOrchSeq = beforeNodeOrchMsgs.reduce((acc, m) => Math.max(acc, m.seq || 0), 0);
  const nodeOrchRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@win-a MOCK_DISPATCH_NODE:win-b', wait: true }),
  });
  assert.equal(nodeOrchRes.status, 200);
  let winBDispatchedViaNode = null;
  for (let i = 0; i < 40; i++) {
    const afterMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=50`, { headers: adminHeaders })).json()).messages;
    const newer = afterMsgs.filter((m) => (m.seq || 0) > beforeNodeOrchSeq);
    winBDispatchedViaNode = newer.find((m) => m.nodeId === 'win-b' && m.status === 'completed');
    if (winBDispatchedViaNode) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(winBDispatchedViaNode, 'mentioning orchestrator by node ID (@win-a) must still auto-dispatch @win-b');

  // Autonomous multi-round orchestration (maxDispatchRounds: 3):
  // User triggers @Lead -> Round 1 wakes win-b -> win-b finishes -> Hub auto-callbacks @Lead with [AUTO-CALLBACK Round 1/3] -> @Lead replies without @mentions -> loop finishes cleanly!
  const multiRoundPatch = await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orchestrator: {
        nodeId: 'win-a',
        model: 'gpt-5.3-codex',
        effort: 'high',
        autoDispatch: true,
        maxDispatchRounds: 3,
        label: 'Lead',
      },
    }),
  });
  assert.equal(multiRoundPatch.status, 200);
  const multiPatched = await multiRoundPatch.json();
  assert.equal(multiPatched.channel.orchestrator.maxDispatchRounds, 3);

  const beforeAutoCbMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=50`, { headers: adminHeaders })).json()).messages;
  const beforeAutoCbSeq = beforeAutoCbMsgs.reduce((acc, m) => Math.max(acc, m.seq || 0), 0);
  const multiTriggerRes = await fetch(`${base}/api/channels/${roomAlpha.id}/send`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '@Lead MOCK_DISPATCH_NODE:win-b', wait: true }),
  });
  assert.equal(multiTriggerRes.status, 200);

  // Wait up to 6s for: (1) win-b to finish, AND (2) @Lead to receive AUTO-CALLBACK and finish, AND (3) loop to settle
  let callbackLeadMsg = null;
  for (let i = 0; i < 60; i++) {
    const afterMsgs = (await (await fetch(`${base}/api/channels/${roomAlpha.id}/messages?limit=80`, { headers: adminHeaders })).json()).messages;
    const newer = afterMsgs.filter((m) => (m.seq || 0) > beforeAutoCbSeq);
    const winAReplies = newer.filter((m) => m.nodeId === 'win-a' && m.status === 'completed');
    if (winAReplies.length >= 2) {
      callbackLeadMsg = winAReplies[1];
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(callbackLeadMsg, 'expected Hub to auto-callback orchestrator (@Lead) after dispatched worker (win-b) settled');
  assert.match(callbackLeadMsg.content, /AUTO-CALLBACK Round 1\/3/, 'orchestrator callback must receive AUTO-CALLBACK Round 1/3 context');

  // Restore maxDispatchRounds to 1 before continuing remaining tests
  await fetch(`${base}/api/channels/${roomAlpha.id}`, {
    method: 'PATCH',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orchestrator: {
        nodeId: 'win-a',
        model: 'gpt-5.3-codex',
        effort: 'high',
        autoDispatch: true,
        maxDispatchRounds: 1,
        label: 'Lead',
      },
    }),
  });

  // Participant invite upsert supports effort & preserves order/addedAt
  const beforeEditWinB = (await (await fetch(`${base}/api/channels/${roomAlpha.id}`, { headers: adminHeaders })).json()).channel;
  const origWinBAddedAt = beforeEditWinB.participants.find((p) => p.nodeId === 'win-b')?.addedAt;
  const editPartRes = await fetch(`${base}/api/channels/${roomAlpha.id}/participants`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'win-b', model: 'gpt-5.3-codex', effort: 'medium', cwd: workDir }),
  });
  assert.equal(editPartRes.status, 200);
  const editPartJson = await editPartRes.json();
  const updatedWinB = editPartJson.channel.participants.find((p) => p.nodeId === 'win-b');
  assert.equal(updatedWinB.model, 'gpt-5.3-codex');
  assert.equal(updatedWinB.effort, 'medium');
  if (origWinBAddedAt) assert.equal(updatedWinB.addedAt, origWinBAddedAt);

  // Per-node reset-thread clears ONLY target nodeId thread, keeping sibling node thread intact
  const chBeforeReset = (await (await fetch(`${base}/api/channels/${roomAlpha.id}`, { headers: adminHeaders })).json()).channel;
  const keysBeforeReset = Object.keys(chBeforeReset.modelThreads || {});
  assert.ok(keysBeforeReset.some((k) => k.startsWith('win-a::')), 'expected win-a thread before scoped reset');
  assert.ok(keysBeforeReset.some((k) => k.startsWith('win-b::')), 'expected win-b thread before scoped reset');
  const scopedResetRes = await fetch(`${base}/api/channels/${roomAlpha.id}/reset-thread`, {
    method: 'POST',
    headers: { ...adminHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'win-b' }),
  });
  assert.equal(scopedResetRes.status, 200);
  const scopedResetJson = await scopedResetRes.json();
  const keysAfterReset = Object.keys(scopedResetJson.channel.modelThreads || {});
  assert.ok(keysAfterReset.some((k) => k.startsWith('win-a::')), 'win-a thread must remain after resetting win-b only');
  assert.ok(!keysAfterReset.some((k) => k.startsWith('win-b::')), 'win-b thread must be cleared after scoped reset');

  // Cross-node AGY fallback: channel hosted on win-a (agy offline) requesting an agy:* model auto-routes to online AGY node (mac)
  const winAAgy = hub.engine.agyNodes.get('win-a');
  const prevWinAAgyStatus = winAAgy.status;
  winAAgy.status = 'offline';
  try {
    const agyFallbackChRes = await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'win-with-agy-fallback',
        nodeId: 'win-a',
        model: 'gpt-5.3-codex',
        models: ['gpt-5.3-codex', 'agy:gemini-2.5-pro'],
        triggerMode: 'always',
      }),
    });
    assert.equal(agyFallbackChRes.status, 201);
    const agyFallbackCh = (await agyFallbackChRes.json()).channel;
    const agyFallbackSend = await fetch(`${base}/api/channels/${agyFallbackCh.id}/send`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'cross-node duo test', wait: true }),
    });
    assert.equal(agyFallbackSend.status, 200);
    const agyFallbackData = await agyFallbackSend.json();
    assert.equal(agyFallbackData.status, 'completed');
    assert.equal(agyFallbackData.replies.length, 2);
    const codexReply = agyFallbackData.replies.find((r) => r.model === 'gpt-5.3-codex');
    const agyReply = agyFallbackData.replies.find((r) => r.model === 'agy:gemini-2.5-pro');
    assert.equal(codexReply?.nodeId, 'win-a');
    assert.equal(agyReply?.nodeId, 'mac', 'agy model on non-agy node must auto-route to online AGY node (mac)');

    // Mentions BEFORE /relay command (e.g. "@gpt-5.3-codex @agy:gemini-2.5-pro /relay 2 ...") must trigger relay cleanly
    const mentionFirstRelay = await fetch(`${base}/api/channels/${agyFallbackCh.id}/send`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '@gpt-5.3-codex @agy:gemini-2.5-pro /relay 2 mention-before-relay debate',
        wait: true,
      }),
    });
    assert.equal(mentionFirstRelay.status, 200);
    const mentionFirstRelayData = await mentionFirstRelay.json();
    assert.equal(mentionFirstRelayData.status, 'completed');
    assert.equal(mentionFirstRelayData.replies.length, 2, 'mention-before-/relay must execute 2 relay turns');
    assert.match(mentionFirstRelayData.content, /### Turn 1[\s\S]*### Turn 2/);
    assert.equal(mentionFirstRelayData.replies[0].nodeId, 'win-a');
    assert.equal(mentionFirstRelayData.replies[1].nodeId, 'mac');
  } finally {
    winAAgy.status = prevWinAAgyStatus;
  }

  // Kick win-b from room-alpha
  const kickRes = await fetch(`${base}/api/channels/${roomAlpha.id}/participants/win-b`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(kickRes.status, 200);
  const kickJson = await kickRes.json();
  assert.deepEqual(
    kickJson.channel.participants.map((p) => p.nodeId),
    ['win-a']
  );
});
