import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const GOAL_COMPLETE_MARKER = '<!-- GOAL_COMPLETE -->';
export const GOAL_BLOCKED_MARKER = '<!-- GOAL_BLOCKED -->';
export const RELAY_DONE_MARKER = '<!-- RELAY_DONE -->';
export const DEFAULT_GOAL_MAX_ROUNDS = 15;
export const MAX_GOAL_ROUNDS = 30;

export function hasStandaloneMarker(text, marker) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .some((line) => line.trim() === marker);
}

export const EXECUTION_MODES = new Set([
  'plan',
  'goal',
  'boost',
  'review',
  'grill',
  'debug',
  'teamwork',
  'tldr',
  'relay',
]);

const MODE_ALIASES = {
  plan: 'plan',
  goal: 'goal',
  boost: 'boost',
  review: 'review',
  'grill-me': 'grill',
  grill: 'grill',
  debug: 'debug',
  teamwork: 'teamwork',
  tldr: 'tldr',
  summarize: 'tldr',
  relay: 'relay',
};

export const MODE_BADGES = {
  plan: 'PLAN',
  goal: 'GOAL',
  boost: 'BOOST',
  review: 'REVIEW',
  grill: 'GRILL-ME',
  debug: 'DEBUG',
  teamwork: 'TEAMWORK',
  tldr: 'TLDR',
  relay: 'RELAY',
};

/**
 * Parse a leading execution-mode or skill invocation from a chat message,
 * even when preceded by one or more @mentions (e.g. "@mac @win /relay 6 topic").
 * Returns null for ordinary messages or paths like "/Users/foo/bar".
 */
const LEADING_MENTIONS_RE = /^(?:@[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}\s+)+/u;

