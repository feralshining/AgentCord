#!/usr/bin/env node
/**
 * Zero-setup AgentCord Demo Hub (`npm run demo`).
 * Launches an isolated temporary SQLite DB + mock Codex & Antigravity providers
 * with pre-seeded multi-model, GOAL v2, Handoff, and Usage Dashboard data.
 * Never reads or modifies ~/.agent-cord/.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLocalNodeId } from '../src/config.mjs';
import { formatHandoffCardMarkdown } from '../src/commands.mjs';
import { createHubServer } from '../src/hub.mjs';
import { CordStore } from '../src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const MOCK_CODEX = join(REPO_ROOT, 'test', 'mock-codex.mjs');
const MOCK_AGY = join(REPO_ROOT, 'test', 'mock-agy.mjs');

chmodSync(MOCK_CODEX, 0o755);
chmodSync(MOCK_AGY, 0o755);

function parseDemoArgs(argv) {
  let port = Number(process.env.AGENT_CORD_DEMO_PORT || 4879);
  let token = process.env.AGENT_CORD_DEMO_TOKEN || 'agent-cord-demo-token';
  let quiet = false;
  for (const arg of argv) {
    if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p >= 0) port = p;
    } else if (arg.startsWith('--token=')) {
      token = arg.slice('--token='.length).trim() || token;
    } else if (arg === '--quiet' || arg === '-q') {
      quiet = true;
    }
  }
  return { port, token, quiet };
}

export async function startDemoHub({ port = 4879, token = 'agent-cord-demo-token', quiet = false } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-cord-demo-'));
  const localId = detectLocalNodeId();
  const shortMap = { mac: 'MAC', win: 'WIN', linux: 'LNX' };
  const osMap = { mac: 'macos', win: 'windows', linux: 'linux' };
  const labelMap = { mac: 'macOS (Demo)', win: 'Windows (Demo)', linux: 'Linux (Demo)' };

  const store = new CordStore(join(workDir, 'cord.db'));

  // 1. Multi-model arena channel (Codex + Gemini + Claude with groupSync ON)
  const arena = store.createChannel({
    name: 'multi-model-arena',
    slug: 'multi-model-arena',
    nodeId: localId,
    cwd: workDir,
    models: ['gpt-5.3-codex', 'agy:gemini-2.5-pro', 'agy:claude-opus-4-6'],
    effort: 'medium',
    groupSync: true,
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
    topic: 'Codex · Gemini · Claude 동시 병렬 비교 & 단톡 맥락 공유(groupSync) 데모 채널',
  });

  // Seed an older 10-day-old message FIRST (chronological seq=1) so "오늘" vs "최근 7일" vs "전체" tabs visibly differ
  const oldMsg = store.appendMessage({
    channelId: arena.id,
    authorId: `codex-${localId}-gpt-5.2-codex`,
    authorName: `Codex · ${shortMap[localId]}`,
    authorKind: 'codex',
    nodeId: localId,
    model: 'gpt-5.2-codex',
    content: '초기 벤치마크 검증을 완료했습니다. (기간별 로컬 통계 비교용 10일 전 기록)',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 310_000, inputTokens: 260_000, outputTokens: 50_000, cachedInputTokens: 180_000 } },
    durationMs: 5100,
  });
  store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(Date.now() - 10 * 86400_000, oldMsg.id);

  store.appendMessage({
    channelId: arena.id,
    authorId: 'owner',
    authorName: 'Owner',
    authorKind: 'owner',
    content: 'SQLite WAL 모드에서 동시 쓰기 경합을 줄이면서 멀티 모델 스트리밍 이벤트를 처리하는 구조를 제안해줘.',
    status: 'completed',
  });

  const demoBatchId = 'demo-batch-1';
  store.appendMessage({
    channelId: arena.id,
    authorId: `codex-${localId}-gpt-5.3-codex`,
    authorName: `Codex · ${shortMap[localId]}`,
    authorKind: 'codex',
    nodeId: localId,
    model: 'gpt-5.3-codex',
    batchId: demoBatchId,
    content:
      '### 핵심 설계안 (Codex)\n' +
      '- **단일 프로세스 직렬 쓰기 + 250ms 디바운스 영속화**: 스트리밍 델타는 메모리 버퍼에서 WebSocket으로 즉시 브로드캐스트하고, SQLite `UPDATE`는 250ms 간격으로 묶어 쓰기 경합을 제거합니다.\n' +
      '- **단조 시퀀스(`seq`) 워터마크**: 병렬 턴에서도 각 모델이 `promptMsg.seq` 기준으로 타 모델 발언만 델타 주입받을 수 있습니다.\n' +
      '- `busy_timeout=5000` + `journal_mode=WAL` 조합으로 읽기/쓰기 블로킹을 최소화합니다.',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 420_000, inputTokens: 350_000, outputTokens: 70_000, cachedInputTokens: 260_000 } },
    durationMs: 4200,
  });

  store.appendMessage({
    channelId: arena.id,
    authorId: `agy-${localId}-agy:gemini-2.5-pro`,
    authorName: `Antigravity · ${shortMap[localId]}`,
    authorKind: 'agy',
    nodeId: localId,
    model: 'agy:gemini-2.5-pro',
    batchId: demoBatchId,
    content:
      '### 아키텍처 보완 (Gemini 2.5 Pro)\n' +
      '- **Warm Stream-JSON 워커 풀**: 매 턴마다 CLI 프로세스를 새로 띄우지 않고 유휴 타임아웃까지 워커를 재사용해 콜드 스타트를 없앱니다.\n' +
      '- **백프레셔 보호**: WebSocket 클라이언트가 느릴 때는 `bufferedAmount` 상한을 체크하고, 복구 시 `GET /api/channels/:id/messages`로 누락분을 재동기화합니다.\n' +
      '#### 권장 체크포인트\n' +
      '- 허브 재시작 시 `status = "streaming"` 레코드를 `interrupted`로 안전 복구하세요.',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 185_000, inputTokens: 150_000, outputTokens: 35_000, cacheReadTokens: 105_000 } },
    durationMs: 3100,
  });

  store.appendMessage({
    channelId: arena.id,
    authorId: `agy-${localId}-agy:claude-opus-4-6`,
    authorName: `Antigravity · ${shortMap[localId]}`,
    authorKind: 'agy',
    nodeId: localId,
    model: 'agy:claude-opus-4-6',
    batchId: demoBatchId,
    content:
      '### 리스크 · 엣지케이스 리뷰 (Claude Opus 4.6)\n' +
      '- **실패 시 워터마크 오염 방지**: `modelSeenSeq`는 반드시 `turn/start` 성공 직후에만 갱신해야 네트워크 장애 시 미전달 메시지를 건너뛰지 않습니다.\n' +
      '- **토큰 집계 정확도**: Codex의 누적 `totalTokens`를 그대로 합산하면 턴이 쌓일수록 기하급수적으로 부풀려지므로 `(channel_id, model)` 단조 델타 계산이 필수입니다.',
    status: 'completed',
    tokenUsage: { total: { totalTokens: 142_000, inputTokens: 118_000, outputTokens: 24_000, cacheReadTokens: 76_000 } },
    durationMs: 3600,
  });

  // 2. Autonomous GOAL v2 showcase channel
  const goalCh = store.createChannel({
    name: 'goal-autonomy',
    slug: 'goal-autonomy',
    nodeId: localId,
    cwd: workDir,
    models: ['gpt-5.3-codex'],
    effort: 'high',
    autoGoal: true,
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
    topic: '🎯 오토 GOAL v2 자율 완료 · 체크리스트 · --verify · 독립 Critic 게이트 체험 채널',
  });
  store.appendMessage({
    channelId: goalCh.id,
    authorId: 'system',
    authorName: 'System',
    authorKind: 'system',
    content:
      '🎯 이 채널은 **오토 GOAL**이 켜져 있습니다. 일반 메시지를 입력하거나 `/goal --verify "echo ok" 테스트 목표`를 보내 자율 실행·검증 루프를 체험해 보세요.',
    status: 'completed',
  });

  // 3. Compressed Context Handoff showcase channel
  const handoffCh = store.createChannel({
    name: 'context-handoff',
    slug: 'context-handoff',
    nodeId: localId,
    cwd: workDir,
    models: ['agy:claude-sonnet-4-6'],
    effort: 'medium',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
    topic: '📦 /handoff 컨텍스트 압축 인계 카드 체험 채널',
  });
  const handoffSummary = [
    '### 🎯 원래 목표 & 진행 현황',
    '- 멀티 모델 허브의 SQLite WAL 및 스트리밍 성능 검증',
    '- [x] `node:sqlite` 단조 토큰 델타 집계 구현',
    '- [x] 병렬 `groupSync` 워터마크 설계 및 E2E 통과',
    '- [ ] 프로덕션 배포 체크리스트 최종 검토',
    '',
    '### 📌 확정된 사실 · 핵심 증거',
    '- `npm test` 100% 통과, 런타임 외부 의존성 2개(`@modelcontextprotocol/sdk`, `ws`) 유지',
    '',
    '### ➡️ 다음 세션에서 즉시 이어할 작업',
    '1. 배포 전 보안·권한 설정을 최종 점검하세요.',
  ].join('\n');
  store.appendMessage({
    channelId: handoffCh.id,
    authorId: 'system',
    authorName: 'System',
    authorKind: 'system',
    content: formatHandoffCardMarkdown({
      sourceChannel: { slug: 'multi-model-arena', nodeId: localId },
      modeUsed: 'ai',
      summary: handoffSummary,
      stats: {
        messageCount: 48,
        filesCount: 7,
        rawChars: 184_000,
        summaryChars: handoffSummary.length,
        compressionPct: 99,
      },
      instructions: '보안·배포 체크리스트부터 바로 이어서 검토해 주세요.',
    }),
    status: 'completed',
  });

  // Make #multi-model-arena the default landing channel when opening the Demo Web UI
  store.db.prepare('UPDATE channels SET updated_at = ? WHERE id = ?').run(Date.now() + 2000, arena.id);

  const config = {
    version: 1,
    host: '127.0.0.1',
    port,
    tailscaleIp: '127.0.0.1',
    authToken: token,
    defaults: {
      model: 'gpt-5.3-codex',
      effort: 'medium',
      serviceTier: 'default',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    },
    nodes: {
      [localId]: {
        id: localId,
        label: labelMap[localId],
        short: shortMap[localId],
        os: osMap[localId],
        transport: 'stdio',
        codexBin: MOCK_CODEX,
        agyBin: MOCK_AGY,
        defaultCwd: workDir,
        enabled: true,
      },
    },
  };

  const hub = createHubServer({
    config,
    store,
    writePid: false,
    logger: quiet ? { info: () => {}, warn: () => {}, error: () => {} } : console,
  });
  await hub.start();
  const actualPort = hub.server.address()?.port || port;
  config.port = actualPort;

  await hub.engine.nodes.get(localId).ensureReady(5000);
  await hub.engine.agyNodes.get(localId).ensureReady();
  await hub.engine.getUsageSnapshot({ force: true, range: 'today' });

  const cleanup = async () => {
    try {
      await hub.stop();
    } catch {
      // ignore
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  if (!quiet) {
    console.log('');
    console.log('==============================================================');
    console.log('  AgentCord Demo Hub is LIVE (Zero API keys / Zero setup)');
    console.log('==============================================================');
    console.log(`  Web UI  : http://127.0.0.1:${actualPort}/`);
    console.log(`  API     : http://127.0.0.1:${actualPort}/api/usage?refresh=1&range=all`);
    console.log(`  MCP CLI : node scripts/mcp-config.mjs --demo`);
    console.log('  Try     : Send a message in #multi-model-arena, run /relay 4 ...,');
    console.log('            open Usage Dashboard (/usage), or click Handoff (/handoff).');
    console.log('  Press Ctrl+C to stop and clean up temporary demo data.');
    console.log('==============================================================');
    console.log(`DEMO_READY http://127.0.0.1:${actualPort}/`);
  }

  return { hub, store, workDir, port: actualPort, token, cleanup };
}

const isDirectEntry = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (isDirectEntry || process.argv[1]?.endsWith('demo.mjs')) {
  const opts = parseDemoArgs(process.argv.slice(2));
  const instance = await startDemoHub(opts);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await instance.cleanup();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
