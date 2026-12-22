import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHubServer } from '../src/hub.mjs';
import { buildCodexUserInput } from '../src/hub-engine.mjs';
import { normalizeMediaPathInput } from '../src/media.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = join(__dirname, 'mock-codex.mjs');
const REMOTE_NODE_ENTRY = join(__dirname, '..', 'remote', 'remote-node.mjs');

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0eQAAAAASUVORK5CYII=',
  'base64'
);

function httpGetBuffer(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function httpPostBuffer(url, bodyBuf, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'Content-Length': String(bodyBuf.length),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

async function waitForHealth(port, token, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpGetBuffer(`http://127.0.0.1:${port}/health`, {
        Authorization: `Bearer ${token}`,
      });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Remote node on port ${port} did not become healthy within ${timeoutMs}ms`);
}

test('Hub /api/nodes/:id/media serves local & remote raster images safely and blocks non-image files', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-media-test-'));
  const remotePort = 16500 + Math.floor(Math.random() * 400);
  const hubPort = 16900 + Math.floor(Math.random() * 400);
  const token = 'media-test-token-987654';

  const pngPath = join(workDir, '캡처 테스트.png');
  const relSubDir = join(workDir, 'sub');
  const txtPath = join(workDir, 'secret.txt');
  const envPath = join(workDir, '.env');
  const pemPath = join(workDir, 'private.pem');
  const envSymlinkPath = join(workDir, 'benign.log');
  const svgPath = join(workDir, 'xss.svg');
  const symlinkPath = join(workDir, 'sneaky.png');

  writeFileSync(pngPath, TINY_PNG);
  writeFileSync(txtPath, 'TOP_SECRET_VALUE');
  writeFileSync(envPath, 'API_KEY=12345');
  writeFileSync(pemPath, '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n');
  symlinkSync(envPath, envSymlinkPath);
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  symlinkSync(txtPath, symlinkPath);

  const localUploadDir = join(workDir, 'local-uploads');
  const remoteUploadDir = join(workDir, 'remote-uploads');

  const remoteProc = spawn(process.execPath, [REMOTE_NODE_ENTRY], {
    env: {
      ...process.env,
      AGENT_CORD_TOKEN: token,
      AGENT_CORD_BIND: '127.0.0.1',
      AGENT_CORD_PORT: String(remotePort),
      AGENT_CORD_CWD: workDir,
      AGENT_CORD_UPLOAD_DIR: remoteUploadDir,
      AGENT_CORD_CODEX_BIN: MOCK_CODEX,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const store = new CordStore(join(workDir, 'cord.db'));
  const config = {
    version: 1,
    host: '127.0.0.1',
    port: hubPort,
    tailscaleIp: '100.64.0.10',
    authToken: token,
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
      remote: {
        id: 'remote',
        label: 'Remote Test',
        short: 'REM',
        os: 'linux',
        transport: 'ws',
        host: '127.0.0.1',
        port: remotePort,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };

  const hub = createHubServer({ config, store, writePid: false, uploadDir: localUploadDir });

  t.after(async () => {
    try {
      remoteProc.kill('SIGTERM');
    } catch {
      // ignore
    }
    await hub.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  await waitForHealth(remotePort, token);
  await hub.start();

  // 1. Local Mac node: absolute PNG + security headers + download disposition (Korean filename)
  const localRes = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(pngPath)}&download=1`
  );
  assert.equal(localRes.status, 200);
  assert.equal(localRes.headers['content-type'], 'image/png');
  assert.equal(localRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(localRes.headers['content-security-policy'], "default-src 'none'");
  assert.match(localRes.headers['content-disposition'], /attachment; filename=".*\.png"; filename\*=UTF-8''/);
  assert.deepEqual(localRes.body, TINY_PNG);

  // 2. Local Mac node: file:// URL and relative path via cwd
  const fileUrlRes = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(pathToFileURL(pngPath).href)}`
  );
  assert.equal(fileUrlRes.status, 200);
  assert.deepEqual(fileUrlRes.body, TINY_PNG);

  const relRes = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent('./캡처 테스트.png')}&cwd=${encodeURIComponent(workDir)}`
  );
  assert.equal(relRes.status, 200);
  assert.deepEqual(relRes.body, TINY_PNG);

  // 2b. Percent-encoded path & Windows leading-slash drive path normalization (/C:/... -> C:/...)
  const encodedPath = join(workDir, encodeURIComponent('캡처 테스트.png'));
  const encodedRes = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(encodedPath)}`
  );
  assert.equal(encodedRes.status, 200);
  assert.deepEqual(encodedRes.body, TINY_PNG);

  const winLeadingSlash = normalizeMediaPathInput('</C:/IMO/split-test/ld2-menu.png>', { isWin: true });
  assert.equal(winLeadingSlash.ok, true);
  assert.equal(winLeadingSlash.path, 'C:/IMO/split-test/ld2-menu.png');

  const winMultiSlash = normalizeMediaPathInput('///C:\\IMO\\ld2-menu.png', { isWin: true });
  assert.equal(winMultiSlash.ok, true);
  assert.equal(winMultiSlash.path, 'C:\\IMO\\ld2-menu.png');

  // 3. Local Mac node security: reject .txt, .env, .svg, and .png symlink -> .txt with 415; missing PNG -> 404
  for (const blockedPath of [txtPath, envPath, svgPath, symlinkPath]) {
    const blockedRes = await httpGetBuffer(
      `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(blockedPath)}`
    );
    assert.equal(blockedRes.status, 415, `expected 415 for ${blockedPath}`);
    assert.ok(!blockedRes.body.toString('utf8').includes('TOP_SECRET_VALUE'));
  }

  const missingLocal = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(join(relSubDir, 'nope.png'))}`
  );
  assert.equal(missingLocal.status, 404);

  // 4. Proxied caller without token must be rejected with 401; Bearer token succeeds
  const unauthProxied = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(pngPath)}`,
    { 'X-Forwarded-For': '203.0.113.10' }
  );
  assert.equal(unauthProxied.status, 401);

  const authProxied = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/media?path=${encodeURIComponent(pngPath)}`,
    { 'X-Forwarded-For': '203.0.113.10', Authorization: `Bearer ${token}` }
  );
  assert.equal(authProxied.status, 200);
  assert.deepEqual(authProxied.body, TINY_PNG);

  // 5. Remote WS node direct auth check
  const remoteUnauth = await httpGetBuffer(
    `http://127.0.0.1:${remotePort}/media?path=${encodeURIComponent(pngPath)}`
  );
  assert.equal(remoteUnauth.status, 401);

  // 6. Hub -> Remote node authenticated media proxy (PNG 200, Korean download header, 415 blocks, 404 missing)
  const remoteViaHub = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/media?path=${encodeURIComponent(pngPath)}&download=1`
  );
  assert.equal(remoteViaHub.status, 200);
  assert.equal(remoteViaHub.headers['content-type'], 'image/png');
  assert.equal(remoteViaHub.headers['x-content-type-options'], 'nosniff');
  assert.equal(remoteViaHub.headers['content-security-policy'], "default-src 'none'");
  assert.match(remoteViaHub.headers['content-disposition'], /attachment; filename=".*\.png"; filename\*=UTF-8''/);
  assert.deepEqual(remoteViaHub.body, TINY_PNG);

  const remoteSymlink = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/media?path=${encodeURIComponent(symlinkPath)}`
  );
  assert.equal(remoteSymlink.status, 415);

  const remoteTxt = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/media?path=${encodeURIComponent(txtPath)}`
  );
  assert.equal(remoteTxt.status, 415);

  const remoteMissing = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/media?path=${encodeURIComponent(join(workDir, 'absent.png'))}`
  );
  assert.equal(remoteMissing.status, 404);

  // 7. Universal uploads (images + arbitrary binary APK/ZIP) & safe multi-node file downloads
  const upLocal = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/uploads?name=${encodeURIComponent('화면 캡처.png')}`,
    TINY_PNG,
    { 'Content-Type': 'image/png' }
  );
  assert.equal(upLocal.status, 201);
  const upLocalJson = JSON.parse(upLocal.body.toString('utf8'));
  assert.equal(upLocalJson.ok, true);
  assert.equal(upLocalJson.nodeId, 'mac');
  assert.equal(upLocalJson.isImage, true);
  assert.equal(upLocalJson.mime, 'image/png');
  assert.ok(upLocalJson.path.startsWith(localUploadDir));
  const fetchedLocalUp = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upLocalJson.previewUrl}`);
  assert.equal(fetchedLocalUp.status, 200);
  assert.deepEqual(fetchedLocalUp.body, TINY_PNG);

  // Disguised SVG as .png is accepted as non-image binary (isImage=false, previewUrl=null) and served strictly as attachment
  const fakeSvgBuf = Buffer.from('<svg><script>alert(1)</script></svg>');
  const upFake = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/uploads?name=fake.png`,
    fakeSvgBuf,
    { 'Content-Type': 'image/png' }
  );
  assert.equal(upFake.status, 201);
  const upFakeJson = JSON.parse(upFake.body.toString('utf8'));
  assert.equal(upFakeJson.isImage, false);
  assert.equal(upFakeJson.previewUrl, null);
  const dlFake = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upFakeJson.downloadUrl}`);
  assert.equal(dlFake.status, 200);
  assert.equal(dlFake.headers['content-type'], 'application/octet-stream');
  assert.equal(dlFake.headers['x-content-type-options'], 'nosniff');
  assert.equal(dlFake.headers['content-security-policy'], "default-src 'none'");
  assert.match(dlFake.headers['content-disposition'], /^attachment;/);
  assert.deepEqual(dlFake.body, fakeSvgBuf);

  // Arbitrary binary upload (e.g. .apk) on local Mac AND remote WS node -> HEAD + GET download exact bytes
  const fakeApkBuf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x08, 0xde, 0xad, 0xbe, 0xef]);
  const upLocalApk = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/uploads?name=${encodeURIComponent('테스트 앱.apk')}`,
    fakeApkBuf,
    { 'Content-Type': 'application/vnd.android.package-archive' }
  );
  assert.equal(upLocalApk.status, 201);
  const upLocalApkJson = JSON.parse(upLocalApk.body.toString('utf8'));
  assert.equal(upLocalApkJson.isImage, false);
  assert.equal(upLocalApkJson.size, fakeApkBuf.length);

  const headLocalApk = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upLocalApkJson.downloadUrl}`, {}, 'HEAD');
  assert.equal(headLocalApk.status, 200);
  assert.equal(Number(headLocalApk.headers['content-length']), fakeApkBuf.length);
  assert.match(headLocalApk.headers['content-disposition'], /attachment; filename=".*\.apk"; filename\*=UTF-8''/);

  const getLocalApk = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upLocalApkJson.downloadUrl}`);
  assert.equal(getLocalApk.status, 200);
  assert.deepEqual(getLocalApk.body, fakeApkBuf);

  // Proxied upload & download require auth
  const upUnauth = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/uploads?name=shot.png`,
    TINY_PNG,
    { 'X-Forwarded-For': '203.0.113.10', 'Content-Type': 'image/png' }
  );
  assert.equal(upUnauth.status, 401);

  const dlUnauth = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upLocalApkJson.downloadUrl}`, {
    'X-Forwarded-For': '203.0.113.10',
  });
  assert.equal(dlUnauth.status, 401);

  const remoteDlDirectUnauth = await httpGetBuffer(
    `http://127.0.0.1:${remotePort}/download?path=${encodeURIComponent(txtPath)}`
  );
  assert.equal(remoteDlDirectUnauth.status, 401);

  // Remote node upload proxy (image + binary APK) -> saves on remote node & downloads cleanly via Hub
  const upRemote = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/uploads?name=${encodeURIComponent('원격 캡처.png')}`,
    TINY_PNG,
    { 'Content-Type': 'image/png' }
  );
  assert.equal(upRemote.status, 201);
  const upRemoteJson = JSON.parse(upRemote.body.toString('utf8'));
  assert.equal(upRemoteJson.ok, true);
  assert.equal(upRemoteJson.nodeId, 'remote');
  assert.equal(upRemoteJson.isImage, true);
  assert.ok(upRemoteJson.path.startsWith(remoteUploadDir));
  const fetchedRemoteUp = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upRemoteJson.previewUrl}`);
  assert.equal(fetchedRemoteUp.status, 200);
  assert.deepEqual(fetchedRemoteUp.body, TINY_PNG);

  const upRemoteApk = await httpPostBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/uploads?name=${encodeURIComponent('원격 빌드.apk')}`,
    fakeApkBuf,
    { 'Content-Type': 'application/octet-stream' }
  );
  assert.equal(upRemoteApk.status, 201);
  const upRemoteApkJson = JSON.parse(upRemoteApk.body.toString('utf8'));
  assert.equal(upRemoteApkJson.isImage, false);
  const headRemoteApk = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upRemoteApkJson.downloadUrl}`, {}, 'HEAD');
  assert.equal(headRemoteApk.status, 200);
  assert.equal(Number(headRemoteApk.headers['content-length']), fakeApkBuf.length);
  const getRemoteApk = await httpGetBuffer(`http://127.0.0.1:${hubPort}${upRemoteApkJson.downloadUrl}`);
  assert.equal(getRemoteApk.status, 200);
  assert.deepEqual(getRemoteApk.body, fakeApkBuf);

  // Line-number suffix paths like `foo.txt:1` or `foo.txt:10:5` resolve cleanly on local & remote download endpoints
  const dlLineLocal = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/mac/files?path=${encodeURIComponent(`${txtPath}:1`)}`
  );
  assert.equal(dlLineLocal.status, 200);
  assert.equal(dlLineLocal.body.toString('utf8'), 'TOP_SECRET_VALUE');

  const dlLineRemote = await httpGetBuffer(
    `http://127.0.0.1:${hubPort}/api/nodes/remote/files?path=${encodeURIComponent(`${txtPath}:113`)}`
  );
  assert.equal(dlLineRemote.status, 200);
  assert.equal(dlLineRemote.body.toString('utf8'), 'TOP_SECRET_VALUE');

  // Sensitive file download blocking (403 on local & remote for .env, .pem, and symlink -> .env)
  for (const sensitivePath of [envPath, pemPath, envSymlinkPath]) {
    const locBlocked = await httpGetBuffer(
      `http://127.0.0.1:${hubPort}/api/nodes/mac/files?path=${encodeURIComponent(sensitivePath)}`
    );
    assert.equal(locBlocked.status, 403, `expected 403 local for ${sensitivePath}`);

    const remBlocked = await httpGetBuffer(
      `http://127.0.0.1:${hubPort}/api/nodes/remote/files?path=${encodeURIComponent(sensitivePath)}`
    );
    assert.equal(remBlocked.status, 403, `expected 403 remote for ${sensitivePath}`);
  }

  // Native Codex Vision input extraction for managed upload paths only
  const codexInput = buildCodexUserInput(
    [
      '이 화면 확인해줘',
      '![mac](/Users/me/.agent-cord/uploads/1-abc-shot.png)',
      '![win](</C:/Users/me/.agent-cord/uploads/2-def-win.png>)',
      '![web](https://example.com/pic.png)',
      '![other](/tmp/random.png)',
    ].join('\n')
  );
  assert.equal(codexInput.length, 3);
  assert.equal(codexInput[0].type, 'text');
  assert.deepEqual(codexInput[1], { type: 'localImage', path: '/Users/me/.agent-cord/uploads/1-abc-shot.png' });
  assert.deepEqual(codexInput[2], { type: 'localImage', path: 'C:/Users/me/.agent-cord/uploads/2-def-win.png' });
});