export function parseLeadingInvocation(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  const text = trimmed.replace(LEADING_MENTIONS_RE, '').trim();
  if (!text) return null;

  // /skill <name> [rest]
  const skillSlash = /^\/skill(?:\s+([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?)?$/i.exec(text);
  if (skillSlash) {
    return {
      kind: 'skill',
      skill: (skillSlash[1] || '').trim(),
      rest: (skillSlash[2] || '').trim(),
    };
  }

  // $<skill-name> [rest] (require letter/digit after $ so $100 doesn't trigger)
  const skillDollar = /^\$([a-zA-Z][a-zA-Z0-9._-]{1,63})(?:\s+([\s\S]*))?$/.exec(text);
  if (skillDollar) {
    return {
      kind: 'skill',
      skill: skillDollar[1].trim(),
      rest: (skillDollar[2] || '').trim(),
    };
  }

  // /<mode> [rest]
  const modeMatch = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (modeMatch) {
    const key = modeMatch[1].toLowerCase();
    const mode = MODE_ALIASES[key];
    if (mode) {
      return {
        kind: 'mode',
        mode,
        rest: (modeMatch[2] || '').trim(),
      };
    }
  }

  return null;
}

export function normalizeMode(mode) {
  if (!mode) return null;
  const key = String(mode).trim().toLowerCase();
  return MODE_ALIASES[key] || null;
}

export function maxEffortForModel(catalog, modelId) {
  const entry = (catalog || []).find((m) => m.id === modelId);
  const supported = (entry?.supportedReasoningEfforts || [])
    .map((e) => (typeof e === 'string' ? e : e.reasoningEffort))
    .filter(Boolean);
  const ladder = ['ultra', 'max', 'xhigh', 'high', 'medium', 'low'];
  if (supported.length > 0) {
    for (const level of ladder) {
      if (supported.includes(level)) return level;
    }
    return supported[supported.length - 1];
  }
  return 'max';
}

export function parseReviewTarget(arg) {
  const raw = String(arg || '').trim();
  if (!raw) return { type: 'uncommittedChanges' };
  const branchPrefix = /^branch:(.+)$/i.exec(raw);
  if (branchPrefix) return { type: 'baseBranch', branch: branchPrefix[1].trim() };
  const commitPrefix = /^commit:([0-9a-f]{6,40})$/i.exec(raw);
  if (commitPrefix) return { type: 'commit', sha: commitPrefix[1].trim() };
  if (/^[0-9a-f]{7,40}$/i.test(raw)) return { type: 'commit', sha: raw };
  if (/^[a-zA-Z0-9._/-]+$/.test(raw) && !raw.includes('..') && raw.length <= 80 && !raw.includes('.')) {
    return { type: 'baseBranch', branch: raw };
  }
  return { type: 'custom', instructions: raw };
}

export function captureGitDiffSnippet(cwd, maxChars = 10_000) {
  if (!cwd || !existsSync(cwd)) return '';
  try {
    const status = execFileSync('git', ['status', '--short'], { cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const diff = execFileSync('git', ['diff', '--stat'], { cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const patch = execFileSync('git', ['diff', 'HEAD'], { cwd, encoding: 'utf8', timeout: 4000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .slice(0, maxChars);
    const parts = [];
    if (status) parts.push(`### git status --short\n\`\`\`\n${status}\n\`\`\``);
    if (diff) parts.push(`### git diff --stat\n\`\`\`\n${diff}\n\`\`\``);
    if (patch) parts.push(`### git diff HEAD (truncated to ${maxChars} chars)\n\`\`\`diff\n${patch}\n\`\`\``);
    return parts.join('\n\n');
  } catch {
    return '';
  }
}

/**
 * Compact digest of prior channel messages injected when a model starts a brand-new thread
 * inside a channel that already has conversation history (e.g. switching models mid-channel
 * or @mentioning a new peer model).
 */
export function buildHistoryCarryover(messages, { channelSlug = 'channel', afterSeq = 0, maxMessages = 16, maxChars = 12_000 } = {}) {
  const eligible = (messages || []).filter(
    (m) =>
      m &&
      (m.seq || 0) > afterSeq &&
      m.authorKind !== 'system' &&
      (m.status === 'completed' || m.status === 'interrupted') &&
      String(m.content || '').trim().length > 0
  );
  if (eligible.length === 0) return '';

  const recent = eligible.slice(-maxMessages);
  const lines = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    const who = m.model ? `${m.authorName} (${m.model})` : m.authorName || m.authorKind;
    const statusTag = m.status === 'interrupted' ? ' [interrupted]' : '';
    const body = String(m.content || '').trim();
    const perMsgLimit = i === recent.length - 1 || m.authorKind !== 'codex' ? 4000 : 1800;
    const clipped = body.length > perMsgLimit ? `${body.slice(0, perMsgLimit)}\n... (truncated)` : body;
    const block = `--- #${m.seq} ${who}${statusTag} ---\n${clipped}`;
    if (total + block.length > maxChars && lines.length > 0) break;
    lines.unshift(block);
    total += block.length;
  }
  if (lines.length === 0) return '';
  return (
    `[Channel history from #${channelSlug} prior to your first turn — you are joining/continuing this conversation]\n` +
    `${lines.join('\n\n')}\n` +
    `[End of channel history]\n\n`
  );
}

/**
 * Build a compact group-chat context delta for an existing model thread containing ONLY
 * messages posted in the channel since that model's previous prompt (excluding its own replies).
 * Keeps multi-model channels (e.g. Codex + AGY) aware of each other's responses naturally.
 */
export function buildGroupContextDelta(
  messages,
  {
    channelSlug = 'channel',
    targetModel = '',
    participants = [],
    afterSeq = 0,
    beforeSeq = Infinity,
    hasMultipleModels = false,
    maxMessages = 12,
    maxChars = 6_000,
  } = {}
) {
  const selfModel = String(targetModel || '').trim();
  const isResponder = (k) => k === 'codex' || k === 'agy';

  const candidates = (messages || []).filter((m) => {
    if (!m) return false;
    const seq = Number(m.seq || 0);
    if (seq <= afterSeq || seq >= beforeSeq) return false;
    if (m.authorKind === 'system') return false;
    if (m.status !== 'completed' && m.status !== 'interrupted') return false;
    if (!String(m.content || '').trim()) return false;
    // Never feed a model its own previous reply
    if (isResponder(m.authorKind) && selfModel && m.model === selfModel) return false;
    return true;
  });

  if (candidates.length === 0) return '';

  // In single-model rooms where no peer model has spoken, avoid injecting personal channel memos
  const hasPeerModelSpeech = candidates.some((m) => isResponder(m.authorKind) && m.model !== selfModel);
  if (!hasPeerModelSpeech && !hasMultipleModels) return '';

  const peerList = [...new Set((participants || []).filter(Boolean))];
  const rosterNote =
    peerList.length > 1
      ? ` (당신: ${selfModel || 'model'} · 참여 모델: ${peerList.join(', ')})`
      : selfModel
        ? ` (당신: ${selfModel})`
        : '';
  const prefix =
    `[그룹채팅 최근 타 참여자 발언 — #${channelSlug}${rosterNote}]\n` +
    `아래는 당신의 직전 턴 이후 같은 채널에서 다른 모델·참여자가 남긴 발언입니다. 중복 설명을 줄이고 상대의 분석·결론·의견을 자연스럽게 참고·보완·반박하며 사용자의 새 메시지에 답하세요.\n`;
  const footer = `\n[그룹채팅 발언 끝]\n\n`;
  const safeMaxChars = Math.max(80, Number(maxChars) || 6_000);
  const blocksBudget = Math.max(40, safeMaxChars - prefix.length - footer.length);

  const recent = candidates.slice(-maxMessages);
  const blocks = [];
  let total = 0;
  const omitSuffix = '\n... (생략됨)';
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    const who = m.model ? `${m.authorName} [${m.model}]` : m.authorName || m.authorKind;
    const statusTag = m.status === 'interrupted' ? ' [중단됨]' : '';
    const body = String(m.content || '').trim();
    const header = `--- #${m.seq} ${who}${statusTag} ---\n`;
    const sepLen = blocks.length > 0 ? 2 : 0;
    const remaining = blocksBudget - total - sepLen;
    if (blocks.length > 0 && remaining < header.length + 24) break;

    const defaultLimit = i === recent.length - 1 ? 2400 : 1400;
    const maxBodyForBudget = Math.max(16, remaining - header.length);
    let clipped;
    if (body.length <= Math.min(defaultLimit, maxBodyForBudget)) {
      clipped = body;
    } else if (blocks.length === 0) {
      const keep = Math.max(12, Math.min(defaultLimit, maxBodyForBudget - omitSuffix.length));
      clipped = `${body.slice(0, keep)}${omitSuffix}`;
    } else {
      const stdClipped = body.length > defaultLimit ? `${body.slice(0, defaultLimit)}${omitSuffix}` : body;
      if (header.length + stdClipped.length > remaining) break;
      clipped = stdClipped;
    }

    const block = `${header}${clipped}`;
    if (blocks.length > 0 && total + sepLen + block.length > blocksBudget) break;
    blocks.unshift(block);
    total += sepLen + block.length;
  }

  if (blocks.length === 0) return '';

  return `${prefix}${blocks.join('\n\n')}${footer}`;
}

const TEAMWORK_ROLES = [
  {
    title: '설계 · 구현 리드',
    focus: '핵심 아키텍처, 파일 변경 범위, 최소·명확한 구현안과 단계별 실행 계획을 제시하세요.',
  },
  {
    title: '보안 · 엣지케이스 리뷰어',
    focus: '동시성·인증·예외 처리·성능 병목·회귀 리스크와 놓치기 쉬운 엣지케이스를 비판적으로 점검하세요.',
  },
  {
    title: 'UX · 검증 · 테스트 담당',
    focus: '사용자 경험, API/UI 일관성, 자동화 테스트 케이스, 실제 검증 시나리오와 완료 기준을 설계하세요.',
  },
  {
    title: '대안 아키텍트',
    focus: '더 단순하거나 확장성 높은 대안 접근법과 트레이드오프를 비교 제시하세요.',
  },
];

export function buildModePrompt({
  mode,
  userPrompt,
  channel,
  roleIndex = 0,
  roleTotal = 1,
  reviewTarget = null,
  gitDiff = '',
  goalRound = 1,
  goalMaxRounds = DEFAULT_GOAL_MAX_ROUNDS,
  goalVerifyCmd = null,
  goalCriticEnabled = true,
  historyDigest = '',
}) {
  const body = String(userPrompt || '').trim();
  switch (mode) {
    case 'plan':
      return (
        `[PLAN MODE — READ-ONLY]\n` +
        `절대 파일을 수정하거나 파괴적인 명령을 실행하지 마세요. 코드베이스/컨텍스트를 조사한 뒤 아래 형식으로 실행 계획을 작성하세요:\n` +
        `1. 목표 및 핵심 전제\n2. 변경 대상 파일과 구체적 수정 내용\n3. 단계별 실행 순서\n4. 리스크 · 엣지케이스 · 대안\n5. 검증 방법(테스트/확인 기준)\n` +
        `불명확한 결정 사항이 있으면 마지막에 간결히 질문하세요.\n\n` +
        `요청:\n${body}`
      );
    case 'goal': {
      const verifyLine = goalVerifyCmd
        ? `- 필수 검증 명령: 완료 선언 전 반드시 \`${goalVerifyCmd}\` 를 실행해 오류 없이(exit 0) 통과시켜야 합니다.\n`
        : '';
      const criticLine = goalCriticEnabled
        ? `- 주의: \`${GOAL_COMPLETE_MARKER}\` 를 출력하면 Hub의 **독립 검증 게이트(Critic)**가 실제 실행 근거·누락 여부를 심사하며, 미달 시 보완 지시와 함께 자동으로 다음 라운드로 되돌려 보냅니다.\n`
        : '';
      return (
        `[GOAL MODE — Persistent Autonomous Execution · Round ${goalRound}/${goalMaxRounds}]\n` +
        `당신은 사용자가 추가 지시를 하지 않아도 목표를 끝까지 완수하는 자율 실행 모드에 있습니다.\n` +
        `절대 규칙:\n` +
        `- "이렇게 진행할까요?", "확인 후 진행하겠습니다", "미검증으로 남습니다" 같은 조기 질문/중간 보고만으로 멈추지 마세요. 승인된 범위 안에서 지금 바로 조사·명령 실행·파일 수정·실검증까지 밀어붙이세요.\n` +
        `- 1라운드에서 먼저 목표의 완료 조건을 Markdown 체크리스트(\`- [ ] 1. ...\`)로 분해하고, 매 라운드 끝마다 완료 항목을 \`- [x]\`로 갱신하세요.\n` +
        `- 오류가 나면 포기하지 말고 원인을 진단해 수정하고 다시 검증하세요.\n` +
        verifyLine +
        criticLine +
        `- **모든 체크리스트가 \`- [x]\` 이고 실제 실행/출력 근거로 검증되었을 때만** 응답 맨 마지막 줄에 정확히 \`${GOAL_COMPLETE_MARKER}\` 를 단독 출력하세요.\n` +
        `- 외부 계정 로그인·결제·물리적 현장 승인·파괴적 권한 등 도구로 절대 해결 불가능한 사유로 막힌 경우에만 사유와 필요 조치를 적고 마지막 줄에 \`${GOAL_BLOCKED_MARKER}\` 를 출력하세요.\n` +
        `- 아직 남은 \`- [ ]\` 항목이 있으면 마커를 출력하지 마세요(Hub가 자동으로 다음 라운드를 이어갑니다).\n\n` +
        `목표:\n${body}`
      );
    }
    case 'boost':
      return (
        `[BOOST MODE — Deep Reasoning & Rigorous Verification]\n` +
        `최고 수준의 추론 깊이로 접근하세요. 가정·반론·엣지케이스·성능·보안을 다각도로 검토하고, 추측 대신 실제 코드/명령 근거로 엄격하게 검증한 뒤 명확하고 완성도 높게 답하세요.\n\n` +
        `요청:\n${body}`
      );
    case 'review': {
      const targetDesc =
        reviewTarget?.type === 'baseBranch'
          ? `브랜치 \`${reviewTarget.branch}\` 대비 변경분`
          : reviewTarget?.type === 'commit'
            ? `커밋 \`${reviewTarget.sha}\` 변경분`
            : reviewTarget?.type === 'custom'
              ? reviewTarget.instructions
              : '현재 작업 트리의 미커밋 변경분(uncommitted changes)';
      const diffBlock = gitDiff ? `\n\n${gitDiff}` : '';
      return (
        `[REVIEW MODE — READ-ONLY]\n` +
        `파일을 수정하지 말고 엄격한 코드 리뷰를 수행하세요. 대상: ${targetDesc}\n` +
        `심각도 순(Critical / Serious / Minor)으로 버그, 보안 취약점, 회귀 위험, 누락된 엣지케이스·테스트를 파일명·줄 번호·근거·수정 제안과 함께 보고하세요. 문제가 없으면 "주요 결함 없음"과 잔여 검증 범위를 명시하세요.${diffBlock}\n\n` +
        (body ? `추가 지시:\n${body}` : '')
      );
    }
    case 'grill':
      return (
        `[GRILL-ME MODE — Interactive Design Interview]\n` +
        `지금 당장 코드를 작성하거나 수정하지 마세요. 아래 주제/계획의 모호한 점, 숨겨진 가정, 아키텍처 트레이드오프, 실패 시나리오를 날카롭게 파고들어 한 번에 2~4개의 핵심 질문(권장안 포함)을 던지세요. 사용자가 답하면 합의될 때까지 이어서 정리합니다.\n\n` +
        `주제:\n${body}`
      );
    case 'debug':
      return (
        `[DEBUG MODE — Root Cause Analysis]\n` +
        `추측으로 코드를 먼저 고치지 마세요. 반드시 아래 순서로 진행하세요:\n` +
        `1. 증상 정리 및 재현/로그·코드 증거 수집\n2. 가능한 원인 가설 2~3개와 검증 결과\n3. 확정된 근본 원인(파일·줄·메커니즘)\n4. 최소 범위 수정(또는 수정 제안) 및 회귀 테스트 검증\n\n` +
        `증상/이슈:\n${body}`
      );
    case 'teamwork': {
      const role = TEAMWORK_ROLES[roleIndex % TEAMWORK_ROLES.length];
      return (
        `[TEAMWORK MODE — Role ${roleIndex + 1}/${roleTotal}: ${role.title}]\n` +
        `현재 #${channel?.slug || 'channel'} 채널에서 총 ${roleTotal}개 모델이 역할을 나눠 병렬로 협업 중입니다.\n` +
        `당신의 전담 역할: **${role.title}** — ${role.focus}\n` +
        `다른 모델과 겹치는 일반론 대신 맡은 관점에서 날카롭고 구체적인 산출물을 제시하세요. (병렬 충돌 방지를 위해 명시적 지시 없이 파일을 직접 수정하지 마세요.)\n\n` +
        `공동 과제:\n${body}`
      );
    }
    case 'tldr':
      return (
        `[TLDR MODE — Channel Summary]\n` +
        `아래 채널 대화를 핵심만 빠르게 파악할 수 있도록 정리하세요:\n` +
        `- **한 줄 요약**\n- **확정된 결정 · 변경 사항** (파일/커밋/결과 포함)\n- **미해결 이슈 · 리스크**\n- **다음 액션 체크리스트**\n\n` +
        (historyDigest || '(최근 대화 기록 없음)') +
        (body ? `\n추가 초점: ${body}` : '')
      );
    default:
      return body;
  }
}

export function parseGoalArgs(rest, { defaultRounds = DEFAULT_GOAL_MAX_ROUNDS, maxRoundsOverride = null } = {}) {
  let s = String(rest || '').trim();
  let rounds = maxRoundsOverride != null ? Number(maxRoundsOverride) : Number(defaultRounds);
  let verifyCmd = null;
  let criticModel = null;
  let criticEnabled = true;

  // Parse leading optional flags in any order:
  //   /goal 20 ... | /goal --rounds 20 --verify "npm test" --critic gpt-6.3-astra --no-critic ...
  let progressed = true;
  while (progressed && s) {
    progressed = false;

    const noCritic = /^--no-critic(?:\s+|$)/i.exec(s);
    if (noCritic) {
      criticEnabled = false;
      s = s.slice(noCritic[0].length).trimStart();
      progressed = true;
      continue;
    }

    const roundsFlag = /^(?:--rounds|-r)(?:=|\s+)(\d{1,2})(?:\s+|$)/i.exec(s);
    if (roundsFlag) {
      rounds = Number(roundsFlag[1]);
      s = s.slice(roundsFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const verifyQuoted = /^--verify(?:=|\s+)(?:"([^"]+)"|'([^']+)')(?:\s+|$)/i.exec(s);
    if (verifyQuoted) {
      verifyCmd = (verifyQuoted[1] ?? verifyQuoted[2] ?? '').trim() || null;
      s = s.slice(verifyQuoted[0].length).trimStart();
      progressed = true;
      continue;
    }
    const verifyBare = /^--verify=(\S+)(?:\s+|$)/i.exec(s);
    if (verifyBare) {
      verifyCmd = verifyBare[1].trim() || null;
      s = s.slice(verifyBare[0].length).trimStart();
      progressed = true;
      continue;
    }

    const criticFlag = /^--critic(?:=|\s+)([a-zA-Z0-9:._-]+)(?:\s+|$)/i.exec(s);
    if (criticFlag) {
      criticModel = criticFlag[1].trim() || null;
      criticEnabled = true;
      s = s.slice(criticFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    // Optional bare leading integer round count (e.g. "/goal 12 refactor auth")
    if (maxRoundsOverride == null && rounds === Number(defaultRounds)) {
      const bareNum = /^(\d{1,2})\s+([\s\S]+)$/.exec(s);
      if (bareNum && Number(bareNum[1]) >= 1 && Number(bareNum[1]) <= MAX_GOAL_ROUNDS) {
        rounds = Number(bareNum[1]);
        s = bareNum[2].trim();
        progressed = true;
      }
    }
  }

  const clampedRounds = Math.min(Math.max(Number(rounds) || DEFAULT_GOAL_MAX_ROUNDS, 1), MAX_GOAL_ROUNDS);
  return {
    objective: s.trim(),
    maxRounds: clampedRounds,
    verifyCmd,
    criticModel,
    criticEnabled,
  };
}

export function extractChecklistStatus(text) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  let done = 0;
  let inFence = false;
  const remaining = [];
  for (const line of lines) {
    if (/^\s*`{3,}/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const checked = /^\s*[-*+]\s+\[[xX]\]\s+(.+)$/.exec(line);
    if (checked) {
      done += 1;
      continue;
    }
    const unchecked = /^\s*[-*+]\s+\[\s\]\s+(.+)$/.exec(line);
    if (unchecked) {
      remaining.push(unchecked[1].trim());
    }
  }
  return { total: done + remaining.length, done, remaining };
}

export function detectEarlyDeferral(text) {
  const cleaned = String(text || '')
    .replace(GOAL_COMPLETE_MARKER, '')
    .replace(GOAL_BLOCKED_MARKER, '')
    .trim();
  if (!cleaned) return '빈 응답으로 완료를 선언했습니다.';
  const tail = cleaned.slice(-420);
  const patterns = [
    { re: /(진행할까요|진행하시겠습니까|계속할까요|계속하시겠습니까|적용할까요|실행할까요|수정할까요)\s*[?？]?\s*$/m, reason: '직접 실행하지 않고 사용자에게 진행 여부를 되물었습니다.' },
    { re: /(승인해\s*주시면|알려\s*주시면\s*(진행|수정|적용)|확인\s*후\s*진행)/i, reason: '자율 실행 대신 사용자 확인을 기다리며 멈췄습니다.' },
    { re: /(미검증으로\s*남|직접\s*(확인|실행|테스트)해\s*주세요|수동으로\s*(확인|실행))/i, reason: '실제 검증을 수행하지 않고 미검증/수동 확인으로 떠넘겼습니다.' },
    { re: /(would you like me to (proceed|continue|implement)|shall i (proceed|continue)|let me know if you want me to)/i, reason: 'Asked user whether to proceed instead of executing autonomously.' },
  ];
  for (const { re, reason } of patterns) {
    if (re.test(tail)) return reason;
  }
  return null;
}

export function buildGoalContinuationPrompt({
  objective,
  round,
  maxRounds,
  remainingChecklist = [],
  criticFeedback = null,
  verifyFailure = null,
  earlyRejectReason = null,
  zeroActionOnPrev = false,
  verifyCmd = null,
}) {
  const parts = [`[GOAL MODE — Auto-Continue Round ${round}/${maxRounds}]`, `원래 목표:\n${objective}`];

  if (earlyRejectReason) {
    parts.push(
      `⚠️ [자동 반려 — 조기 완료 거부]\n사유: ${earlyRejectReason}\n` +
        `사용자에게 되묻거나 계획·요약만 적지 말고, 지금 즉시 필요한 명령 실행·파일 수정·실검증을 직접 수행하세요.`
    );
  }
  if (verifyFailure) {
    parts.push(
      `❌ [필수 검증 명령 실패: \`${verifyCmd || verifyFailure.command}\` (exit ${verifyFailure.exitCode})]\n` +
        `출력:\n\`\`\`\n${String(verifyFailure.output || '(출력 없음)').slice(-2400)}\n\`\`\`\n` +
        `위 실패 원인을 수정하고 검증 명령이 exit 0으로 통과할 때까지 다시 실행하세요.`
    );
  }
  if (criticFeedback) {
    parts.push(
      `🔍 [독립 검증 게이트 반려 — 보완 필수]\n` +
        `독립 심사관이 아직 목표가 완전히 달성·검증되지 않았다고 판정했습니다. 아래 지적 사항을 빠짐없이 해결하고 실제 실행 근거를 남기세요:\n` +
        `${criticFeedback}`
    );
  }
  if (Array.isArray(remainingChecklist) && remainingChecklist.length > 0) {
    parts.push(
      `남은 체크리스트 항목 (${remainingChecklist.length}건):\n` +
        remainingChecklist.slice(0, 12).map((item) => `- [ ] ${item}`).join('\n')
    );
  }
  if (zeroActionOnPrev && !criticFeedback && !verifyFailure && !earlyRejectReason) {
    parts.push(
      `직전 라운드에서 실제 명령 실행이나 파일 수정이 없었습니다. 설명이나 계획 반복을 중단하고 지금 바로 첫 번째 미완료 작업부터 실행하세요.`
    );
  }

  parts.push(
    `지침:\n` +
      `- 중복 설명 없이 바로 남은 작업·수정·검증을 실행하고 최신 체크리스트(\`- [x]\` / \`- [ ]\`)를 갱신하세요.\n` +
      `- 모든 요구사항이 실제 근거로 완료·검증되었을 때만 마지막 줄에 \`${GOAL_COMPLETE_MARKER}\` 를 단독 출력하세요.\n` +
      `- 외부 권한·로그인·결제·사용자 결정 등 도구로 절대 해결 불가한 사유로 막힌 경우에만 사유를 적고 마지막 줄에 \`${GOAL_BLOCKED_MARKER}\` 를 출력하세요.`
  );
  return parts.join('\n\n');
}

export function buildGoalCriticPrompt({
  objective,
  workerReply,
  round,
  maxRounds,
  commandsRun = [],
  filesChanged = [],
  verifyCmd = null,
  verifyResult = null,
}) {
  const cmdBlock = commandsRun.length
    ? commandsRun
        .slice(-20)
        .map((c) => `- \`${String(c.command || '').slice(0, 160)}\` (exit=${c.exitCode ?? '?'})`)
        .join('\n')
    : '(실행된 명령 없음)';
  const fileBlock = filesChanged.length
    ? filesChanged
        .slice(-20)
        .map((f) => `- \`${f}\``)
        .join('\n')
    : '(수정된 파일 없음)';
  const verifyBlock = verifyCmd
    ? `\n필수 검증 명령(\`${verifyCmd}\`) 결과: ${verifyResult ? `exit=${verifyResult.exitCode}` : '실행 확인 필요'}\n`
    : '';

  return (
    `[GOAL VERIFIER GATE — READ-ONLY ADVERSARIAL REVIEW]\n` +
    `당신은 워커 모델이 선언한 목표 완료(\`${GOAL_COMPLETE_MARKER}\`)가 진짜인지 엄격히 심사하는 **독립 검증관**입니다.\n` +
    `절대 파일을 수정하지 마세요. 필요하다면 읽기 전용 명령으로 파일/diff/상태를 직접 확인할 수 있습니다.\n\n` +
    `## 원래 목표\n${objective}\n\n` +
    `## 워커 실행 요약 (현재 ${round}/${maxRounds}라운드)\n` +
    `실행한 명령 (${commandsRun.length}회):\n${cmdBlock}\n\n` +
    `변경한 파일 (${filesChanged.length}건):\n${fileBlock}\n` +
    verifyBlock +
    `\n## 워커의 완료 주장\n${String(workerReply || '').slice(-4500)}\n\n` +
    `## 심사 기준 (하나라도 위반 시 반드시 RETRY 판정)\n` +
    `1. 원래 목표의 모든 요구사항이 실제로 완수되었는가? (일부 생략, 계획만 제시, 나중에 하겠다는 말 금지)\n` +
    `2. 구현/수정/조사 결과가 실제 명령 실행·테스트·출력 근거로 검증되었는가? (추측이나 "미검증" 선언 금지)\n` +
    `3. 실패한 명령(exit != 0)이나 미해결 오류가 방치되지 않았는가?\n` +
    `4. 워커가 직접 할 수 있는 일을 사용자에게 떠넘기거나 되묻고 있지 않은가?\n\n` +
    `## 필수 출력 형식\n` +
    `응답 첫 줄에 정확히 아래 셋 중 하나만 출력하세요:\n` +
    `- \`VERDICT: PASS\` (모든 기준이 실제 근거로 충족됨)\n` +
    `- \`VERDICT: RETRY\` (누락·미검증·오류·조기 완료 발견 -> 바로 아래 줄부터 워커가 다음 라운드에 즉시 실행해야 할 구체적 보완 지시를 번호 목록으로 작성)\n` +
    `- \`VERDICT: BLOCKED\` (외부 권한·로그인·결제·사용자 결정 등 도구로 절대 해결 불가능한 사유가 명확함 -> 차단 사유 1~2줄 요약)`
  );
}

export function parseGoalCriticVerdict(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').trim();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:\*\*|`)?VERDICT\s*:\s*(PASS|RETRY|BLOCKED)\b(?:\*\*|`)?(.*)$/i.exec(lines[i]);
    if (m) {
      const verdict = m[1].toUpperCase();
      const restFirst = (m[2] || '').replace(/^[\s\-:]+/, '').trim();
      const restTail = lines.slice(i + 1).join('\n').trim();
      const feedback = [restFirst, restTail].filter(Boolean).join('\n').trim();
      return { verdict, feedback };
    }
  }
  // Safe fallback: if critic didn't follow format explicitly, avoid false infinite retry unless clearly failing
  if (/\bRETRY\b/i.test(raw) && !/\bPASS\b/i.test(raw)) {
    return { verdict: 'RETRY', feedback: raw.slice(0, 1500) };
  }
  if (/\bBLOCKED\b/i.test(raw) && !/\bPASS\b/i.test(raw)) {
    return { verdict: 'BLOCKED', feedback: raw.slice(0, 1000) };
  }
  return { verdict: 'PASS', feedback: raw.slice(0, 600) };
}

export function parseRelayArgs(rest, defaultRounds = 4) {
  const raw = String(rest || '').trim();
  const strippedLeading = raw.replace(LEADING_MENTIONS_RE, '').trim() || raw;
  const numMatch = /^(\d{1,2})\s+([\s\S]+)$/.exec(strippedLeading);
  if (numMatch) {
    const rounds = Math.min(Math.max(Number(numMatch[1]), 2), 10);
    const topicRaw = numMatch[2].trim();
    const topicClean = topicRaw.replace(LEADING_MENTIONS_RE, '').trim() || topicRaw;
    return { maxRounds: rounds, topic: topicClean };
  }
  return { maxRounds: Math.min(Math.max(defaultRounds, 2), 10), topic: strippedLeading };
}

function parseFrontmatter(mdText) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdText);
  if (!match) return {};
  const out = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[m[1].toLowerCase()] = val;
  }
  return out;
}

export function discoverSkills({ cwd = null, codexSkills = [], home = homedir() } = {}) {
  const roots = [
    ...(cwd
      ? [
          { dir: join(cwd, '.agents', 'skills'), scope: 'project' },
          { dir: join(cwd, '.codex', 'skills'), scope: 'project' },
          { dir: join(cwd, '.claude', 'skills'), scope: 'project' },
        ]
      : []),
    { dir: join(home, '.agents', 'skills'), scope: 'user' },
    { dir: join(home, '.codex', 'skills'), scope: 'user' },
    { dir: join(home, '.claude', 'skills'), scope: 'user' },
    { dir: join(home, '.gemini', 'antigravity', 'builtin', 'skills'), scope: 'builtin' },
  ];

  const byName = new Map();
  for (const { dir, scope } of roots) {
    if (!existsSync(dir)) continue;
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const skillDir = join(dir, entry);
      const skillFile = join(skillDir, 'SKILL.md');
      try {
        if (!statSync(skillDir).isDirectory() || !existsSync(skillFile)) continue;
        const head = readFileSync(skillFile, 'utf8').slice(0, 2048);
        const fm = parseFrontmatter(head);
        const name = (fm.name || entry).trim();
        const key = name.toLowerCase();
        if (!name || byName.has(key)) continue;
        byName.set(key, {
          name,
          description: (fm.description || '').trim().slice(0, 180),
          path: skillFile,
          scope,
        });
      } catch {
        // skip unreadable skill dir
      }
    }
  }

  for (const cs of codexSkills || []) {
    const name = String(cs?.name || '').trim();
    const key = name.toLowerCase();
    if (!name || byName.has(key)) continue;
    byName.set(key, {
      name,
      description: String(cs.description || '').trim().slice(0, 180),
      path: cs.path || null,
      scope: cs.scope || 'codex',
    });
  }

  const scopeRank = { project: 0, user: 1, codex: 2, builtin: 3 };
  return [...byName.values()].sort(
    (a, b) => (scopeRank[a.scope] ?? 9) - (scopeRank[b.scope] ?? 9) || a.name.localeCompare(b.name)
  );
}

export function buildSkillPrompt(skill, userPrompt, maxChars = 6000) {
  let body = '';
  if (skill.path && existsSync(skill.path)) {
    try {
      body = readFileSync(skill.path, 'utf8').slice(0, maxChars).trim();
    } catch {
      body = '';
    }
  }
  const header = `[SKILL: ${skill.name}${skill.path ? ` (${skill.path})` : ''}]\n다음 스킬 지침을 준수하여 요청을 처리하세요.`;
  return `${header}\n\n${body ? `"""\n${body}\n"""\n\n` : ''}요청:\n${String(userPrompt || '').trim() || '(스킬 기본 절차를 안내하고 시작하세요)'}`;
}

const POLICY_ERROR_CODES = new Set([
  'cyberPolicy',
  'bioPolicy',
  'misalignmentPolicyViolation',
  'policyCapacityUnavailable',
  'inferenceHookDenied',
  'tooManyDenials',
  'unauthorized',
]);

const TRANSIENT_ERROR_CODES = new Set([
  'serverOverloaded',
  'internalServerError',
  'flexUnavailable',
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  'rateLimitExceeded',
  'usageLimitExceeded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
  'gatewaySpendLimitExceeded',
]);

function extractCodexErrorCode(codexErrorInfo) {
  if (!codexErrorInfo) return null;
  if (typeof codexErrorInfo === 'string') return codexErrorInfo;
  if (typeof codexErrorInfo === 'object') {
    const keys = Object.keys(codexErrorInfo);
    return keys[0] || null;
  }
  return null;
}

/**
 * Classify Codex / Antigravity turn errors into explicit categories.
 * Policy/safety/access blocks are NEVER retryable and NEVER bypassed; only genuine
 * transient transport/network/server disruptions are marked retryable.
 */
export function classifyTurnError(errInput) {
  const isObj = errInput && typeof errInput === 'object';
  const rawMsg = isObj
    ? String(errInput.message || errInput.error?.message || '')
    : String(errInput || '');
  const details = isObj ? String(errInput.additionalDetails || '') : '';
  const code = isObj ? extractCodexErrorCode(errInput.codexErrorInfo || errInput.error?.codexErrorInfo) : null;
  const combined = `${code || ''} ${rawMsg} ${details}`.trim();
  const lower = combined.toLowerCase();

  const hasPolicyPattern =
    (code && POLICY_ERROR_CODES.has(code)) ||
    /\b(cyber_?policy|bio_?policy|daybreak|misalignmentpolicyviolation|policy_?violation|content_?policy)\b/i.test(lower) ||
    /this content can['’]t be shown|trusted access.*cyber|blocked by .*policy/i.test(lower);

  if (hasPolicyPattern) {
    const label = code || (/daybreak/i.test(lower) ? 'daybreak' : 'cyberPolicy');
    return {
      category: 'policy_blocked',
      code: label,
      message: rawMsg || `서버 정책(${label})으로 응답이 차단되었습니다.`,
      retryable: false,
      userHint:
        `서버 정책(\`${label}\`)으로 응답이 중단되었습니다. 자동 우회·재시도는 수행하지 않으며, 직전까지의 진행 내역을 체크포인트로 보존했습니다. ` +
        `계정 권한(chatgpt.com/cyber)·로그인 상태를 확인하거나 작업 범위를 조정한 뒤 수동으로 이어가세요.`,
    };
  }

  if (code === 'contextWindowExceeded' || /context[_\s-]?window|maximum context length|too many tokens/i.test(lower)) {
    return {
      category: 'context_exceeded',
      code: code || 'contextWindowExceeded',
      message: rawMsg || '컨텍스트 길이를 초과했습니다.',
      retryable: false,
      userHint: '컨텍스트 한도를 초과했습니다. `/compact` 로 스레드를 압축하거나 `/clear` 로 새 스레드를 시작하세요.',
    };
  }

  if (
    (code && RATE_LIMIT_ERROR_CODES.has(code)) ||
    /\b(rate[_\s-]?limit|usage[_\s-]?limit|quota[_\s-]?exceeded|429)\b/i.test(lower)
  ) {
    return {
      category: 'rate_limit',
      code: code || 'rateLimitExceeded',
      message: rawMsg || '요청/사용량 한도에 도달했습니다.',
      retryable: false,
      userHint: '요청 또는 사용량 한도에 도달했습니다. 잠시 후 다시 시도하거나 다른 모델을 선택하세요.',
    };
  }

  if (
    code === 'modelNotFound' ||
    code === 'invalidModel' ||
    code === 'modelUnsupported' ||
    /\bmodel[_\s-]?not[_\s-]?found\b|model is not supported|is not supported when using codex|is not recognized as a known model|invalid model selection|unsupported model|deprecated model/i.test(
      lower
    )
  ) {
    return {
      category: 'model_unsupported',
      code: code || 'modelNotFound',
      message: rawMsg || '더 이상 지원하지 않는 모델입니다.',
      retryable: false,
      userHint:
        '이 모델은 현재 계정/노드에서 더 이상 지원하지 않습니다. 사용 가능 목록에서 자동 제외되었으니 상단 모델 선택기에서 다른 지원 모델을 선택해 주세요.',
    };
  }

  const hasTransientPattern =
    (code && TRANSIENT_ERROR_CODES.has(code)) ||
    /\b(econnreset|econnrefused|etimedout|epipe|ehostunreach|enetunreach|socket hang up|stream disconnected|connection closed|connection reset|remote node offline|app-server exited|node disconnected|node connection lost|worker exited unexpectedly|502|503|504|overloaded|temporarily unavailable)\b/i.test(
      lower
    );

  if (hasTransientPattern) {
    return {
      category: 'transient',
      code: code || 'transportDisconnected',
      message: rawMsg || '일시적 연결 장애가 발생했습니다.',
      retryable: true,
      userHint: '일시적 네트워크/연결 장애로 중단되었습니다. 재연결 후 이전 대화를 이어서 실행할 수 있습니다.',
    };
  }

  return {
    category: 'error',
    code: code || 'turnFailed',
    message: rawMsg || '응답 생성에 실패했습니다.',
    retryable: false,
    userHint: rawMsg || '응답 생성에 실패했습니다.',
  };
}

export function buildCheckpointCallout({ errorInfo, activities = [], hadPartial = false }) {
  const info = errorInfo || classifyTurnError('');
  const tag = info.category === 'policy_blocked' ? 'CAUTION' : 'WARNING';
  const title =
    info.category === 'policy_blocked'
      ? `정책으로 응답 중단 (${info.code}) · 체크포인트 보존됨`
      : info.category === 'transient'
        ? `연결 장애로 중단 (${info.code}) · 체크포인트 보존됨`
        : info.category === 'context_exceeded'
          ? `컨텍스트 한도 초과 · 체크포인트 보존됨`
          : info.category === 'rate_limit'
            ? `사용량/속도 제한 (${info.code}) · 체크포인트 보존됨`
            : info.category === 'model_unsupported'
              ? `지원 종료·미지원 모델 (${info.code})`
              : `응답 실패 (${info.code})`;

  const cmdCount = (activities || []).filter((a) => a.kind === 'command').length;
  const files = [];
  for (const a of activities || []) {
    if (a.kind === 'fileChange') {
      for (const c of a.changes || []) {
        if (c.path && !files.includes(c.path)) files.push(c.path);
      }
    }
  }
  const metaParts = [];
  if (hadPartial) metaParts.push('중간 응답 보존됨');
  if (cmdCount > 0) metaParts.push(`실행 명령 ${cmdCount}회`);
  if (files.length > 0) metaParts.push(`변경 파일 ${files.slice(0, 6).join(', ')}`);

  const lines = [`> [!${tag}]`, `> **${title}**`];
  if (info.message && info.message !== info.userHint) {
    lines.push(`> 사유: ${info.message.replace(/\r?\n+/g, ' ').slice(0, 400)}`);
  }
  if (info.userHint) lines.push(`> ${info.userHint}`);
  if (metaParts.length > 0) lines.push(`> 보존된 활동: ${metaParts.join(' · ')}`);
  return lines.join('\n');
}

// --- Compressed Context Handoff (Cross-Session Transfer) ---

export function parseHandoffArgs(rest) {
  let s = String(rest || '').trim();
  const out = {
    targetChannel: null,
    createNew: false,
    newName: null,
    nodeId: null,
    models: null,
    effort: null,
    cwd: null,
    autoGoal: undefined,
    mode: 'ai',
    compressorModel: null,
    autoStart: false,
    instructions: '',
  };

  let progressed = true;
  while (progressed && s) {
    progressed = false;

    const runFlag = /^(?:--run|--start)(?:\s+|$)/i.exec(s);
    if (runFlag) {
      out.autoStart = true;
      s = s.slice(runFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const localFlag = /^(?:--local|--no-ai)(?:\s+|$)/i.exec(s);
    if (localFlag) {
      out.mode = 'local';
      s = s.slice(localFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const aiFlag = /^--ai(?:\s+|$)/i.exec(s);
    if (aiFlag) {
      out.mode = 'ai';
      s = s.slice(aiFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const autoGoalOn = /^--(?:auto-?goal)(?:\s+|$)/i.exec(s);
    if (autoGoalOn) {
      out.autoGoal = true;
      s = s.slice(autoGoalOn[0].length).trimStart();
      progressed = true;
      continue;
    }

    const autoGoalOff = /^--no-auto-?goal(?:\s+|$)/i.exec(s);
    if (autoGoalOff) {
      out.autoGoal = false;
      s = s.slice(autoGoalOff[0].length).trimStart();
      progressed = true;
      continue;
    }

    const newQuoted = /^--new(?:=|\s+)(?:"([^"]+)"|'([^']+)')(?:\s+|$)/i.exec(s);
    if (newQuoted) {
      out.createNew = true;
      out.newName = (newQuoted[1] ?? newQuoted[2] ?? '').trim() || null;
      s = s.slice(newQuoted[0].length).trimStart();
      progressed = true;
      continue;
    }
    const newBare = /^--new(?:=|\s+)(\S+)(?:\s+|$)/i.exec(s);
    if (newBare) {
      out.createNew = true;
      out.newName = newBare[1].replace(/^#/, '').trim() || null;
      s = s.slice(newBare[0].length).trimStart();
      progressed = true;
      continue;
    }

    const toFlag = /^--to(?:=|\s+)#?(\S+)(?:\s+|$)/i.exec(s);
    if (toFlag) {
      out.createNew = false;
      out.targetChannel = toFlag[1].trim();
      s = s.slice(toFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const nodeFlag = /^--node(?:=|\s+)([a-zA-Z0-9_-]+)(?:\s+|$)/i.exec(s);
    if (nodeFlag) {
      out.nodeId = nodeFlag[1].trim().toLowerCase();
      s = s.slice(nodeFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const modelFlag = /^--models?(?:=|\s+)([a-zA-Z0-9:.,_-]+)(?:\s+|$)/i.exec(s);
    if (modelFlag) {
      const list = modelFlag[1].split(',').map((v) => v.trim()).filter(Boolean);
      if (list.length > 0) out.models = list;
      s = s.slice(modelFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const effortFlag = /^--effort(?:=|\s+)([a-zA-Z0-9_-]+)(?:\s+|$)/i.exec(s);
    if (effortFlag) {
      out.effort = effortFlag[1].trim().toLowerCase();
      s = s.slice(effortFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    const cwdQuoted = /^--cwd(?:=|\s+)(?:"([^"]+)"|'([^']+)')(?:\s+|$)/i.exec(s);
    if (cwdQuoted) {
      out.cwd = (cwdQuoted[1] ?? cwdQuoted[2] ?? '').trim() || null;
      s = s.slice(cwdQuoted[0].length).trimStart();
      progressed = true;
      continue;
    }
    const cwdBare = /^--cwd(?:=|\s+)(\S+)(?:\s+|$)/i.exec(s);
    if (cwdBare) {
      out.cwd = cwdBare[1].trim() || null;
      s = s.slice(cwdBare[0].length).trimStart();
      progressed = true;
      continue;
    }

    const compFlag = /^--compressor(?:=|\s+)([a-zA-Z0-9:._-]+)(?:\s+|$)/i.exec(s);
    if (compFlag) {
      out.compressorModel = compFlag[1].trim() || null;
      s = s.slice(compFlag[0].length).trimStart();
      progressed = true;
      continue;
    }

    // Leading #channel-slug shorthand
    if (!out.targetChannel && !out.createNew) {
      const hashTarget = /^#([a-zA-Z0-9가-힣_-]+)(?:\s+|$)/.exec(s);
      if (hashTarget) {
        out.targetChannel = hashTarget[1].trim();
        s = s.slice(hashTarget[0].length).trimStart();
        progressed = true;
        continue;
      }
    }
  }

  out.instructions = s.trim();
  return out;
}

export function buildHandoffTranscript(messages, { maxMessages = 100, maxChars = 48_000 } = {}) {
  const all = Array.isArray(messages) ? messages : [];
  const eligible = all.filter((m) => {
    if (!m || !String(m.content || '').trim()) return false;
    if (m.authorKind === 'system' && !String(m.content).startsWith('[HANDOFF ')) return false;
    return true;
  });

  let rawChars = 0;
  const filesSet = new Set();
  const commands = [];
  let lastResponder = null;

  for (const m of all) {
    rawChars += String(m?.content || '').length;
    if (m?.authorKind === 'codex' || m?.authorKind === 'agy') lastResponder = m;
    for (const act of m?.activities || []) {
      if (act.kind === 'command') {
        rawChars += String(act.command || '').length + String(act.output || '').length;
        commands.push({
          command: String(act.command || '').slice(0, 180),
          exitCode: act.exitCode ?? null,
          status: act.status || 'completed',
        });
      } else if (act.kind === 'fileChange') {
        for (const c of act.changes || []) {
          if (c?.path) filesSet.add(c.path);
          rawChars += String(c?.diff || '').length;
        }
      } else if (act.kind === 'reasoning' || act.kind === 'tool') {
        rawChars += String(act.summary || act.output || '').length;
      }
    }
  }

  const sliced = eligible.slice(-maxMessages);
  const firstUser = sliced.find(
    (m) => m.authorKind === 'owner' || m.authorKind === 'claude' || m.authorKind === 'antigravity'
  );

  const blocks = [];
  let usedChars = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const m = sliced[i];
    const who = m.model ? `${m.authorName} (${m.model})` : m.authorName || m.authorKind;
    const statusTag = m.status && m.status !== 'completed' ? ` [${m.status}]` : '';
    const isRecent = i >= sliced.length - 4;
    const perLimit = isRecent ? 6000 : 2200;
    const body = String(m.content || '').trim();
    const clipped =
      body.length > perLimit ? `${body.slice(0, perLimit)}\n... (truncated ${body.length - perLimit} chars)` : body;

    const actNotes = [];
    for (const act of (m.activities || []).slice(-6)) {
      if (act.kind === 'command' && act.command) {
        actNotes.push(`cmd: ${String(act.command).slice(0, 120)} (exit=${act.exitCode ?? '?'})`);
      } else if (act.kind === 'fileChange' && Array.isArray(act.changes)) {
        const paths = act.changes.map((c) => c?.path).filter(Boolean).slice(0, 5);
        if (paths.length) actNotes.push(`files: ${paths.join(', ')}`);
      }
    }
    const actLine = actNotes.length ? `\n[활동: ${actNotes.join(' | ')}]` : '';
    const block = `--- #${m.seq} ${who}${statusTag} ---\n${clipped}${actLine}`;

    if (usedChars + block.length > maxChars && blocks.length > 0) break;
    blocks.unshift({ id: m.id, block });
    usedChars += block.length;
  }

  if (firstUser && !blocks.some((b) => b.id === firstUser.id)) {
    const firstClipped = String(firstUser.content || '').trim().slice(0, 1800);
    blocks.unshift({
      id: firstUser.id,
      block: `--- #${firstUser.seq} ${firstUser.authorName} [INITIAL REQUEST] ---\n${firstClipped}`,
    });
  }

  return {
    transcript: blocks.map((b) => b.block).join('\n\n'),
    rawChars: Math.max(rawChars, usedChars),
    messageCount: eligible.length,
    commandsCount: commands.length,
    commands: commands.slice(-30),
    files: [...filesSet].slice(0, 40),
    lastResponder,
  };
}

export function buildHandoffCompressionPrompt({
  sourceChannel,
  transcript,
  files = [],
  commands = [],
  instructions = '',
  targetHint = '',
}) {
  const filesBlock = files.length
    ? files.slice(0, 25).map((f) => `- \`${f}\``).join('\n')
    : '(수정된 파일 기록 없음)';
  const cmdsBlock = commands.length
    ? commands
        .slice(-15)
        .map((c) => `- \`${c.command}\` (exit=${c.exitCode ?? '?'})`)
        .join('\n')
    : '(실행된 명령 없음)';
  const extraBlock = instructions ? `\n## 사용자의 인계 초점 / 추가 지시\n${instructions}\n` : '';
  const targetBlock = targetHint ? `\n## 인계 대상 세션 정보\n${targetHint}\n` : '';

  return (
    `[CONTEXT COMPRESSION HANDOFF — READ-ONLY]\n` +
    `당신은 긴 AgentCord 채널 대화를 **고밀도·무손실 핵심 컨텍스트**로 압축해 다음 세션(다른 모델/노드/새 스레드)에 인계하는 전문 요약기입니다.\n` +
    `절대 파일을 수정하거나 명령을 실행하지 마세요. 잡담·중복·장황한 설명은 모두 걷어내고, **다음 세션이 0초 만에 이어서 작업할 수 있는 사실·증거·경로·미완료 항목만** 정밀하게 압축하세요.\n\n` +
    `## 원본 채널 메타데이터\n` +
    `- 채널: #${sourceChannel?.slug || 'channel'} (노드: ${sourceChannel?.nodeId || 'unknown'}, cwd: \`${sourceChannel?.cwd || ''}\`)\n` +
    `- 누적 변경 파일 (${files.length}건):\n${filesBlock}\n` +
    `- 최근 실행 명령 (${commands.length}건 중 최근 15건):\n${cmdsBlock}\n` +
    targetBlock +
    extraBlock +
    `\n## 원본 대화 기록\n${transcript || '(대화 기록 없음)'}\n\n` +
    `## 필수 출력 형식 (아래 4개 섹션만 간결한 한국어 Markdown으로 출력, 전체 3,500자 이내)\n` +
    `### 🎯 원래 목표 & 진행 현황\n` +
    `- 핵심 목표 1~2줄 요약\n` +
    `- 완료된 항목은 \`- [x]\`, 아직 남은 항목은 \`- [ ]\` 체크리스트로 정리\n\n` +
    `### 📌 확정된 사실 · 핵심 증거\n` +
    `- 실제 검증된 파일 경로, 함수/심볼, 커밋 해시, 버전, 포트, 패킷/로그 수치, 설정값을 원문 그대로 압축 기록 (추측 금지)\n\n` +
    `### 🚫 실패한 시도 · 배제된 가설\n` +
    `- 이미 시도해서 실패했거나 원인이 아닌 것으로 확정된 항목 (다음 세션이 반복 삽질하지 않도록 명시; 없으면 "특이사항 없음")\n\n` +
    `### ➡️ 다음 세션에서 즉시 이어할 작업\n` +
    `- 번호 목록(1, 2, 3...)으로 구체적 다음 실행 단계와 검증 기준 제시`
  );
}

export function buildDeterministicHandoffSummary({
  sourceChannel,
  messages = [],
  files = [],
  commands = [],
  instructions = '',
}) {
  const nonSys = (messages || []).filter(
    (m) => m && m.authorKind !== 'system' && String(m.content || '').trim().length > 0
  );
  const firstUser = nonSys.find(
    (m) => m.authorKind === 'owner' || m.authorKind === 'claude' || m.authorKind === 'antigravity'
  );
  const recentUsers = nonSys
    .filter((m) => m.authorKind === 'owner' || m.authorKind === 'claude' || m.authorKind === 'antigravity')
    .slice(-3);
  const lastResp = [...nonSys].reverse().find((m) => m.authorKind === 'codex' || m.authorKind === 'agy');

  const checklist = lastResp ? extractChecklistStatus(lastResp.content) : { total: 0, done: 0, remaining: [] };
  const lines = [
    '### 🎯 원래 목표 & 진행 현황',
    `- **원본 세션**: \`#${sourceChannel?.slug || 'channel'}\` (노드: \`${sourceChannel?.nodeId || 'unknown'}\`, 경로: \`${sourceChannel?.cwd || ''}\`)`,
  ];
  if (firstUser) {
    lines.push(`- **최초 요청**: ${String(firstUser.content).replace(/\s+/g, ' ').trim().slice(0, 320)}`);
  }
  if (recentUsers.length > 1) {
    const latestUser = recentUsers.at(-1);
    if (latestUser && latestUser.id !== firstUser?.id) {
      lines.push(`- **최근 요청**: ${String(latestUser.content).replace(/\s+/g, ' ').trim().slice(0, 320)}`);
    }
  }
  if (checklist.total > 0) {
    lines.push(`- **체크리스트 진행**: ${checklist.done}/${checklist.total} 완료`);
    for (const item of checklist.remaining.slice(0, 8)) {
      lines.push(`- [ ] ${item}`);
    }
  }

  lines.push('', '### 📌 확정된 사실 · 핵심 증거');
  if (lastResp) {
    const cleaned = String(lastResp.content || '')
      .replace(GOAL_COMPLETE_MARKER, '')
      .replace(GOAL_BLOCKED_MARKER, '')
      .replace(RELAY_DONE_MARKER, '')
      .trim();
    lines.push(`- **직전 최종 응답 (\`${lastResp.model || lastResp.authorName}\` · ${lastResp.status})**:`);
    lines.push(cleaned.slice(0, 1800) + (cleaned.length > 1800 ? '\n...(생략)' : ''));
  } else {
    lines.push('- 아직 완료된 AI 응답 기록이 없습니다.');
  }
  if (files.length > 0) {
    lines.push(`- **누적 변경 파일 (${files.length}건)**: ${files.slice(0, 12).map((f) => `\`${f}\``).join(', ')}`);
  }
  if (commands.length > 0) {
    const recentCmds = commands
      .slice(-6)
      .map((c) => `\`${c.command.slice(0, 80)}\`(exit=${c.exitCode ?? '?'})`)
      .join(', ');
    lines.push(`- **최근 실행 명령 (총 ${commands.length}회)**: ${recentCmds}`);
  }

  lines.push('', '### ➡️ 다음 세션에서 즉시 이어할 작업');
  if (instructions) {
    lines.push(`1. ${instructions}`);
  } else if (checklist.remaining.length > 0) {
    checklist.remaining.slice(0, 5).forEach((item, idx) => lines.push(`${idx + 1}. ${item}`));
  } else {
    lines.push('1. 위 인계 내역과 변경 파일을 확인한 뒤 미완료 작업 및 검증을 이어서 진행하세요.');
  }
  return lines.join('\n');
}

export function formatHandoffCardMarkdown({
  sourceChannel,
  summary,
  stats = {},
  modeUsed = 'ai',
  compressorModel = null,
  instructions = '',
}) {
  const slug = sourceChannel?.slug || 'channel';
  const node = sourceChannel?.nodeId || 'unknown';
  const saved = Number.isFinite(stats.compressionPct) ? Math.max(0, Math.min(99, Math.round(stats.compressionPct))) : 0;
  const msgs = Number(stats.messageCount || 0);
  const files = Number(stats.filesCount || 0);
  const header = `[HANDOFF from=#${slug} node=${node} mode=${modeUsed} saved=${saved}% msgs=${msgs} files=${files}${compressorModel ? ` model=${compressorModel}` : ''}]`;
  const parts = [header, String(summary || '').trim()];
  if (instructions && String(instructions).trim()) {
    parts.push(`> **추가 인계 지시:** ${String(instructions).trim()}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

export function buildPendingHandoffPromptPrefix(handoffs) {
  if (!Array.isArray(handoffs) || handoffs.length === 0) return '';
  const blocks = handoffs.map((h) => {
    const extra = h.instructions ? `\n\n[사용자 추가 인계 지시]\n${h.instructions}` : '';
    return (
      `[COMPRESSED CONTEXT HANDOFF — from #${h.sourceSlug || 'channel'} (${h.sourceNodeId || 'unknown'})]\n` +
      `아래는 이전 세션에서 압축 인계된 핵심 컨텍스트입니다. 중복 조사 없이 이 근거를 바탕으로 바로 작업을 이어가세요.\n\n` +
      `${String(h.summary || '').trim()}${extra}\n` +
      `[END OF COMPRESSED HANDOFF]`
    );
  });
  return `${blocks.join('\n\n')}\n\n`;
}
