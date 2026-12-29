const state = {
  wsConnected: false,
  me: null,
  config: null,
  nodes: [],
  channels: [],
  presence: [],
  approvals: [],
  usage: null,
  usageRange: 'today',
  usageLoading: false,
  activeNodeFilter: 'all',
  channelFilter: '',
  messageSearch: '',
  activeChannelId: null,
  messagesByChannel: new Map(),
  streamingMsgIds: new Set(),
  notifiedMsgIds: new Set(),
  turnIdsByChannel: new Map(), // Includes turns outside the loaded message history.
  hasMoreByChannel: new Map(),
  unreadByChannel: new Map(),
  typingByChannel: new Map(),
  composerMode: 'codex', // codex (idle: send, running: queue) | steer | note
  steerTargetModel: '', // '' = all running models
  channelLoadSeq: 0,
  membersVisible:
    window.innerWidth > 1080 && (localStorage.membersVisible == null || localStorage.membersVisible === 'true'),
  compareLayoutByBatch: new Map(), // batchId -> 'grid' | 'stacked'
  openActivityIds: new Set(),
  closedActivityIds: new Set(),
  openActivityGroups: new Set(),
  expandedCodeBlocks: new Set(),
  codeLineOverrides: new Map(),
  revealedSpoilers: new Set(),
  skillsByKey: new Map(), // `${nodeId}:${cwd}` -> [{ name, description, scope }]
  modelPopoverOpen: false,
  readingPopoverOpen: false,
  templatesPopoverOpen: false,
  templatesScope: 'channel', // channel | global
  inviteEditNodeId: null, // non-null when editing existing participant in modal-invite-node
  zenMode: localStorage.zenMode === 'true',
  readerMsgId: null,
  readerFontPx: null,
  readerTocVisible: window.innerWidth > 760,
  recentNewMsgIds: new Set(),
  providerTab: 'all', // all | codex | antigravity
  pendingPatchMsgs: new Map(),
  patchRaf: null,
  patchTimer: null,
  lastPatchAt: 0,
  progressRaf: null,
  fileStatCache: new Map(), // downloadUrl -> { ok, size, ts }
  fileProbeInFlight: new Map(), // downloadUrl -> Promise
  fileProbeQueue: [],
  fileProbeActive: 0,
  fileProbeObserver: null,
  renderedMdCache: new Map(), // key -> html (bounded LRU)
  channelDomCache: new Map(), // channelId -> { frag, msgSig } (bounded LRU)
  channelFetchController: null,
  channelLoadingId: null,
  stickToBottom: true,
  userTouchScrolling: false,
  userScrollbarDragging: false,
  touchStartY: null,
  userScrollUnlockUntil: 0,
  programmaticScrollUntil: 0,
  lastScrollTop: 0,
  lastScrollHeight: 0,
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const TIME_FMT = new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
const DATE_FMT = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'long' });

function fmtTime(ms) {
  return TIME_FMT.format(ms);
}

function fmtDateLong(ms) {
  return DATE_FMT.format(ms);
}

function fmtDuration(ms) {
  if (!ms || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function fmtTokensCompact(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(num >= 1e7 ? 1 : 2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(num >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(num));
}

function fmtResetCountdown(tsMs, { withClock = false } = {}) {
  const ts = Number(tsMs);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diff = ts - Date.now();
  let rel = '';
  if (diff <= 0) {
    rel = '곧 리셋';
  } else {
    const mins = Math.ceil(diff / 60_000);
    if (mins < 60) {
      rel = `${mins}분 후`;
    } else if (mins < 24 * 60) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      rel = m > 0 ? `${h}시간 ${m}분 후` : `${h}시간 후`;
    } else {
      const d = Math.floor(mins / (24 * 60));
      const h = Math.floor((mins % (24 * 60)) / 60);
      rel = h > 0 ? `${d}일 ${h}시간 후` : `${d}일 후`;
    }
  }
  if (!withClock) return rel;
  const dt = new Date(ts);
  const now = new Date();
  const sameDay = dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate();
  const clock = sameDay
    ? fmtTime(ts)
    : `${dt.getMonth() + 1}/${dt.getDate()} ${fmtTime(ts)}`;
  return `${rel} · ${clock}`;
}

function quotaToneClass(remainingPct) {
  if (remainingPct == null || !Number.isFinite(Number(remainingPct))) return '';
  const v = Number(remainingPct);
  if (v <= 15) return 'is-danger';
  if (v <= 30) return 'is-warn';
  return '';
}

function isAgyModel(modelId) {
  const m = String(modelId || '').toLowerCase();
  return m.startsWith('agy:') || m.startsWith('gemini-') || m.startsWith('claude-');
}

function isResponderKind(kind) {
  return kind === 'codex' || kind === 'agy';
}

const DYNAMIC_MODEL_COLORS = [
  'var(--m-codex)',
  'var(--m-gpt)',
  'var(--m-reasoning)',
  'var(--m-gemini-pro)',
  'var(--m-gemini-flash)',
  'var(--m-gemini-lite)',
  'var(--m-opus)',
  'var(--m-sonnet)',
];

function hashModelColor(modelId) {
  let h = 0;
  for (const ch of String(modelId || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return DYNAMIC_MODEL_COLORS[h % DYNAMIC_MODEL_COLORS.length];
}

function modelColor(modelId) {
  const m = String(modelId || '').toLowerCase();
  const t = typeof tier === 'function' ? tier(m) : '';
  if (m.includes('orchestrator')) return 'var(--m-orch)';
  if (t === 'opus') return 'var(--m-opus)';
  if (t === 'sonnet') return 'var(--m-sonnet)';
  if (t === 'haiku') return 'var(--m-haiku)';
  if (m.includes('flash-lite') || t === 'lite') return 'var(--m-gemini-lite)';
  if (t === 'flash') return 'var(--m-gemini-flash)';
  if (t === 'pro') return 'var(--m-gemini-pro)';
  if (t === 'codex') return 'var(--m-codex)';
  if (t === 'o3' || t === 'o4' || /^o[134]\b|\bo[134]-/.test(m)) return 'var(--m-reasoning)';
  if (t === 'mini') return 'var(--m-mini)';
  if (t === 'gpt') return 'var(--m-gpt)';
  return hashModelColor(t || m);
}

function modelShortLabel(modelId) {
  const s = String(modelId || 'model').replace(/^agy:/i, '');
  if (s.startsWith('gemini-pro-orchestrator-')) return `orch-${s.slice('gemini-pro-orchestrator-'.length)}`;
  if (s === 'gemini-pro-orchestrator') return 'orch';
  return s
    .replace(/^gpt-/i, '')
    .replace(/^gemini-/i, '')
    .replace(/^claude-/i, '');
}

function modelDisplayLabel(modelId, nodeId = null) {
  const catalog = getCatalogForNode(nodeId || getActiveChannel()?.nodeId);
  const found = catalog.find((m) => m.id === modelId);
  if (found?.displayName) return found.displayName;
  return String(modelId || '').replace(/^agy:/i, '');
}

function modelBrand(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (m.includes('claude')) {
    return {
      key: 'claude',
      avatarCls: 'avatar-claude',
      avatarIcon: '/icons/claude-white.svg',
      miniIcon: '/icons/claude-color.svg',
      alt: 'Claude',
    };
  }
  if (m.includes('orchestrator')) {
    return {
      key: 'orchestrator',
      avatarCls: 'avatar-orchestrator',
      avatarIcon: '/icons/gemini-color.svg',
      miniIcon: '/icons/gemini-color.svg',
      alt: 'Gemini Orchestrator',
    };
  }
  if (m.includes('gemini') || m.startsWith('agy:')) {
    return {
      key: 'gemini',
      avatarCls: 'avatar-gemini',
      avatarIcon: '/icons/gemini-color.svg',
      miniIcon: '/icons/gemini-color.svg',
      alt: 'Gemini',
    };
  }
  return {
    key: 'openai',
    avatarCls: 'avatar-codex',
    avatarIcon: '/icons/openai-white.svg',
    miniIcon: '/icons/openai-white.svg',
    alt: 'ChatGPT / Codex',
  };
}

function renderBrandAvatarHtml(brand, sizeCls = '', borderColor = null) {
  const style = borderColor && brand.key === 'openai' ? `style="box-shadow:inset 0 0 0 1.5px ${borderColor}"` : '';
  return `<div class="avatar ${sizeCls} ${brand.avatarCls}" ${style}><img class="avatar-logo" src="${brand.avatarIcon}" alt="${esc(brand.alt)}" /></div>`;
}

function renderMiniBrandIconHtml(modelId) {
  const b = modelBrand(modelId);
  return `<img class="brand-mini-icon" src="${b.miniIcon}" alt="${esc(b.alt)}" />`;
}

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' err' : ''}`;
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function turnNotice(msg) {
  const channel = state.channels.find((ch) => ch.id === msg.channelId);
  const blocked = msg.status === 'policy_blocked';
  const failed = msg.status === 'failed';
  const preview = (msg.content || '')
    .replace(/<!--\s*(?:GOAL_COMPLETE|GOAL_BLOCKED|RELAY_DONE)\s*-->/g, '')
    .replace(/^[\s>#*~`_-]+/, '')
    .replace(/\*\*|__|`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return {
    id: msg.id,
    channelId: msg.channelId,
    channelName: channel?.name || msg.channelId || 'general',
    model: msg.model,
    label: modelDisplayLabel(msg.model, msg.nodeId) || msg.authorName,
    blocked,
    failed,
    title: blocked ? '🛡️ 정책으로 응답 중단' : failed ? '✕ 작업 실패' : '✓ 작업 완료',
    duration: fmtDuration(msg.durationMs),
    preview,
  };
}

async function openTurn({ channelId, id }) {
  if (!id) return; // A /notify test card has no message in the channel.
  if (!state.channels.some((ch) => ch.id === channelId)) return toast('채널을 찾을 수 없습니다.', true);
  closeDrawers();
  if (channelId !== state.activeChannelId) await selectChannel(channelId);
  if (channelId === state.activeChannelId) await jump(id);
}

function showTurnCard(notice) {
  const container = $('notify-container');
  const card = document.createElement('div');
  card.className = `notify-card${notice.blocked ? ' blocked' : notice.failed ? ' failed' : ''}`;
  card.innerHTML = `
    ${modelAvatar(notice.model, 'avatar-sm')}
    <div class="notify-text">
      <div class="notify-top">
        <strong>${notice.title}</strong>
        <span class="notify-channel">· #${esc(notice.channelName)}</span>
        <span>${esc(notice.duration)}</span>
        <button type="button" class="icon-btn notify-close" aria-label="알림 닫기">×</button>
      </div>
      <button type="button" class="notify-model" title="${notice.id ? '메시지로 이동' : '테스트 알림 닫기'}">${esc(notice.label)}</button>
      <div class="notify-preview">${esc(notice.preview)}</div>
    </div>`;
  const dismiss = () => card.classList.add('closing');
  // The progress animation is the timer, so hover pauses both together.
  card.onanimationend = (e) => {
    if (e.animationName === 'notify-countdown') dismiss();
    if (e.animationName === 'notify-out') card.remove();
  };
  card.querySelector('.notify-close').onclick = (e) => {
    e.stopPropagation();
    dismiss();
  };
  card.onclick = () => {
    if (card.classList.contains('closing')) return;
    dismiss();
    safely(() => openTurn(notice));
  };
  if (container.childElementCount >= 4) container.firstElementChild.remove();
  container.appendChild(card);
}

function showOsNotification(notice, test = false) {
  try {
    const notification = new Notification(`${notice.title} · #${notice.channelName}`, {
      body: [notice.label, notice.duration].filter(Boolean).join(' · ') + '\n' + notice.preview,
      silent: true, // Web Audio handles sound, including mute and parallel completions.
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
      safely(() => openTurn(notice));
    };
    if (test) notification.onerror = () => toast('OS 알림을 표시하지 못했습니다. 브라우저 설정을 확인하세요.', true);
  } catch {
    if (test) toast('이 환경에서는 OS 알림을 표시할 수 없습니다.', true);
  }
}

function onTurnFinished(msg) {
  const notice = turnNotice(msg);
  showTurnCard(notice);
  chime(msg.status === 'policy_blocked' ? 'failed' : msg.status);
  if (
    document.hidden &&
    'Notification' in window &&
    Notification.permission === 'granted' &&
    localStorage.osNotifyMuted !== 'true'
  ) {
    showOsNotification(notice);
  }
}

async function api(path, { method = 'GET', body = null, signal = undefined } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// --- Enhanced Safe Markdown Renderer (GFM tables, ordered lists, code copy, strikethrough) ---

const keywords = new Set(
  'const let var function class export default import from as return if else for while async await yield throw catch try finally new this super typeof instanceof delete void in of true false null undefined type interface extends implements public private protected static readonly string number boolean switch case break continue def elif self none and or not is with lambda pass raise except finally global nonlocal print echo then fi done do esac local select insert update into values where join on left right inner outer group by order asc desc limit offset set table create drop alter having distinct union primary foreign key int varchar text boolean end when begin case'.split(
    ' '
  )
);
function highlight(code, language) {
  const lang = String(language || '').toLowerCase();
  if (['diff', 'patch'].includes(lang))
    return code
      .split('\n')
      .map((line) => {
        if (line.startsWith('@@')) return `<span class="syn-fn">${esc(line)}</span>`;
        if (line.startsWith('+++') || line.startsWith('---')) return `<span class="syn-comment">${esc(line)}</span>`;
        if (line.startsWith('+')) return `<span class="syn-diff-add">${esc(line)}</span>`;
        if (line.startsWith('-')) return `<span class="syn-diff-del">${esc(line)}</span>`;
        return `<span class="syn-normal">${esc(line)}</span>`;
      })
      .join('\n');
  if (!/^(js|jsx|javascript|ts|tsx|typescript|py|python|bash|sh|shell|zsh|json|css|html|xml|sql|mjs|cjs)$/.test(lang))
    return esc(code);
  const comment = /^(py|python|bash|sh|shell|zsh)$/.test(lang)
    ? /#.*/
    : lang === 'sql'
      ? /--.*|\/\*[\s\S]*?(?:\*\/|$)/
      : /<!--[\s\S]*?(?:-->|$)|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/;
  const wordRe = /^(css|html|xml|bash|sh|shell|zsh)$/.test(lang) ? /([a-z_$][\w$-]*)/ : /([a-z_$][\w$]*)/;
  const tokens = new RegExp(
    '(' +
      comment.source +
      ')|' +
      /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|(\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|#[\da-f]{3,8}\b)|/
        .source +
      wordRe.source +
      '|([=<>!+*/%&|?:~-]+)',
    'gi'
  );
  let result = '',
    offset = 0;
  for (const t of code.matchAll(tokens)) {
    const [v, c, s, n, w] = t;
    const end = t.index + v.length;
    const rest = code.slice(end, end + 32).trimStart();
    const next = rest[0];
    const prev = code[t.index - 1];
    const isHtmlTag =
      (lang === 'html' || lang === 'xml') && (prev === '<' || code.slice(t.index - 2, t.index) === '</');
    const isHtmlAttr = (lang === 'html' || lang === 'xml') && rest.startsWith('=') && !rest.startsWith('==');
    let kind = '';
    if (c) kind = 'comment';
    else if (s) kind = next === ':' ? 'prop' : 'string';
    else if (n) kind = 'number';
    else if (!w) kind = 'op';
    else if (isHtmlTag) kind = 'keyword';
    else if (isHtmlAttr || (prev === '.' && next !== '(')) kind = 'prop';
    else if (prev !== '.' && keywords.has(w.toLowerCase())) kind = 'keyword';
    else if (next === '(') kind = 'fn';
    else if (next === ':') kind = 'prop';
    result += esc(code.slice(offset, t.index)) + (kind ? `<span class="syn-${kind}">${esc(v)}</span>` : esc(v));
    offset = end;
  }
  return result + esc(code.slice(offset));
}
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)(?:[?#][^\s]*)?$/i;
const DOWNLOADABLE_FILE_EXT_RE =
  /\.(apk|aab|ipa|zip|tar|gz|tgz|7z|rar|pdf|docx?|xlsx?|pptx?|csv|tsv|jsonl?|xml|ya?ml|log|txt|md|markdown|html?|patch|diff|sql|db|sqlite3?|so|dex|jar|whl|exe|dmg|pkg|deb|bin|mp3|mp4|wav|mov|webm|py|mjs|cjs|jsx?|tsx?|sh|bash|zsh|ps1|bat|conf|cfg|ini|toml|gradle|properties)(?:[?#][^\s]*)?$/i;

function buildNodeFileDownloadUrl(cleanPath, ctx = null, preferredLabel = '') {
  const nodeId = ctx?.nodeId || getActiveChannel()?.nodeId || 'mac';
  const cwd = ctx?.cwd || getActiveChannel()?.cwd || getNode(nodeId)?.defaultCwd || '';
  const nodeObj = getNode(nodeId);
  const nodeLabel = nodeObj?.short || String(nodeId).toUpperCase();
  const qs = new URLSearchParams();
  qs.set('path', cleanPath);
  if (cwd) qs.set('cwd', cwd);
  const rawBaseName = extractMediaBaseName(cleanPath);
  const cleanDisplayName =
    String(preferredLabel || '').trim() || rawBaseName.replace(/^\d{13}-[a-f0-9]{8}-/i, '') || rawBaseName;
  const extMatch = cleanDisplayName.match(/\.([a-z0-9]+)$/i) || rawBaseName.match(/\.([a-z0-9]+)$/i);
  const ext = extMatch ? extMatch[1] : 'FILE';
  return {
    nodeId,
    nodeLabel,
    nodePillClass: nodeClass(nodeId),
    rawPath: cleanPath,
    fileName: cleanDisplayName,
    ext: ext.toUpperCase(),
    langExt: ext.toLowerCase(),
    downloadUrl: `/api/nodes/${encodeURIComponent(nodeId)}/files?${qs.toString()}`,
    dedupeKey: `file:${nodeId}:${cleanPath}`,
  };
}

function recordAutoFile(ctx, fileInfo) {
  if (!ctx?.collectAutoMedia || !fileInfo) return;
  if (ctx.autoFileKeys?.has(fileInfo.dedupeKey)) return;
  if ((ctx.autoFiles?.length || 0) >= 6) return;
  ctx.autoFileKeys?.add(fileInfo.dedupeKey);
  ctx.autoFiles?.push(fileInfo);
}

function stripMediaDelimiters(str) {
  let s = String(str || '').trim();
  if (
    (s.startsWith('<') && s.endsWith('>')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function extractMediaBaseName(rawTarget) {
  let s = stripMediaDelimiters(rawTarget);
  if (/^\/api\/channels\/[^/]+\/media\?/.test(s)) {
    const rawName = extractMediaBaseName(new URL(s, location.origin).searchParams.get('path') || s);
    return {
      kind: 'channel',
      nodeId: 'hub',
      nodeLabel: 'HUB',
      nodePillClass: 'node-mac',
      src: s,
      downloadUrl: s.includes('download=1') ? s : `${s}&download=1`,
      rawTarget: s,
      fileName: rawName,
      dedupeKey: `chmedia:${s}`,
    };
  }

  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const segs = u.pathname.split('/').filter(Boolean);
      return decodeURIComponent(segs[segs.length - 1] || u.hostname);
    } catch {
      return s;
    }
  }
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || s);
    } catch {
      // ignore
    }
  }
  s = s.split('#')[0].split('?')[0];
  const segs = s.split(/[\\/]+/).filter(Boolean);
  return segs[segs.length - 1] || s || 'image';
}

function isAbsoluteOrHomeLocalPath(str) {
  const s = stripMediaDelimiters(str);
  if (!s || /^https?:\/\//i.test(s) || /^javascript:/i.test(s) || /^data:/i.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^\/(?!\/)/.test(s)) return true;
  if (/^~[\\/]/.test(s)) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  return false;
}

function isRelativeImagePath(str) {
  const s = stripMediaDelimiters(str);
  if (!s || /\s{2,}/.test(s)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return false;
  return RASTER_IMAGE_EXT_RE.test(s);
}

function normalizeLeadingWindowsDriveSlash(p) {
  return String(p || '').replace(/^\/+([A-Za-z]:[\\/])/, '$1');
}

function parseLocalFileLinkTarget(rawTarget) {
  const s = stripMediaDelimiters(rawTarget);
  if (!isAbsoluteOrHomeLocalPath(s)) return null;

  let cleanPath = s;
  let lineRef = '';

  if (/^file:\/\//i.test(s)) {
    try {
      const normalizedUrl = /^file:\/\/[A-Za-z]:[\\/]/i.test(s) ? `file:///${s.slice(7)}` : s;
      const u = new URL(normalizedUrl);
      const hash = (u.hash || '').replace(/^#/, '');
      if (hash) lineRef = hash;
      let p = decodeURIComponent(u.pathname || '');
      p = normalizeLeadingWindowsDriveSlash(p);
      cleanPath = p;
    } catch {
      return null;
    }
  } else {
    const hashIdx = s.indexOf('#');
    if (hashIdx > 0) {
      cleanPath = s.slice(0, hashIdx);
      lineRef = s.slice(hashIdx + 1);
    }
    cleanPath = normalizeLeadingWindowsDriveSlash(cleanPath);
  }

  if (!lineRef) {
    const colonLine = cleanPath.match(/^(.*[^:\\/]):(\d+(?:[-:]\d+)?)$/);
    if (colonLine) {
      cleanPath = colonLine[1];
      lineRef = `L${colonLine[2]}`;
    }
  }

  if (!cleanPath) return null;
  const isImage = RASTER_IMAGE_EXT_RE.test(cleanPath);
  const lineSuffix = /^L?\d+(?:[-:]L?\d+)?$/i.test(lineRef) ? `:${lineRef.replace(/L/gi, '')}` : '';
  return {
    cleanPath,
    lineRef,
    copyPath: `${cleanPath}${lineSuffix}`,
    isImage,
  };
}

function resolveImageTarget(rawTarget, ctx = null, { allowRelative = false } = {}) {
  const s = stripMediaDelimiters(rawTarget);
  if (!s || /^javascript:/i.test(s) || /^data:/i.test(s) || /^vbscript:/i.test(s)) return null;

  if (/^\/api\/channels\/[^/]+\/media\?/.test(s)) {
    const rawName = extractMediaBaseName(new URL(s, location.origin).searchParams.get('path') || s);
    return {
      kind: 'channel',
      nodeId: 'hub',
      nodeLabel: 'HUB',
      nodePillClass: 'node-mac',
      src: s,
      downloadUrl: s.includes('download=1') ? s : `${s}&download=1`,
      rawTarget: s,
      fileName: rawName,
      dedupeKey: `chmedia:${s}`,
    };
  }

  if (/^https?:\/\//i.test(s)) {
    return {
      kind: 'web',
      nodeId: 'web',
      nodeLabel: 'WEB',
      nodePillClass: 'node-web',
      src: s,
      downloadUrl: s,
      rawTarget: s,
      fileName: extractMediaBaseName(s),
      dedupeKey: `web:${s}`,
    };
  }

  const absLocal = isAbsoluteOrHomeLocalPath(s);
  const relImg = allowRelative && isRelativeImagePath(s);
  if (!absLocal && !relImg) return null;

  let cleanPath = s;
  if (/^file:\/\//i.test(s)) {
    const parsed = parseLocalFileLinkTarget(s);
    if (!parsed || !parsed.isImage) return null;
    cleanPath = parsed.cleanPath;
  } else {
    const hashIdx = cleanPath.indexOf('#');
    if (hashIdx > 0) cleanPath = cleanPath.slice(0, hashIdx);
    cleanPath = normalizeLeadingWindowsDriveSlash(cleanPath);
    if (!RASTER_IMAGE_EXT_RE.test(cleanPath)) return null;
  }

  const nodeId = ctx?.nodeId || getActiveChannel()?.nodeId || 'mac';
  const cwd = ctx?.cwd || getActiveChannel()?.cwd || getNode(nodeId)?.defaultCwd || '';
  const nodeObj = getNode(nodeId);
  const nodeLabel = nodeObj?.short || String(nodeId).toUpperCase();
  const qs = new URLSearchParams();
  qs.set('path', cleanPath);
  if (cwd) qs.set('cwd', cwd);
  const src = `/api/nodes/${encodeURIComponent(nodeId)}/media?${qs.toString()}`;
  return {
    kind: 'node',
    nodeId,
    nodeLabel,
    nodePillClass: nodeClass(nodeId),
    src,
    downloadUrl: `${src}&download=1`,
    rawTarget: cleanPath,
    fileName: extractMediaBaseName(cleanPath),
    dedupeKey: `node:${nodeId}:${cleanPath}`,
  };
}

function recordAutoImage(ctx, media, caption = '') {
  if (!ctx?.collectAutoMedia || !media) return;
  if (ctx.inlineImageKeys?.has(media.dedupeKey)) return;
  if (ctx.autoImageKeys?.has(media.dedupeKey)) return;
  if ((ctx.autoImages?.length || 0) >= 8) return;
  ctx.autoImageKeys?.add(media.dedupeKey);
  ctx.autoImages?.push({ media, caption: caption || media.fileName });
}

function readMarkdownLinkToken(line, startIdx) {
  let i = startIdx;
  const isImage = line[i] === '!';
  if (isImage) i++;
  if (line[i] !== '[') return null;

  let bracketDepth = 0;
  let closeBracket = -1;
  for (let j = i; j < line.length; j++) {
    if (line[j] === '\\' && j + 1 < line.length) {
      j++;
      continue;
    }
    if (line[j] === '[') bracketDepth++;
    else if (line[j] === ']') {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = j;
        break;
      }
    }
  }
  if (closeBracket < 0 || line[closeBracket + 1] !== '(') return null;

  const label = line.slice(i + 1, closeBracket);
  let k = closeBracket + 2;
  while (k < line.length && line[k] === ' ') k++;

  let rawInside = '';
  let closeParen = -1;

  if (line[k] === '<') {
    const closeAngle = line.indexOf('>', k + 1);
    if (closeAngle < 0) return null;
    const anglePart = line.slice(k + 1, closeAngle).trim();
    let tailIdx = closeAngle + 1;
    let inQuote = null;
    for (let j = tailIdx; j < line.length; j++) {
      const ch = line[j];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ')') {
        closeParen = j;
        break;
      }
    }
    if (closeParen < 0) return null;
    const rest = line.slice(tailIdx, closeParen).trim();
    const titleMatch = rest.match(/^["']([^"']*)["']$/);
    return {
      end: closeParen + 1,
      isImage,
      label,
      target: anglePart,
      title: titleMatch ? titleMatch[1] : '',
    };
  }

  let parenDepth = 1;
  let inQuote = null;
  for (let j = k; j < line.length; j++) {
    const ch = line[j];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && j > k && line[j - 1] === ' ') {
      inQuote = ch;
      continue;
    }
    if (ch === '\\' && (line[j + 1] === '(' || line[j + 1] === ')')) {
      j++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
    }
  }
  if (closeParen < 0) return null;

  rawInside = line.slice(k, closeParen).trim();
  if (!rawInside) return null;

  let target = rawInside;
  let title = '';
  const titleMatch = rawInside.match(/^(.+?)\s+(?:"([^"]*)"|'([^']*)')$/);
  if (titleMatch) {
    target = titleMatch[1].trim();
    title = titleMatch[2] ?? titleMatch[3] ?? '';
  }
  target = target.replace(/\\([()])/g, '$1');

  return {
    end: closeParen + 1,
    isImage,
    label,
    target,
    title,
  };
}

function renderLinkLabel(label) {
  let out = '';
  let offset = 0;
  const pat = /`([^`]+)`|(\*{1,3}|~~)([^\n]+?)\2/g;
  for (const m of String(label || '').matchAll(pat)) {
    const [raw, code, mark, body] = m;
    out += esc(label.slice(offset, m.index));
    offset = m.index + raw.length;
    if (code) out += `<code>${esc(code)}</code>`;
    else if (mark === '***') out += `<strong><em>${esc(body)}</em></strong>`;
    else {
      const tag = { '*': 'em', '**': 'strong', '~~': 'del' }[mark];
      out += `<${tag}>${esc(body)}</${tag}>`;
    }
  }
  return out + esc(String(label || '').slice(offset));
}

function renderInlineImageCardHtml(media, caption) {
  const cap = String(caption || media.fileName || '이미지').trim();
  return (
    `<span class="md-img-card" role="figure" data-media-card>` +
      `<button type="button" class="md-img-trigger" ` +
        `data-lightbox-src="${esc(media.src)}" ` +
        `data-lightbox-download="${esc(media.downloadUrl)}" ` +
        `data-lightbox-caption="${esc(cap)}" ` +
        `data-lightbox-raw="${esc(media.rawTarget)}" ` +
        `data-lightbox-node="${esc(media.nodeLabel)}" ` +
        `data-lightbox-node-cls="${esc(media.nodePillClass)}" ` +
        `data-lightbox-kind="${esc(media.kind)}" ` +
        `title="${esc(cap)} — 클릭하여 크게 보기">` +
        `<img class="md-img" src="${esc(media.src)}" alt="${esc(cap)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-media-img />` +
        `<span class="md-img-zoom-hint" aria-hidden="true">🔍 확대</span>` +
      `</button>` +
      `<span class="md-img-error-box">` +
        `<span class="md-img-error-title">🖼 이미지를 불러올 수 없습니다</span>` +
        `<span class="md-img-error-path">${esc(media.rawTarget)}</span>` +
      `</span>` +
      `<span class="md-img-bar">` +
        `<span class="md-img-node-pill ${esc(media.nodePillClass)}">${esc(media.nodeLabel)}</span>` +
        `<span class="md-img-caption" title="${esc(media.rawTarget)}">${esc(cap)}</span>` +
        `<a class="md-img-dl-btn" href="${esc(media.downloadUrl)}" download="${esc(media.fileName)}" title="이미지 다운로드">⬇</a>` +
        `<button type="button" class="md-img-copy-btn" data-copy-path="${esc(media.rawTarget)}" title="경로/URL 복사">복사</button>` +
      `</span>` +
    `</span>`
  );
}

function renderAutoMediaGalleryHtml(autoImages, inlineImageKeys) {
  const filtered = (autoImages || []).filter((item) => !inlineImageKeys?.has(item.media.dedupeKey));
  if (!filtered.length) return '';
  const itemsHtml = filtered
    .map(({ media, caption }) => {
      const cap = String(caption || media.fileName || '이미지').trim();
      return (
        `<div class="md-img-gallery-item" data-media-gallery-item>` +
          `<button type="button" class="md-img-thumb-btn" ` +
            `data-lightbox-src="${esc(media.src)}" ` +
            `data-lightbox-download="${esc(media.downloadUrl)}" ` +
            `data-lightbox-caption="${esc(cap)}" ` +
            `data-lightbox-raw="${esc(media.rawTarget)}" ` +
            `data-lightbox-node="${esc(media.nodeLabel)}" ` +
            `data-lightbox-node-cls="${esc(media.nodePillClass)}" ` +
            `data-lightbox-kind="${esc(media.kind)}" ` +
            `title="${esc(media.rawTarget)} — 클릭하여 확대">` +
            `<img class="md-img-thumb" src="${esc(media.src)}" alt="${esc(cap)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-media-img data-auto-detect="1" />` +
          `</button>` +
          `<div class="md-img-thumb-meta">` +
            `<span class="md-img-node-pill ${esc(media.nodePillClass)}">${esc(media.nodeLabel)}</span>` +
            `<span class="md-img-thumb-name" title="${esc(media.rawTarget)}">${esc(media.fileName)}</span>` +
          `</div>` +
        `</div>`
      );
    })
    .join('');
  return (
    `<div class="md-img-gallery" data-media-gallery>` +
      `<div class="md-img-gallery-label">📎 감지된 이미지 미리보기</div>` +
      `<div class="md-img-gallery-grid">${itemsHtml}</div>` +
    `</div>`
  );
}

function renderAutoFileGalleryHtml(autoFiles) {
  if (!autoFiles?.length) return '';
  const now = Date.now();
  let anyCachedVisible = false;
  const cardsHtml = autoFiles
    .map((f) => {
      const cached = state.fileStatCache.get(f.downloadUrl);
      const fresh = cached && now - cached.ts < 60_000 ? cached : null;
      if (fresh && !fresh.ok) return '';
      const isVisible = Boolean(fresh && fresh.ok);
      if (isVisible) anyCachedVisible = true;
      const sizeText = isVisible ? fmtFileSize(fresh.size) : '';
      return (
        `<div class="md-file-card${isVisible ? '' : ' hidden'}" data-file-card data-file-probe="1" data-file-url="${esc(f.downloadUrl)}">` +
          `<div class="md-file-card-left">` +
            `<span class="attach-ext-badge ${attachExtClass(f.langExt)}">${esc(f.ext.slice(0, 5))}</span>` +
            `<div class="md-file-card-meta">` +
              `<div class="md-file-card-name" title="${esc(f.rawPath)}">${esc(f.fileName)}</div>` +
              `<div class="md-file-card-sub">` +
                `<span class="md-img-node-pill ${esc(f.nodePillClass)}">${esc(f.nodeLabel)}</span>` +
                `<span class="md-file-size">${esc(sizeText)}</span>` +
                `<span class="md-file-card-path" title="${esc(f.rawPath)}">${esc(f.rawPath)}</span>` +
              `</div>` +
            `</div>` +
          `</div>` +
          `<div class="md-file-card-actions">` +
            `<button type="button" class="md-img-copy-btn" data-copy-path="${esc(f.rawPath)}" title="파일 경로 복사">복사</button>` +
            `<a class="md-file-dl-btn" href="${esc(f.downloadUrl)}" download="${esc(f.fileName)}" title="${esc(f.fileName)} 다운로드">⬇ 다운로드</a>` +
          `</div>` +
        `</div>`
      );
    })
    .filter(Boolean)
    .join('');

  if (!cardsHtml) return '';
  return (
    `<div class="md-file-gallery${anyCachedVisible ? '' : ' hidden'}" data-file-gallery>` +
      `<div class="md-file-gallery-label">📦 첨부 · 다운로드 가능 파일</div>` +
      `<div class="md-file-gallery-list">${cardsHtml}</div>` +
    `</div>`
  );
}

function renderInline(line, depth = 0, ctx = null) {
  const s = String(line || '');
  let html = '';
  let i = 0;

  while (i < s.length) {
    const ch = s[i];

    // 1. Inline code span
    if (ch === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        const code = s.slice(i + 1, end);
        html += '<code>' + esc(code) + '</code>';
        if (ctx?.collectAutoMedia && isAbsoluteOrHomeLocalPath(code)) {
          const parsedLocal = parseLocalFileLinkTarget(code);
          if (parsedLocal) {
            if (parsedLocal.isImage) {
              const media = resolveImageTarget(parsedLocal.cleanPath, ctx, { allowRelative: false });
              if (media) recordAutoImage(ctx, media, media.fileName);
            } else if (DOWNLOADABLE_FILE_EXT_RE.test(parsedLocal.cleanPath)) {
              recordAutoFile(ctx, buildNodeFileDownloadUrl(parsedLocal.cleanPath, ctx));
            }
          }
        }
        i = end + 1;
        continue;
      }
    }

    // 2. Markdown image ![alt](src) or link [label](target)
    if ((ch === '!' && s[i + 1] === '[') || ch === '[') {
      const tok = readMarkdownLinkToken(s, i);
      if (tok) {
        if (tok.isImage) {
          const media = resolveImageTarget(tok.target, ctx, { allowRelative: true });
          if (media) {
            ctx?.inlineImageKeys?.add(media.dedupeKey);
            html += renderInlineImageCardHtml(media, tok.label || tok.title || media.fileName);
            i = tok.end;
            continue;
          }
        } else if (/^\/api\/channels\/[^/]+\/(media|files)\?/.test(tok.target)) {
          let decodedTarget = tok.target;
          try {
            decodedTarget = decodeURIComponent(tok.target);
          } catch {
            // ignore
          }
          const isVideoMedia = /\/media\?/.test(tok.target) && /\.(mp4|mov|webm)(?:[&#]|$)/i.test(decodedTarget);
          if (isVideoMedia) {
            const dlUrl = tok.target.includes('download=1') ? tok.target : `${tok.target}&download=1`;
            html +=
              `<span class="md-video-card">` +
                `<video class="md-video" controls preload="metadata" src="${esc(tok.target)}"></video>` +
                `<span class="md-video-bar">` +
                  `<span class="md-video-name">${renderLinkLabel(tok.label || '동영상')}</span>` +
                  `<a class="md-img-dl-btn" href="${esc(dlUrl)}" download="${esc(tok.label || 'video')}" title="동영상 다운로드">⬇</a>` +
                `</span>` +
              `</span>`;
          } else {
            html +=
              `<a class="file-link-chip" href="${esc(tok.target)}" download="${esc(tok.label || 'file')}" title="파일 다운로드">` +
                `<span class="file-link-icon" aria-hidden="true">📎</span>` +
                `<span class="file-link-text">${renderLinkLabel(tok.label || '파일 다운로드')}</span>` +
              `</a>`;
          }
          i = tok.end;
          continue;
        } else if (/^https?:\/\//i.test(tok.target)) {
          html += `<a href="${esc(tok.target)}" target="_blank" rel="noopener noreferrer" class="md-ext-link">${renderLinkLabel(tok.label)}</a>`;
          if (ctx?.collectAutoMedia && RASTER_IMAGE_EXT_RE.test(tok.target)) {
            const media = resolveImageTarget(tok.target, ctx, { allowRelative: false });
            if (media) recordAutoImage(ctx, media, tok.label || media.fileName);
          }
          i = tok.end;
          continue;
        } else {
          const localFile = parseLocalFileLinkTarget(tok.target);
          if (localFile) {
            if (localFile.isImage) {
              const media = resolveImageTarget(localFile.cleanPath, ctx, { allowRelative: false });
              if (media) {
                recordAutoImage(ctx, media, tok.label || media.fileName);
                html +=
                  `<button type="button" class="file-link-chip is-image" ` +
                    `data-lightbox-src="${esc(media.src)}" ` +
                    `data-lightbox-download="${esc(media.downloadUrl)}" ` +
                    `data-lightbox-caption="${esc(tok.label || media.fileName)}" ` +
                    `data-lightbox-raw="${esc(media.rawTarget)}" ` +
                    `data-lightbox-node="${esc(media.nodeLabel)}" ` +
                    `data-lightbox-node-cls="${esc(media.nodePillClass)}" ` +
                    `data-lightbox-kind="${esc(media.kind)}" ` +
                    `title="${esc(localFile.cleanPath)} — 클릭하여 이미지 확대">` +
                    `<span class="file-link-icon" aria-hidden="true">🖼</span>` +
                    `<span class="file-link-text">${esc(tok.label || media.fileName)}</span>` +
                  `</button>`;
                i = tok.end;
                continue;
              }
            } else {
              const fileInfo = buildNodeFileDownloadUrl(localFile.cleanPath, ctx, tok.label);
              recordAutoFile(ctx, fileInfo);
              html +=
                `<span class="file-link-group">` +
                  `<button type="button" class="file-link-chip" ` +
                    `data-copy-path="${esc(localFile.copyPath)}" ` +
                    `title="${esc(localFile.copyPath)} — 클릭하여 경로 복사">` +
                    `<span class="file-link-icon" aria-hidden="true">📄</span>` +
                    `<span class="file-link-text">${esc(tok.label || fileInfo.fileName)}</span>` +
                    (localFile.lineRef ? `<span class="file-link-line">${esc(localFile.lineRef)}</span>` : '') +
                  `</button>` +
                  `<a class="file-link-dl" href="${esc(fileInfo.downloadUrl)}" download="${esc(fileInfo.fileName)}" title="${esc(fileInfo.fileName)} 다운로드" aria-label="${esc(fileInfo.fileName)} 다운로드">⬇</a>` +
                `</span>`;
              i = tok.end;
              continue;
            }
          }
        }
      }
    }

    // 3. Bare http:// or https:// URL
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      const m = s.slice(i).match(/^https?:\/\/[^\s<>]+/i);
      if (m) {
        let cleanUrl = m[0];
        while (/[.,!?;:)\]]$/.test(cleanUrl)) {
          const last = cleanUrl.slice(-1);
          if (last === ')' && (cleanUrl.match(/\(/g) || []).length >= (cleanUrl.match(/\)/g) || []).length) break;
          cleanUrl = cleanUrl.slice(0, -1);
        }
        html += `<a href="${esc(cleanUrl)}" target="_blank" rel="noopener noreferrer" class="md-ext-link">${esc(cleanUrl)}</a>`;
        if (ctx?.collectAutoMedia && RASTER_IMAGE_EXT_RE.test(cleanUrl)) {
          const media = resolveImageTarget(cleanUrl, ctx, { allowRelative: false });
          if (media) recordAutoImage(ctx, media, media.fileName);
        }
        i += cleanUrl.length;
        continue;
      }
    }

    // 4. Spoiler ||secret||
    if (ch === '|' && s[i + 1] === '|') {
      const end = s.indexOf('||', i + 2);
      if (end > i + 2) {
        html += `<button type="button" class="spoiler">${esc(s.slice(i + 2, end))}</button>`;
        i = end + 2;
        continue;
      }
    }

    // 5. Bold / Italic / Strikethrough (***, **, *, ~~)
    if (ch === '*' || (ch === '~' && s[i + 1] === '~')) {
      const m = s.slice(i).match(/^(\*{1,3}|~~)/);
      if (m) {
        const mark = m[1];
        const end = s.indexOf(mark, i + mark.length);
        if (end > i + mark.length) {
          const body = s.slice(i + mark.length, end);
          const valid =
            body.length > 0 &&
            (mark !== '*' || (!body.startsWith(' ') && !body.endsWith(' ')));
          if (valid) {
            const inner = depth < 2 && body !== s ? renderInline(body, depth + 1, ctx) : esc(body);
            if (mark === '***') html += `<strong><em>${inner}</em></strong>`;
            else {
              const tag = { '*': 'em', '**': 'strong', '~~': 'del' }[mark];
              html += `<${tag}>${inner}</${tag}>`;
            }
            i = end + mark.length;
            continue;
          }
        }
      }
    }

    // 6. @mention pill
    if (ch === '@' && (i === 0 || /\s/.test(s[i - 1]))) {
      const m = s.slice(i).match(/^@[\w:.-]+/);
      if (m) {
        html += '<span class="mention-pill">' + esc(m[0]) + '</span>';
        i += m[0].length;
        continue;
      }
    }

    html += esc(ch);
    i++;
  }

  return html;
}
function langDotClass(language) {
  const l = String(language || '').toLowerCase();
  if (/^(js|jsx|mjs|cjs|javascript)$/.test(l)) return 'lang-js';
  if (/^(ts|tsx|typescript)$/.test(l)) return 'lang-ts';
  if (/^(py|python)$/.test(l)) return 'lang-py';
  if (/^(bash|sh|shell|zsh)$/.test(l)) return 'lang-sh';
  if (/^(diff|patch)$/.test(l)) return 'lang-diff';
  if (/^(css|scss|less)$/.test(l)) return 'lang-css';
  if (/^(html|xml|svg)$/.test(l)) return 'lang-html';
  if (l === 'json') return 'lang-json';
  return '';
}

function copyText(text, successMsg = null) {
  const str = String(text ?? '');
  const finish = (ok) => {
    if (ok) {
      if (successMsg) toast(successMsg);
      return true;
    }
    toast('클립보드 복사에 실패했습니다.', true);
    return false;
  };
  const fallbackCopy = () => {
    try {
      const host = document.activeElement?.closest?.('dialog') || document.body;
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      host.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, str.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  };
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(str)
      .then(() => finish(true))
      .catch(() => finish(fallbackCopy()));
  }
  return Promise.resolve(finish(fallbackCopy()));
}

function flashCopiedButton(btn, originalLabel = '복사') {
  if (!btn) return;
  clearTimeout(btn._copyTimer);
  btn.classList.add('copied');
  btn.textContent = '✓ 복사됨';
  btn._copyTimer = setTimeout(() => {
    btn.classList.remove('copied');
    btn.textContent = originalLabel;
  }, 1600);
}

function estimateReadingMeta(raw) {
  const plain = String(raw || '')
    .replace(/```[\s\S]*?```/g, (m) => m.slice(0, 120))
    .replace(/<!--\s*(?:GOAL_COMPLETE|GOAL_BLOCKED|RELAY_DONE)\s*-->/g, '')
    .replace(/[#>*_`~[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = plain.length;
  const mins = Math.max(1, Math.round(chars / 450));
  return { chars, mins };
}

function renderMarkdown(raw, ctx = null) {
  const rawStr = String(raw || '');
  const mediaCtx = {
    nodeId: ctx?.nodeId || getActiveChannel()?.nodeId || 'mac',
    cwd: ctx?.cwd ?? getActiveChannel()?.cwd ?? '',
    collectAutoMedia: ctx?.collectAutoMedia !== false,
    inlineImageKeys: new Set(),
    autoImageKeys: new Set(),
    autoImages: [],
    autoFileKeys: new Set(),
    autoFiles: [],
  };
  if (rawStr.startsWith('[HANDOFF ')) {
    const firstNl = rawStr.indexOf('\n');
    const headLine = firstNl >= 0 ? rawStr.slice(0, firstNl).trim() : rawStr.trim();
    const restBody = firstNl >= 0 ? rawStr.slice(firstNl + 1).trim() : '';
    const m = /^\[HANDOFF\s+([^\]]+)\]$/.exec(headLine);
    if (m) {
      const attrs = {};
      for (const kv of m[1].matchAll(/([a-zA-Z0-9_-]+)=([^\s\]]+)/g)) {
        attrs[kv[1]] = kv[2];
      }
      const fromSlug = attrs.from || '#channel';
      const srcNode = attrs.node || '';
      const modeLabel = attrs.mode === 'local' ? '로컬 압축' : 'AI 정밀 압축';
      const savedPct = attrs.saved || '0%';
      const msgsCnt = attrs.msgs || '0';
      const filesCnt = attrs.files || '0';
      const bodyHtml = restBody ? renderMarkdown(restBody, ctx) : '<p>인계 내용이 비어 있습니다.</p>';
      return (
        `<details class="handoff-card" open>` +
          `<summary class="handoff-card-head">` +
            `<span class="handoff-card-badge">📦 HANDOFF</span>` +
            `<span class="handoff-card-from">from <strong>${esc(fromSlug)}</strong></span>` +
            (srcNode ? `<span class="node-pill ${nodeClass(srcNode)}">${esc(srcNode.toUpperCase())}</span>` : '') +
            `<span class="handoff-card-stat is-saved">${esc(savedPct)} 압축</span>` +
            `<span class="handoff-card-stat">${esc(modeLabel)} · 메시지 ${esc(msgsCnt)}건${Number(filesCnt) > 0 ? ` · 파일 ${esc(filesCnt)}건` : ''}</span>` +
          `</summary>` +
          `<div class="handoff-card-body">${bodyHtml}</div>` +
        `</details>`
      );
    }
  }
  const lines = rawStr
      .replace(/\r\n?/g, '\n')
      .split('\n'),
    out = [],
    lists = [];
  function closeTo(depth) {
    while (lists.length > depth) out.push(`</li></${lists.pop().tag}>`);
  }
  const cells = (line) =>
    line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((v) => v.trim());
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!i) {
      line = line.replace(/^\[(STEER(?:\s+@[^\]]+)?)\]\s+/, (_, label) => {
        out.push(`<span class="steer-badge">${esc(label)}</span>`);
        return '';
      });
      line = line.replace(
        /^\[(PLAN|GOAL|BOOST|REVIEW|GRILL-ME|DEBUG|TEAMWORK|TLDR|RELAY(?:\s+\d+T)?|\$[a-zA-Z0-9._-]+)\](?:\s+|$)/,
        (_, label) => {
          const cls = label.startsWith('$')
            ? 'mode-skill'
            : label.startsWith('RELAY')
              ? 'mode-relay'
              : `mode-${label.toLowerCase()}`;
          out.push(`<span class="mode-badge ${cls}">${esc(label)}</span>`);
          return '';
        }
      );
    }
    if (line.trim() === '<!-- GOAL_COMPLETE -->') {
      closeTo(0);
      out.push('<div><span class="mode-badge mode-done">✓ GOAL COMPLETE</span></div>');
      continue;
    }
    if (line.trim() === '<!-- GOAL_BLOCKED -->') {
      closeTo(0);
      out.push('<div><span class="mode-badge mode-blocked">⛔ GOAL BLOCKED</span></div>');
      continue;
    }
    if (line.trim() === '<!-- RELAY_DONE -->') {
      closeTo(0);
      out.push('<div><span class="mode-badge mode-done">✓ RELAY DONE</span></div>');
      continue;
    }
    const item = line.match(/^(\s*)([-*+]|\d+\.)\s+(.+)/);
    if (item) {
      const depth = item[1].replace(/\t/g, '    ').length,
        tag = item[2].endsWith('.') ? 'ol' : 'ul';
      while (lists.length && lists.at(-1).depth > depth) closeTo(lists.length - 1);
      if (lists.at(-1)?.depth === depth && lists.at(-1).tag !== tag) closeTo(lists.length - 1);
      if (lists.at(-1)?.depth === depth) out.push('</li>');
      else {
        lists.push({ depth, tag });
        out.push('<' + tag + '>');
      }
      const task = item[3].match(/^\[([ xX])\]\s+/);
      out.push(
        `<li${task ? ' class="task-item"' : ''}>` +
          (task ? `<input type="checkbox" disabled ${task[1] === ' ' ? '' : 'checked'}><span>` : '') +
          renderInline(item[3].slice(task?.[0].length || 0), 0, mediaCtx) +
          (task ? '</span>' : '')
      );
      continue;
    }
    closeTo(0);
    if (!line.trim()) continue;
    const fence = line.match(/^\s*(`{3,})\s*([^\s`]*)/);
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    const alert = line.match(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)/);
    if (fence) {
      const lang = fence[2] || 'text',
        body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i]);
      const lineCount = body.length;
      const isLong = lineCount > 28;
      const gutterHtml = Array.from({ length: Math.max(1, lineCount) }, (_, idx) => `<span>${idx + 1}</span>`).join('');
      out.push(
        `<div class="code-block-wrap${isLong ? ' is-collapsible' : ''}" data-code-lines="${lineCount}" data-code-lang="${esc(lang)}">` +
          `<div class="code-block-head">` +
          `<span class="code-head-left"><span class="lang-dot ${langDotClass(lang)}" aria-hidden="true"></span><b>${esc(lang)}</b><span>${lineCount}줄</span></span>` +
          `<span class="code-head-actions"><button type="button" class="code-tool-btn code-lines-btn" title="줄 번호 표시 전환">#</button><button type="button" class="code-tool-btn code-save-btn" title="코드 파일로 저장">저장</button><button type="button" class="code-tool-btn code-copy-btn">복사</button></span>` +
          `</div>` +
          `<div class="code-body"><div class="code-gutter" aria-hidden="true">${gutterHtml}</div><pre><code>${highlight(body.join('\n'), lang)}</code></pre>${isLong ? '<div class="code-collapse-fade"></div>' : ''}</div>` +
          (isLong
            ? `<div class="code-expand-bar"><button type="button" class="code-expand-btn">코드 전체 펼치기 (${lineCount}줄)</button></div>`
            : '') +
          `</div>`
      );
    } else if (heading) {
      const tag = 'h' + heading[1].length;
      out.push(`<${tag}>${renderInline(heading[2], 0, mediaCtx)}</${tag}>`);
    } else if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) out.push('<hr>');
    else if (alert) {
      const icons = { NOTE: 'ⓘ', TIP: '✧', IMPORTANT: '◆', WARNING: '⚠', CAUTION: '⛔' };
      const body = [alert[2]];
      while (lines[i + 1]?.startsWith('>')) body.push(lines[++i].replace(/^>\s?/, ''));
      out.push(
        `<blockquote class="callout ${alert[1]}"><b>${icons[alert[1]]} ${alert[1]}</b>${body
          .filter(Boolean)
          .map((l) => renderInline(l, 0, mediaCtx))
          .join('<br>')}</blockquote>`
      );
    } else if (line.startsWith('>')) {
      const qLines = [line.replace(/^>\s?/, '')];
      while (
        lines[i + 1]?.startsWith('>') &&
        !/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(lines[i + 1])
      ) {
        qLines.push(lines[++i].replace(/^>\s?/, ''));
      }
      out.push('<blockquote>' + qLines.map((l) => renderInline(l, 0, mediaCtx)).join('<br>') + '</blockquote>');
    } else if (
      line.includes('|') &&
      lines[i + 1]?.includes('|') &&
      cells(lines[i + 1]).every((v) => /^:?-{2,}:?$/.test(v))
    ) {
      const align = cells(lines[++i]).map((v) => (v.endsWith(':') ? (v.startsWith(':') ? 'center' : 'right') : 'left'));
      const row = (r, tag) =>
        '<tr>' +
        cells(r)
          .map((v, j) => `<${tag} style="text-align:${align[j] || 'left'}">${renderInline(v, 0, mediaCtx)}</${tag}>`)
          .join('') +
        '</tr>';
      out.push('<div class="md-table-wrap"><table class="md-table"><thead>' + row(line, 'th') + '</thead><tbody>');
      while (lines[i + 1]?.includes('|')) out.push(row(lines[++i], 'td'));
      out.push('</tbody></table></div>');
    } else out.push('<p>' + renderInline(line, 0, mediaCtx) + '</p>');
  }
  closeTo(0);
  const galleryHtml = renderAutoMediaGalleryHtml(mediaCtx.autoImages, mediaCtx.inlineImageKeys);
  if (galleryHtml) out.push(galleryHtml);
  const fileGalleryHtml = renderAutoFileGalleryHtml(mediaCtx.autoFiles);
  if (fileGalleryHtml) out.push(fileGalleryHtml);
  return out.join('');
}

function getActiveChannel() {
  return state.channels.find((c) => c.id === state.activeChannelId) || null;
}

function getNode(nodeId) {
  return state.nodes.find((n) => n.id === nodeId) || null;
}

function getCatalogForNode(nodeId) {
  const node = getNode(nodeId);
  if (node?.models?.length) return node.models;
  const merged = [];
  const seen = new Set();
  for (const n of state.nodes) {
    for (const m of n.models || []) {
      if (!m?.id || seen.has(m.id)) continue;
      seen.add(m.id);
      merged.push(m);
    }
  }
  if (merged.length > 0) return merged;
  return [
    { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', provider: 'codex', family: 'gpt', isDefault: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6-sol', displayName: 'GPT-6-Sol', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna', provider: 'codex', family: 'gpt', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'gpt-reserve', displayName: 'GPT-Reserve', provider: 'codex', family: 'gpt', isDefault: false, hidden: true, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-4-neon', displayName: 'Gemini Neon', provider: 'antigravity', family: 'gemini', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-4-carbon', displayName: 'Gemini Carbon', provider: 'antigravity', family: 'gemini', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-helium', displayName: 'Gemini Helium', provider: 'antigravity', family: 'gemini', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-4-hydrogen', displayName: 'Gemini Hydrogen', provider: 'antigravity', family: 'gemini', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', provider: 'antigravity', family: 'orchestrator', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', provider: 'antigravity', family: 'orchestrator', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:claude-opus-5-5', displayName: 'Claude Opus 5.5', provider: 'antigravity', family: 'claude', isDefault: false, supportedReasoningEfforts: [] },
    { id: 'agy:claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'antigravity', family: 'claude', isDefault: false, supportedReasoningEfforts: [] },
  ];
}

function getChannelModels(ch) {
  if (!ch) return [state.config?.defaults?.model || 'gpt-6.3-astra'];
  if (Array.isArray(ch.models) && ch.models.length > 0) return ch.models;
  return [ch.model || state.config?.defaults?.model || 'gpt-6.3-astra'];
}

function resolveNodeOs(nodeOrId) {
  if (!nodeOrId) return 'linux';
  let rawOs = '';
  let rawId = '';
  if (typeof nodeOrId === 'object') {
    rawOs = String(nodeOrId.os || '').toLowerCase();
    rawId = String(nodeOrId.id || '').toLowerCase();
  } else {
    rawId = String(nodeOrId).toLowerCase();
    const found = getNode(rawId);
    if (found?.os) rawOs = String(found.os).toLowerCase();
  }
  if (rawOs === 'macos' || rawOs === 'mac' || rawOs === 'darwin' || rawOs === 'osx') return 'macos';
  if (rawOs === 'windows' || rawOs === 'win' || rawOs === 'win32') return 'windows';
  if (rawOs === 'linux') return 'linux';
  if (rawId === 'mac' || rawId.startsWith('mac')) return 'macos';
  if (rawId === 'win' || rawId.startsWith('win')) return 'windows';
  return 'linux';
}

function nodeClass(nodeOrId) {
  const os = resolveNodeOs(nodeOrId);
  if (os === 'windows') return 'node-win';
  if (os === 'macos') return 'node-mac';
  return 'node-linux';
}

const NODE_ACCENT_PALETTE = [
  '#38bdf8', // sky
  '#f59e0b', // amber
  '#f472b6', // pink
  '#a78bfa', // violet
  '#34d399', // emerald
  '#fb7185', // rose
  '#22d3ee', // cyan
  '#facc15', // yellow
];

function hashStringIdx(str, mod) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % mod;
}

function nodeAccentColor(nodeOrId) {
  const id = typeof nodeOrId === 'object' ? String(nodeOrId?.id || '') : String(nodeOrId || '');
  const low = id.toLowerCase();
  if (low === 'mac') return '#a78bfa';
  if (low === 'linux') return '#34d399';
  if (low === 'win') return '#38bdf8';
  return NODE_ACCENT_PALETTE[hashStringIdx(low, NODE_ACCENT_PALETTE.length)];
}

function extractHostnameFromLabel(label) {
  const s = String(label || '').trim();
  const m = s.match(/\(([^()]+)\)\s*$/);
  if (m && m[1] && !/^(로컬|local|remote)$/i.test(m[1].trim())) {
    return m[1].trim();
  }
  return s;
}

function nodeIdentityInfo(nodeOrId) {
  const rawId = typeof nodeOrId === 'object' ? String(nodeOrId?.id || '') : String(nodeOrId || '');
  const n = typeof nodeOrId === 'object' && nodeOrId ? nodeOrId : getNode(rawId);
  const id = n?.id || rawId || 'node';
  const short = (n?.short || id.slice(0, 4)).toUpperCase();
  const meta = n?.meta && typeof n.meta === 'object' ? n.meta : {};
  const label = String(n?.label || id).trim();
  const hostname = String(meta.hostname || meta.host || extractHostnameFromLabel(label) || id).trim();
  const primaryName = hostname || label || id;
  const color = nodeAccentColor(n || id);
  const os = resolveNodeOs(n || id);
  return { id, short, hostname, label, primaryName, color, os, node: n };
}

function renderNodeIdentityPill(nodeId, { showDetail = true, compact = false } = {}) {
  if (!nodeId) return '';
  const info = nodeIdentityInfo(nodeId);
  const detailText = showDetail ? info.hostname || info.label : '';
  return `<span class="node-id-pill ${compact ? 'compact' : ''}" style="--node-accent:${info.color}" title="${esc(`${info.hostname} (@${info.id})`)}">${osIcon(info.node || info.id)}<strong>${esc(detailText || info.short)}</strong></span>`;
}

function personAvatarColor(name) {
  const palette = ['#5865f2', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#8b5cf6', '#ef4444'];
  return palette[hashStringIdx(String(name || 'user').toLowerCase(), palette.length)];
}

function personInitial(name) {
  const s = String(name || '').trim();
  if (!s) return 'U';
  return s.slice(0, 1).toUpperCase();
}

function getOrchestratorMentionHandle(ch) {
  const raw = String(ch?.orchestrator?.label || '').trim();
  if (raw && /^[\p{L}\p{N}_:.-]+$/u.test(raw)) return raw;
  return 'orchestrator';
}

function parseSteerTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return { nodeId: null, model: null };
  const idx = s.indexOf('::');
  if (idx > 0) {
    return { nodeId: s.slice(0, idx) || null, model: s.slice(idx + 2) || null };
  }
  return { nodeId: null, model: s };
}

function composerHasMention(text, handle) {
  const token = `@${String(handle || '').trim()}`;
  if (!token || token === '@') return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'i').test(String(text || ''));
}

function insertQuickMention(handle, { toggle = false } = {}) {
  const input = $('composer-input');
  if (!input || input.disabled) return;
  const token = `@${String(handle || '').trim()}`;
  if (!token || token === '@') return;
  const cur = input.value || '';
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'gi');
  if (re.test(cur)) {
    if (toggle) {
      const next = cur.replace(re, ' ').replace(/\s{2,}/g, ' ').replace(/^\s+/, '');
      input.value = next;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    input.focus();
    return;
  }
  const next = cur.trim().length === 0 ? `${token} ` : `${token} ${cur.replace(/^\s+/, '')}`;
  input.value = next;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(next.length, next.length);
}

function syncMentionQuickBarActiveState() {
  const bar = $('composer-mention-bar');
  if (!bar || bar.classList.contains('hidden')) return;
  const cur = $('composer-input')?.value || '';
  bar.querySelectorAll('[data-quick-mention]').forEach((btn) => {
    btn.classList.toggle('is-targeted', composerHasMention(cur, btn.dataset.quickMention));
  });
}

function renderMentionQuickBar() {
  const bar = $('composer-mention-bar');
  const modelChips = $('composer-model-chips');
  const ch = getActiveChannel();
  if (!bar) return;
  const isMentionRoom = ch?.triggerMode === 'mention';
  bar.classList.toggle('hidden', !isMentionRoom);
  if (modelChips) modelChips.classList.toggle('hidden', isMentionRoom);
  if (!isMentionRoom) {
    if (bar.dataset.lastHtml) {
      bar.innerHTML = '';
      delete bar.dataset.lastHtml;
    }
    return;
  }

  const activeTurns = Array.isArray(ch.activeTurns) ? ch.activeTurns : [];
  const busyNodes = new Set(activeTurns.map((t) => t.nodeId));
  const chips = [];

  if (ch.orchestrator?.model) {
    const oHandle = getOrchestratorMentionHandle(ch);
    const oInfo = nodeIdentityInfo(ch.orchestrator.nodeId);
    const oBusy = activeTurns.some(
      (t) => t.nodeId === ch.orchestrator.nodeId && t.model === ch.orchestrator.model
    );
    const oOffline = oInfo.node?.status && oInfo.node.status !== 'online';
    const oEff = ch.orchestrator.effort ? `<span class="mention-chip-effort">${esc(ch.orchestrator.effort)}</span>` : '';
    chips.push(
      `<button type="button" class="mention-quick-chip is-orch${oBusy ? ' is-busy' : ''}${oOffline ? ' is-offline' : ''}" data-quick-mention="${esc(oHandle)}" title="설계자(${esc(oInfo.hostname)} · ${esc(ch.orchestrator.model)}) 멘션 토글">
        <span class="mention-chip-dot" aria-hidden="true"></span>
        <span>🧭 @${esc(oHandle)}</span>
        ${oEff}
      </button>`
    );
  }

  const participants = Array.isArray(ch.participants) ? ch.participants : [];
  for (const p of participants) {
    // Avoid duplicate chip when the orchestrator runs on the same node+model
    if (
      ch.orchestrator?.model &&
      ch.orchestrator.nodeId === p.nodeId &&
      (!p.model || p.model === ch.orchestrator.model)
    ) {
      continue;
    }
    const info = nodeIdentityInfo(p.nodeId);
    const isBusy = busyNodes.has(p.nodeId);
    const isOffline = info.node?.status && info.node.status !== 'online';
    const effTag = p.effort ? `<span class="mention-chip-effort">${esc(p.effort)}</span>` : '';
    chips.push(
      `<button type="button" class="mention-quick-chip${isBusy ? ' is-busy' : ''}${isOffline ? ' is-offline' : ''}" style="--chip-accent:${info.color}" data-quick-mention="${esc(info.hostname)}" title="${esc(info.hostname)} (@${esc(p.nodeId)} · ${esc(p.model || '기본')}) 멘션 토글">
        <span class="mention-chip-dot" aria-hidden="true"></span>
        <span>@${esc(info.hostname)}</span>
        ${effTag}
      </button>`
    );
  }

  if (participants.length > 0 || state.nodes.some((n) => n.enabled !== false)) {
    chips.push(
      `<button type="button" class="mention-quick-chip is-all" data-quick-mention="all" title="참여 중인 모든 PC에 동시 지시 (@all)">
        <span>⚡ @all</span>
      </button>`
    );
  }

  const html = chips.join('');
  if (bar.dataset.lastHtml !== html) {
    bar.dataset.lastHtml = html;
    bar.innerHTML = html;
    bar.querySelectorAll('[data-quick-mention]').forEach((btn) => {
      btn.addEventListener('click', () => {
        insertQuickMention(btn.dataset.quickMention, { toggle: true });
      });
    });
  }
  syncMentionQuickBarActiveState();
}

const PROMPT_TEMPLATES_KEY = 'agentcord:prompt-templates:v1';

function loadPromptTemplates() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROMPT_TEMPLATES_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((t) => t && t.id && t.title && t.body) : [];
  } catch {
    return [];
  }
}

function savePromptTemplates(list) {
  try {
    localStorage.setItem(PROMPT_TEMPLATES_KEY, JSON.stringify(list));
  } catch {
    // ignore quota errors
  }
}

function expandPromptTemplate(body, ch) {
  const orchHandle = ch?.orchestrator?.model ? `@${getOrchestratorMentionHandle(ch)}` : '@orchestrator';
  const channelName = ch?.name ? `#${ch.name}` : '#general';
  return String(body || '')
    .replace(/\{\{\s*orch\s*\}\}/gi, orchHandle)
    .replace(/\{\{\s*channel\s*\}\}/gi, channelName);
}

function openTemplateEditor({ id = '', title = '', body = '', scope = null } = {}) {
  const editor = $('tpl-editor');
  if (!editor) return;
  editor.classList.remove('hidden');
  if ($('tpl-edit-id')) $('tpl-edit-id').value = id || '';
  if ($('tpl-edit-title')) $('tpl-edit-title').value = title || '';
  if ($('tpl-edit-body')) $('tpl-edit-body').value = body || '';
  if ($('tpl-edit-scope')) $('tpl-edit-scope').value = scope || state.templatesScope || 'channel';
  $('tpl-edit-title')?.focus();
}

function closeTemplateEditor() {
  $('tpl-editor')?.classList.add('hidden');
  if ($('tpl-edit-id')) $('tpl-edit-id').value = '';
}

function renderTemplatesPopover() {
  const pop = $('templates-popover');
  const btn = $('btn-templates-pop');
  if (!pop || !btn) return;
  pop.classList.toggle('hidden', !state.templatesPopoverOpen);
  btn.classList.toggle('open', state.templatesPopoverOpen);
  btn.setAttribute('aria-expanded', String(state.templatesPopoverOpen));
  if (!state.templatesPopoverOpen) return;

  const ch = getActiveChannel();
  const scope = state.templatesScope === 'global' ? 'global' : 'channel';
  pop.querySelectorAll('[data-tpl-scope]').forEach((tab) => {
    const active = tab.dataset.tplScope === scope;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  const all = loadPromptTemplates();
  const filtered = all.filter((t) =>
    scope === 'global' ? t.scope === 'global' : t.scope === 'channel' && t.channelId === ch?.id
  );
  const listEl = $('tpl-list');
  if (!listEl) return;

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="tpl-empty">
        ${scope === 'channel' ? '이 채널에 저장된 템플릿이 없습니다.' : '공용 템플릿이 없습니다.'}<br/>
        자주 쓰는 지시문을 <strong>+ 입력창 저장</strong> 또는 <strong>+ 새 템플릿</strong>으로 등록해 두세요.
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered
    .map(
      (t) => `
      <div class="tpl-item" data-tpl-insert="${esc(t.id)}" title="클릭하여 입력창에 삽입">
        <div class="tpl-item-main">
          <div class="tpl-item-title">${esc(t.title)}</div>
          <div class="tpl-item-preview">${esc(t.body)}</div>
        </div>
        <div class="tpl-item-actions">
          <button type="button" class="member-mini-btn" data-tpl-edit="${esc(t.id)}" title="수정">✎</button>
          <button type="button" class="member-mini-btn stop" data-tpl-del="${esc(t.id)}" title="삭제">&times;</button>
        </div>
      </div>
    `
    )
    .join('');

  listEl.querySelectorAll('[data-tpl-insert]').forEach((row) => {
    row.addEventListener('click', () => {
      const item = all.find((x) => x.id === row.dataset.tplInsert);
      if (!item) return;
      const expanded = expandPromptTemplate(item.body, getActiveChannel());
      const ta = $('composer-input');
      if (ta && !ta.disabled) {
        ta.value = ta.value.trim() ? `${ta.value.replace(/\s+$/, '')}\n${expanded}` : expanded;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
      state.templatesPopoverOpen = false;
      renderTemplatesPopover();
    });
  });

  listEl.querySelectorAll('[data-tpl-edit]').forEach((editBtn) => {
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = all.find((x) => x.id === editBtn.dataset.tplEdit);
      if (!item) return;
      openTemplateEditor({ id: item.id, title: item.title, body: item.body, scope: item.scope });
    });
  });

  listEl.querySelectorAll('[data-tpl-del]').forEach((delBtn) => {
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = all.filter((x) => x.id !== delBtn.dataset.tplDel);
      savePromptTemplates(next);
      renderTemplatesPopover();
      toast('템플릿을 삭제했습니다.');
    });
  });
}

function parseNodeMetaText(rawText) {
  const out = {};
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function formatNodeMetaText(meta) {
  if (!meta || typeof meta !== 'object') return '';
  return Object.entries(meta)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function shortNodeTitle(n) {
  if (!n) return '';
  const suffix = n.transport === 'stdio' ? ' (로컬)' : '';
  if (n.label) return n.transport === 'stdio' && !n.label.includes('로컬') ? `${n.label}${suffix}` : n.label;
  if (n.id === 'mac') return `macOS${suffix}`;
  if (n.id === 'win') return `Windows PC${suffix}`;
  if (n.id === 'linux') return `Linux Server${suffix}`;
  return n.id;
}

function syncNodeSelectOptions() {
  if (!state.nodes || state.nodes.length === 0) return;
  const html = state.nodes
    .map((n) => {
      const info = nodeIdentityInfo(n);
      const suffix =
        n.enabled === false
          ? ' (비활성)'
          : n.status === 'online'
            ? ''
            : ` (${n.status || '오프라인'})`;
      return `<option value="${esc(n.id)}">${esc(info.hostname)} (@${esc(n.id)})${esc(suffix)}</option>`;
    })
    .join('');
  for (const selId of ['ins-node', 'new-ch-node', 'handoff-node', 'import-codex-node', 'invite-node-select']) {
    const sel = $(selId);
    if (!sel) continue;
    const prev = sel.value;
    if (sel.dataset.lastOpts !== html) {
      sel.dataset.lastOpts = html;
      sel.innerHTML = html;
      if (prev && state.nodes.some((n) => n.id === prev)) sel.value = prev;
    }
  }
  const orchNodeSel = $('ins-orch-node');
  if (orchNodeSel) {
    const orchHtml = `<option value="">지정 안 함 (해제)</option>${html}`;
    const prev = orchNodeSel.value;
    if (orchNodeSel.dataset.lastOpts !== orchHtml) {
      orchNodeSel.dataset.lastOpts = orchHtml;
      orchNodeSel.innerHTML = orchHtml;
      if (prev && state.nodes.some((n) => n.id === prev)) orchNodeSel.value = prev;
    }
  }
}

let activeSidebarTab = 'nodes';

function setSidebarTab(tab) {
  const isAdmin = state.me?.isAdmin !== false;
  const target = tab === 'settings' && isAdmin ? 'settings' : 'nodes';
  activeSidebarTab = target;
  document.querySelectorAll('[data-sidebar-tab]').forEach((btn) => {
    const on = btn.dataset.sidebarTab === target;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  $('sidebar-pane-nodes')?.classList.toggle('hidden', target !== 'nodes');
  $('sidebar-pane-settings')?.classList.toggle('hidden', target !== 'settings');
}

function syncInspectorModeUi(mode) {
  const isMention = mode === 'mention';
  if ($('ins-trigger-mode')) $('ins-trigger-mode').value = isMention ? 'mention' : 'always';
  document.querySelectorAll('[data-trigger-btn]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.triggerBtn === (isMention ? 'mention' : 'always'));
  });
  const desc = $('ins-mode-desc');
  if (desc) {
    desc.textContent = isMention
      ? '여러 PC를 @멘션이나 설계자(@orchestrator)로 호출하는 단톡방입니다. 일반 입력은 채팅으로만 남습니다.'
      : '선택한 PC 1대와 바로 1:1로 작업하는 채널입니다.';
  }
  $('ins-single-pc-card')?.classList.toggle('hidden', isMention);
  $('ins-orch-card')?.classList.toggle('hidden', !isMention);
}

function populateOrchestratorModels(nodeId, selectedModel = null) {
  const modelSel = $('ins-orch-model');
  if (!modelSel) return;
  if (!nodeId) {
    modelSel.innerHTML = '<option value="">먼저 설계자 노드를 선택하세요</option>';
    modelSel.disabled = true;
    return;
  }
  modelSel.disabled = false;
  const catalog = getCatalogForNode(nodeId);
  const items = catalog.length
    ? catalog
    : [{ id: state.config?.defaults?.model || 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' }];
  const hasSelected = selectedModel && items.some((m) => m.id === selectedModel);
  const allItems = hasSelected
    ? items
    : selectedModel
      ? [{ id: selectedModel, displayName: selectedModel }, ...items]
      : items;
  modelSel.innerHTML = allItems
    .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)} (${esc(m.id)})</option>`)
    .join('');
  if (selectedModel) modelSel.value = selectedModel;
}

function applyIdentityUi() {
  const me = state.me || {
    authorId: 'owner',
    authorName: 'Owner',
    role: 'admin',
    scope: 'hub',
    channelId: null,
    isAdmin: true,
  };
  const isAdmin = Boolean(me.isAdmin);
  const isChannelScoped = me.scope === 'channel';
  const isViewer = me.role === 'viewer';

  document.body.classList.toggle('is-guest-session', !isAdmin);
  document.body.classList.toggle('is-channel-scoped', isChannelScoped);
  document.body.classList.toggle('is-viewer-role', isViewer);

  const profileNameEl = $('profile-name');
  if (profileNameEl) {
    const badge = isAdmin ? 'YOU' : isViewer ? 'VIEWER' : 'MEMBER';
    profileNameEl.innerHTML = `${esc(me.authorName || 'Owner')} <small>${esc(badge)}</small>`;
  }
  const profileSubEl = $('profile-sub');
  if (profileSubEl && !isAdmin) {
    profileSubEl.textContent = isViewer ? '보기 전용 초대 세션' : isChannelScoped ? '채널 초대 참여자' : '허브 초대 참여자';
  }

  const adminOnlyIds = [
    'btn-rail-new',
    'btn-rail-remote',
    'btn-rail-notify',
    'btn-open-remote',
    'btn-new-channel',
    'btn-import-codex',
    'btn-usage',
    'btn-handoff',
    'btn-share-qr',
    'btn-reset-thread',
    'btn-delete-channel',
    'btn-model-picker',
    'hdr-effort',
    'btn-hdr-fast',
    'hdr-sandbox',
  ];
  for (const id of adminOnlyIds) {
    $(id)?.classList.toggle('hidden', !isAdmin);
  }
  document.querySelector('.usage-sidebar-group')?.classList.toggle('hidden', !isAdmin);
  document.querySelector('.inspector-group')?.classList.toggle('hidden', !isAdmin);
  if (isChannelScoped) {
    document.querySelector('.node-rail')?.classList.add('hidden');
  } else {
    document.querySelector('.node-rail')?.classList.remove('hidden');
  }

  $('viewer-readonly-banner')?.classList.toggle('hidden', !isViewer);
  const composerInput = $('composer-input');
  const sendBtn = $('btn-send');
  const attachBtn = $('attach');
  const uploadInput = $('upload');
  if (composerInput) composerInput.disabled = isViewer;
  if (sendBtn) sendBtn.disabled = isViewer;
  if (attachBtn) attachBtn.disabled = isViewer;
  if (uploadInput) uploadInput.disabled = isViewer;
}

function findFallbackAgyNode(ch = null) {
  const participants = Array.isArray(ch?.participants) ? ch.participants : [];
  for (const p of participants) {
    const n = getNode(p.nodeId);
    if (n && n.enabled !== false && n.agyStatus === 'online' && (n.agyModelsCount || 0) > 0) return n;
  }
  return (
    state.nodes.find((n) => n.enabled !== false && n.agyStatus === 'online' && (n.agyModelsCount || 0) > 0) || null
  );
}

function resolvePresetModels(nodeId, preset, ch = null) {
  const catalog = getCatalogForNode(nodeId);
  const codexMods = catalog.filter((m) => m.provider !== 'antigravity' && !m.hidden);
  const allCodexMods = codexMods.length > 0 ? codexMods : catalog.filter((m) => m.provider !== 'antigravity');
  let agyMods = catalog.filter((m) => m.provider === 'antigravity');
  if (agyMods.length === 0) {
    const fbAgy = findFallbackAgyNode(ch || getActiveChannel());
    if (fbAgy) {
      agyMods = getCatalogForNode(fbAgy.id).filter((m) => m.provider === 'antigravity');
    }
  }
  const geminiMods = agyMods.filter((m) => m.family === 'gemini' || String(m.id).toLowerCase().includes('gemini'));
  const claudeMods = agyMods.filter((m) => m.family === 'claude' || String(m.id).toLowerCase().includes('claude'));

  const primaryCodex =
    allCodexMods.find((m) => m.isDefault)?.id ||
    allCodexMods[0]?.id ||
    state.config?.defaults?.model ||
    'gpt-6.3-astra';
  const primaryGemini =
    geminiMods.find((m) => m.isDefault)?.id || geminiMods[0]?.id || 'agy:gemini-4-neon';
  const primaryClaude = claudeMods[0]?.id || 'agy:claude-opus-5-5';

  if (preset === 'default') return [primaryCodex];
  if (preset === 'gpt-gemini') return [primaryCodex, primaryGemini];
  if (preset === 'trio3') return [primaryCodex, primaryGemini, primaryClaude];
  if (preset === 'gemini-all') {
    const picks = geminiMods.slice(0, 3).map((m) => m.id);
    return picks.length > 0 ? picks : ['agy:gemini-4-neon', 'agy:gemini-4-carbon', 'agy:gemini-helium'];
  }
  return [primaryCodex];
}

function avatarMeta(msg) {
  if (msg.authorKind === 'claude') {
    return {
      cls: 'avatar-claude',
      avatarHtml: renderBrandAvatarHtml(modelBrand('claude')),
      tag: 'MCP',
      tagCls: 'tag-claude',
      nameCls: 'author-claude',
    };
  }
  if (msg.authorKind === 'antigravity') {
    return {
      cls: 'avatar-antigravity',
      avatarHtml: renderBrandAvatarHtml(modelBrand('gemini')),
      tag: 'MCP',
      tagCls: 'tag-antigravity',
      nameCls: 'author-antigravity',
    };
  }
  if (msg.authorKind === 'codex-mcp') {
    return {
      cls: 'avatar-codex',
      avatarHtml: renderBrandAvatarHtml(modelBrand('openai')),
      tag: 'MCP',
      tagCls: 'tag-codex',
      nameCls: 'author-codex',
    };
  }
  if (isResponderKind(msg.authorKind)) {
    const nInfo = msg.nodeId ? nodeIdentityInfo(msg.nodeId) : null;
    const nodeDot = nInfo
      ? `<span class="avatar-node-badge" style="background:${nInfo.color}" title="${esc(nInfo.label)}">${esc(nInfo.short.slice(0, 4))}</span>`
      : '';
    return {
      avatarHtml: `<div class="avatar-node-wrap">${modelAvatar(msg.model)}${nodeDot}</div>`,
      tag: 'APP',
      tagCls: 'app-tag',
      nameCls: '',
      accentColor: modelColor(msg.model),
    };
  }
  const isSelf =
    (state.me?.authorId && msg.authorId === state.me.authorId) ||
    (!state.me && msg.authorKind === 'owner');
  const displayName = msg.authorName || 'Owner';
  const bg = personAvatarColor(displayName);
  const initial = personInitial(displayName);
  return {
    avatarHtml: `<div class="avatar avatar-member" style="background:${bg}">${esc(initial)}</div>`,
    tag: isSelf ? 'YOU' : msg.authorKind === 'member' ? 'MEMBER' : 'OWNER',
    tagCls: isSelf ? 'tag-owner' : 'tag-member',
    nameCls: 'author-owner',
    accentColor: bg,
  };
}

// --- Channel Model Mutation Helper ---
async function setChannelModels(ch, nextModels) {
  const clean = [...new Set(nextModels.map((m) => String(m || '').trim()).filter(Boolean))];
  if (clean.length === 0) {
    toast('최소 1개 이상의 모델을 선택해야 합니다.', true);
    return;
  }
  try {
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
      method: 'PATCH',
      body: { models: clean },
    });
    if (res?.channel) {
      upsertChannelLocal(res.channel);
      renderChannelSidebar();
      renderHeaderAndInspector();
    }
    toast(clean.length > 1 ? `병렬 모델 ${clean.length}개 선택됨` : `모델 → ${clean[0]}`);
  } catch (err) {
    toast(err.message, true);
  }
}

// --- Rendering ---
function renderRail() {
  document.querySelectorAll('.node-rail .rail-item[data-node-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nodeFilter === state.activeNodeFilter);
  });

  const container = $('rail-nodes');
  const nextHtml = state.nodes
    .map((n) => {
      const active = state.activeNodeFilter === n.id ? 'active' : '';
      const dotCls = `status-${n.status}`;
      const info = nodeIdentityInfo(n);
      const latency = n.latencyMs != null ? ` (${n.latencyMs}ms)` : '';
      return `
        <button class="rail-item rail-node-item ${active}" data-node-filter="${esc(n.id)}" style="--node-accent:${info.color}" title="${esc(`${info.hostname} (@${n.id}) · ${n.status}${latency}`)}">
          <span class="rail-pill"></span>
          <span class="rail-icon rail-node-icon">
            ${osIcon(n)}
            <span class="rail-short-badge">${esc(info.short.slice(0, 4))}</span>
            <span class="rail-status-dot ${dotCls}"></span>
          </span>
        </button>
      `;
    })
    .join('');

  if (container.dataset.lastHtml !== nextHtml) {
    container.dataset.lastHtml = nextHtml;
    container.innerHTML = nextHtml;
    container.querySelectorAll('.rail-item[data-node-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeNodeFilter = btn.dataset.nodeFilter;
        renderAll();
      });
    });
  }
}

function renderChannelSidebar() {
  const q = state.channelFilter.trim().toLowerCase();
  const filtered = state.channels.filter((c) => {
    if (state.activeNodeFilter !== 'all' && c.nodeId !== state.activeNodeFilter) return false;
    if (q && !c.name.toLowerCase().includes(q) && !c.slug.toLowerCase().includes(q)) return false;
    return true;
  });

  const running = filtered.filter((c) => c.running);
  const idle = filtered.filter((c) => !c.running);
  const titleNode = state.activeNodeFilter === 'all' ? null : getNode(state.activeNodeFilter);
  const nextTitle = titleNode ? shortNodeTitle(titleNode) : 'AgentCord';
  if ($('guild-title').textContent !== nextTitle) $('guild-title').textContent = nextTitle;

  $('sec-running').classList.toggle('hidden', running.length === 0);
  $('running-count').textContent = String(running.length);
  $('channel-count').textContent = String(idle.length);

  const renderItem = (c) => {
    const active = c.id === state.activeChannelId ? 'active' : '';
    const unread = state.unreadByChannel.get(c.id) || 0;
    const n = getNode(c.nodeId);
    const models = getChannelModels(c);
    return `
      <button class="channel-item ${active} ${unread > 0 ? 'unread' : ''}" data-channel-id="${esc(c.id)}">
        <span class="ch-hash">#</span>
        <span class="ch-name">${esc(c.name)}</span>
        ${c.running ? '<span class="ch-live-dot" title="실행 중"></span>' : ''}
        ${c.autoGoal ? '<span class="ch-goal-badge" title="오토 GOAL 켜짐 — 일반 메시지도 완료·독립 검증까지 자동 실행">🎯</span>' : ''}
        ${c.queueCount > 0 ? `<span class="ch-queue-badge" title="대기열 ${c.queueCount}건${c.queuePaused ? ' (일시정지)' : ''}">Q${c.queueCount}</span>` : ''}
        ${models.length > 1 ? `<span class="ch-multi-badge" title="${esc(models.join(', '))}">×${models.length}</span>` : ''}
        ${unread > 0 ? `<span class="ch-unread-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
        <span class="node-pill ${nodeClass(c.nodeId)}">${esc(n?.short || c.nodeId.toUpperCase())}</span>
      </button>
    `;
  };

  const runningEl = $('running-list');
  const channelEl = $('channel-list');
  const runningHtml = running.map(renderItem).join('');
  const channelHtml =
    idle.map(renderItem).join('') ||
    `<div style="padding:8px 10px;color:#8b909a;font-size:12px">${
      running.length > 0 ? '모든 채널이 위에서 실행 중입니다.' : '일치하는 채널이 없습니다.'
    }</div>`;

  const bindChannelButtons = (root) => {
    root.querySelectorAll('.channel-item[data-channel-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectChannel(btn.dataset.channelId);
        closeDrawers();
      });
    });
  };

  if (runningEl.dataset.lastHtml !== runningHtml) {
    runningEl.dataset.lastHtml = runningHtml;
    runningEl.innerHTML = runningHtml;
    bindChannelButtons(runningEl);
  }
  if (channelEl.dataset.lastHtml !== channelHtml) {
    channelEl.dataset.lastHtml = channelHtml;
    channelEl.innerHTML = channelHtml;
    bindChannelButtons(channelEl);
  }

  const onlineNodes = state.nodes.filter((n) => n.status === 'online').length;
  const profileSub = `노드 ${onlineNodes}/${state.nodes.length} 온라인`;
  if ($('profile-sub').textContent !== profileSub) $('profile-sub').textContent = profileSub;
}

function renderModelPopover() {
  const ch = getActiveChannel();
  const popover = $('model-popover');
  const btn = $('btn-model-picker');
  popover.classList.toggle('hidden', !state.modelPopoverOpen);
  btn.classList.toggle('open', state.modelPopoverOpen);
  if (!state.modelPopoverOpen || !ch) return;

  const selected = getChannelModels(ch);
  const selectedSet = new Set(selected);
  const rawCatalog = getCatalogForNode(ch.nodeId);
  const hasLocalAgy = rawCatalog.some((m) => m.provider === 'antigravity');
  const fbAgyNode = hasLocalAgy ? null : findFallbackAgyNode(ch);
  const delegatedAgyModels = fbAgyNode
    ? getCatalogForNode(fbAgyNode.id)
        .filter((m) => m.provider === 'antigravity')
        .map((m) => ({ ...m, _viaNodeShort: nodeIdentityInfo(fbAgyNode).short || fbAgyNode.id.toUpperCase() }))
    : [];
  const catalog = [...rawCatalog, ...delegatedAgyModels];
  const hasLiveCodexCatalog = catalog.some((m) => m.provider !== 'antigravity');
  const hasLiveAgyCatalog = catalog.some((m) => m.provider === 'antigravity');
  const extraModels = selected
    .filter((id) => !catalog.some((m) => m.id === id))
    .map((id) => {
      const agy = isAgyModel(id);
      return {
        id,
        displayName: id.replace(/^agy:/i, ''),
        provider: agy ? 'antigravity' : 'codex',
        _unsupported: agy ? hasLiveAgyCatalog : hasLiveCodexCatalog,
        ...(agy && fbAgyNode ? { _viaNodeShort: nodeIdentityInfo(fbAgyNode).short || fbAgyNode.id.toUpperCase() } : {}),
      };
    });
  const allModels = [...catalog, ...extraModels];

  const codexCount = allModels.filter((m) => m.provider !== 'antigravity').length;
  const agyCount = allModels.filter((m) => m.provider === 'antigravity').length;

  document.querySelectorAll('[data-provider-tab]').forEach((t) => {
    const k = t.dataset.providerTab;
    t.classList.toggle('active', k === state.providerTab);
    if (k === 'all') t.textContent = `전체 (${allModels.length})`;
    else if (k === 'codex') t.textContent = `Codex (${codexCount})`;
    else t.textContent = `Antigravity (${agyCount})`;
  });

  const visibleModels =
    state.providerTab === 'all'
      ? allModels
      : allModels.filter((m) =>
          state.providerTab === 'antigravity' ? m.provider === 'antigravity' : m.provider !== 'antigravity'
        );

  $('popover-subtitle').textContent =
    selected.length > 1
      ? `현재 ${selected.length}개 모델 병렬 응답 활성 (${selected.map(modelShortLabel).join(' + ')})`
      : '1개 선택 시 단일 대화, 2개 이상 선택 시 병렬 비교';

  const listEl = $('popover-model-list');
  if (visibleModels.length === 0) {
    const node = getNode(ch.nodeId);
    listEl.innerHTML = `<div style="padding:14px 10px;color:#9fa6b0;font-size:12px">${
      state.providerTab === 'antigravity'
        ? esc(node?.agyLastError || '이 노드에 Antigravity CLI(agy)가 연결되지 않았습니다.')
        : '사용 가능한 모델이 없습니다.'
    }</div>`;
    return;
  }

  listEl.innerHTML = visibleModels
    .map((m) => {
      const checked = selectedSet.has(m.id);
      const isAgy = m.provider === 'antigravity' || isAgyModel(m.id);
      const efforts = (m.supportedReasoningEfforts || [])
        .map((e) => (typeof e === 'string' ? e : e.reasoningEffort))
        .filter(Boolean);
      const effortRange = efforts.length ? `${efforts[0]}–${efforts[efforts.length - 1]}` : 'auto';
      return `
        <div class="model-option-row ${checked ? 'selected' : ''}" data-model-row="${esc(m.id)}">
          <input type="checkbox" ${checked ? 'checked' : ''} data-model-check="${esc(m.id)}" />
          ${renderMiniBrandIconHtml(m.id)}
          <div class="model-opt-info">
            <div class="model-opt-top">
              <span class="model-opt-name">${esc(m.displayName || m.id)}</span>
              <span class="role-tag ${isAgy ? 'tag-provider-agy' : 'tag-provider-codex'}">${isAgy ? 'AGY' : 'CODEX'}</span>
              ${m._viaNodeShort ? `<span class="role-tag tag-member">via ${esc(m._viaNodeShort)}</span>` : ''}
              ${m.isDefault ? '<span class="role-tag tag-codex">DEFAULT</span>' : ''}
              ${m.hidden ? '<span class="role-tag tag-interrupted">HIDDEN</span>' : ''}
              ${m._unsupported ? '<span class="role-tag tag-failed" title="현재 노드 지원 목록에 없는 미지원/지원 종료 모델">미지원</span>' : ''}
            </div>
            <div class="model-opt-meta">${esc(m.id)} · ${esc(effortRange)}</div>
          </div>
          <button type="button" class="model-solo-btn" data-model-solo="${esc(m.id)}" title="이 모델만 단독 선택">단독</button>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-model-row]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-model-solo]')) return;
      const id = row.dataset.modelRow;
      const cur = getChannelModels(ch);
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      if (next.length === 0) {
        toast('최소 1개 모델은 선택되어 있어야 합니다.', true);
        renderModelPopover();
        return;
      }
      setChannelModels(ch, next);
    });
  });

  listEl.querySelectorAll('[data-model-solo]').forEach((soloBtn) => {
    soloBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = soloBtn.dataset.modelSolo;
      setChannelModels(ch, [id]);
      state.modelPopoverOpen = false;
      renderModelPopover();
    });
  });
}

const FAST_ICON_SVG =
  '<svg class="fast-icon" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 6v12l8.5-6L13 6zM4 6v12l8.5-6L4 6z"/></svg>';

function isChannelFast(ch) {
  return String(ch?.serviceTier || '').toLowerCase() === 'fast';
}

function getFastTierDescription(ch) {
  if (!ch) return '1.5–2x 속도';
  const catalog = getCatalogForNode(ch.nodeId);
  const codexModels = getChannelModels(ch).filter((m) => !isAgyModel(m));
  for (const id of codexModels) {
    const entry = catalog.find((m) => m.id === id);
    const tier = entry?.serviceTiers?.[0];
    if (tier?.description) return tier.description;
  }
  return '1.5–2x 속도 · 사용량 증가';
}

async function setChannelFastMode(ch, enabled) {
  if (!ch) return;
  const nextTier = enabled ? 'fast' : 'default';
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
      method: 'PATCH',
      body: { serviceTier: nextTier },
    });
    const hasCodex = getChannelModels(ch).some((m) => !isAgyModel(m));
    if (enabled) {
      toast(
        hasCodex
          ? `⏩ Fast 모드 켜짐 (${getFastTierDescription(ch)})`
          : '⏩ Fast 모드 켜짐 (Codex 모델 선택 시 적용됩니다)'
      );
    } else {
      toast('Fast 모드를 끄고 표준 속도로 전환했습니다.');
    }
  } catch (err) {
    toast(err.message, true);
  }
}

async function setChannelAutoGoal(ch, enabled) {
  if (!ch) return;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
      method: 'PATCH',
      body: { autoGoal: Boolean(enabled) },
    });
    if (res?.channel) {
      upsertChannelLocal(res.channel);
      renderChannelSidebar();
      renderHeaderAndInspector();
    }
    toast(
      enabled
        ? '🎯 오토 GOAL ON — 이 채널의 일반 메시지도 완료·독립 검증까지 자동 실행됩니다.'
        : '오토 GOAL OFF — /goal 명령으로만 자율 루프가 실행됩니다.'
    );
  } catch (err) {
    toast(err.message, true);
  }
}

async function setChannelGroupSync(ch, enabled) {
  if (!ch) return;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
      method: 'PATCH',
      body: { groupSync: Boolean(enabled) },
    });
    if (res?.channel) {
      upsertChannelLocal(res.channel);
      renderHeaderAndInspector();
    }
    toast(
      enabled
        ? '💬 단톡 맥락 공유 ON — 각 모델이 다른 모델의 직전 발언을 자동으로 읽고 반응합니다.'
        : '단톡 맥락 공유 OFF — 각 모델이 독립 스레드로 블라인드 비교 응답합니다.'
    );
  } catch (err) {
    toast(err.message, true);
  }
}

function renderHeaderAndInspector() {
  const ch = getActiveChannel();
  if (!ch) return;
  const n = getNode(ch.nodeId);
  const models = getChannelModels(ch);

  $('active-channel-name').textContent = ch.name;
  const isMentionRoom = ch.triggerMode === 'mention';
  const pill = $('active-node-pill');
  const activeNodeInfo = nodeIdentityInfo(ch.nodeId);
  pill.textContent = activeNodeInfo.hostname;
  pill.className = `node-pill ${nodeClass(ch.nodeId)}${isMentionRoom ? ' hidden' : ''}`;
  pill.style.setProperty('--node-accent', activeNodeInfo.color);
  $('btn-model-picker')?.classList.toggle('hidden', isMentionRoom);
  $('active-cwd-pill')?.classList.toggle('hidden', isMentionRoom);
  $('hdr-effort')?.classList.toggle('hidden', isMentionRoom);
  $('btn-hdr-fast')?.classList.toggle('hidden', isMentionRoom);
  $('hdr-trigger-pill')?.classList.toggle('hidden', !isMentionRoom);
  const orchPill = $('hdr-orch-pill');
  if (orchPill) {
    const hasOrch = Boolean(ch.orchestrator && ch.orchestrator.model);
    orchPill.classList.toggle('hidden', !hasOrch);
    if (hasOrch) {
      const orchShort = ch.orchestrator.label || modelShortLabel(ch.orchestrator.model);
      const effPart = ch.orchestrator.effort ? ` · ${ch.orchestrator.effort}` : '';
      const maxR = Number(ch.orchestrator.maxDispatchRounds) || 1;
      const autoPart = ch.orchestrator.autoDispatch
        ? maxR > 1
          ? ` · 자율 ${maxR}R`
          : ' · 자동배정'
        : '';
      orchPill.textContent = `🧭 ${orchShort}${effPart}${autoPart}`;
      orchPill.title = `설계자(Orchestrator): ${ch.orchestrator.nodeId} / ${ch.orchestrator.model}${effPart}${autoPart}`;
    }
  }
  $('btn-hdr-auto-goal')?.classList.toggle('hidden', !ch.autoGoal);

  const hdrDotsEl = $('hdr-model-dots');
  const hdrDotsHtml = models
    .slice(0, 3)
    .map((m) => renderMiniBrandIconHtml(m))
    .join('');
  if (hdrDotsEl.dataset.lastHtml !== hdrDotsHtml) {
    hdrDotsEl.dataset.lastHtml = hdrDotsHtml;
    hdrDotsEl.innerHTML = hdrDotsHtml;
  }
  $('hdr-model-label').textContent =
    models.length === 1 ? modelDisplayLabel(models[0], ch.nodeId) : `${models.length}개 모델`;

  $('active-cwd-pill').textContent = ch.cwd || '~';
  $('active-cwd-pill').title = ch.cwd || '';

  $('hdr-effort').value = ch.effort || 'medium';
  const fastOn = isChannelFast(ch);
  const hasCodexModel = models.some((m) => !isAgyModel(m));
  const fastBtn = $('btn-hdr-fast');
  if (fastBtn) {
    fastBtn.classList.toggle('active', fastOn);
    fastBtn.classList.toggle('codex-only-dim', !hasCodexModel);
    fastBtn.setAttribute('aria-pressed', String(fastOn));
    fastBtn.title = !hasCodexModel
      ? `Codex 전용 Fast 모드 (${fastOn ? 'ON' : 'OFF'} · 현재 채널은 Antigravity 모델만 선택됨)`
      : fastOn
        ? `Codex Fast 모드 켜짐 (${getFastTierDescription(ch)}) — 클릭하여 끄기`
        : `Codex Fast 모드 꺼짐 (표준 속도) — 클릭하여 켜기 (${getFastTierDescription(ch)})`;
  }
  $('hdr-sandbox').value = ch.sandbox || 'workspace-write';
  $('btn-stop-turn').classList.toggle('hidden', !ch.running);

  // Inspector fields
  syncNodeSelectOptions();
  $('ins-node').value = ch.nodeId;
  $('ins-cwd').value = ch.cwd || '';
  $('ins-effort').value = ch.effort || 'medium';
  $('ins-approval').value = ch.approvalPolicy || 'on-request';
  if ($('ins-fast')) $('ins-fast').value = fastOn ? 'fast' : 'default';
  if ($('ins-auto-goal')) $('ins-auto-goal').value = ch.autoGoal ? 'on' : 'off';
  if ($('ins-group-sync')) $('ins-group-sync').value = ch.groupSync !== false ? 'on' : 'off';
  syncInspectorModeUi(ch.triggerMode === 'mention' ? 'mention' : 'always');
  const settingsTabBtn = document.querySelector('[data-sidebar-tab="settings"]');
  if (settingsTabBtn) settingsTabBtn.classList.toggle('hidden', state.me?.isAdmin === false);
  if (state.me?.isAdmin === false && activeSidebarTab === 'settings') setSidebarTab('nodes');
  if ($('ins-orch-node')) {
    const orchNode = ch.orchestrator?.nodeId || '';
    $('ins-orch-node').value = orchNode;
    populateOrchestratorModels(orchNode, ch.orchestrator?.model || null);
    if ($('ins-orch-effort')) $('ins-orch-effort').value = ch.orchestrator?.effort || '';
    if ($('ins-orch-auto-dispatch')) $('ins-orch-auto-dispatch').checked = Boolean(ch.orchestrator?.autoDispatch);
    if ($('ins-orch-max-rounds')) {
      const rVal = String(ch.orchestrator?.maxDispatchRounds || 1);
      const sel = $('ins-orch-max-rounds');
      if (![...sel.options].some((o) => o.value === rVal)) {
        const opt = document.createElement('option');
        opt.value = rVal;
        opt.textContent = `최대 ${rVal}라운드 자율 반복`;
        sel.appendChild(opt);
      }
      sel.value = rVal;
      sel.disabled = !ch.orchestrator?.autoDispatch;
    }
    if ($('ins-orch-label')) $('ins-orch-label').value = ch.orchestrator?.label || '';
    if ($('ins-orch-instructions')) $('ins-orch-instructions').value = ch.orchestrator?.instructions || '';
    $('btn-ins-orch-clear')?.classList.toggle('hidden', !ch.orchestrator);
  }
  $('ins-topic').value = ch.topic || '';

  const insModelsBox = $('ins-models-box');
  const insModelsHtml = models
    .map(
      (m) => `
      <span class="model-chip">
        ${renderMiniBrandIconHtml(m)}
        ${esc(m)}
        ${models.length > 1 ? `<button type="button" class="model-chip-x" data-remove-model="${esc(m)}" title="모델 제거">&times;</button>` : ''}
      </span>
    `
    )
    .join('');

  if (insModelsBox.dataset.lastHtml !== insModelsHtml) {
    insModelsBox.dataset.lastHtml = insModelsHtml;
    insModelsBox.innerHTML = insModelsHtml;
    insModelsBox.querySelectorAll('[data-remove-model]').forEach((b) => {
      b.addEventListener('click', () => {
        const activeCh = getActiveChannel();
        if (!activeCh) return;
        setChannelModels(
          activeCh,
          getChannelModels(activeCh).filter((x) => x !== b.dataset.removeModel)
        );
      });
    });
  }

  const threadMap = ch.modelThreads || {};
  const threadCount = Object.keys(threadMap).length;
  $('ins-thread-id').textContent =
    threadCount > 1
      ? `${threadCount}개 모델 스레드 활성 (${ch.threadId?.slice(0, 12) || 'active'}…)`
      : ch.threadId || '미생성 (첫 대화 시 자동 생성)';
  $('ins-thread-id').dataset.copyVal = ch.threadId || '';

  renderComposerState(ch);
  if (state.modelPopoverOpen) renderModelPopover();
}

const QUEUE_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h7"/><path d="M18 14v6M15 17h6"/></svg>';

function renderQueueTray(ch) {
  const tray = $('queue-tray');
  if (!tray) return;
  const items = Array.isArray(ch?.queuedMessages) ? ch.queuedMessages : [];
  if (!ch || items.length === 0) {
    tray.classList.add('hidden');
    tray.classList.remove('is-paused');
    delete tray.dataset.lastHtml;
    tray.innerHTML = '';
    return;
  }

  const paused = Boolean(ch.queuePaused);
  tray.classList.remove('hidden');
  tray.classList.toggle('is-paused', paused);
  const statusText = paused
    ? ch.running
      ? '일시정지됨 (완료 후 수동 재개)'
      : '일시정지됨 — 재개 클릭 시 바로 실행'
    : ch.running
      ? '현재 턴 완료 후 순서대로 자동 실행'
      : '실행 준비 중...';

  const trayHtml = `
    <div class="queue-tray-head">
      <div class="queue-tray-title">
        ${QUEUE_ICON_SVG}
        <span>대기열 ${items.length}건</span>
        <span class="queue-status-pill">${esc(statusText)}</span>
      </div>
      <div class="queue-tray-actions">
        <button type="button" class="queue-head-btn ${paused ? 'resume' : ''}" id="btn-queue-toggle-pause">${paused ? (ch.running ? '▶ 자동 실행 재개' : '▶ 지금 실행') : '⏸ 일시정지'}</button>
        <button type="button" class="queue-head-btn danger" id="btn-queue-clear">전체 비우기</button>
      </div>
    </div>
    <div class="queue-list">
      ${items
        .map((item, idx) => {
          const preview = String(item.message || '').replace(/\s+/g, ' ').trim();
          const metaParts = [];
          if (item.replyTo) metaParts.push(`↩ ${item.replyTo.authorName}`);
          if (item.models?.length) metaParts.push(`@${item.models.map(modelShortLabel).join(',')}`);
          return `
            <div class="queue-item" data-queue-id="${esc(item.id)}">
              <span class="queue-pos">#${idx + 1}</span>
              <div class="queue-item-body">
                ${metaParts.map((m) => `<span class="queue-item-meta">${esc(m)}</span>`).join('')}
                <span class="queue-item-text" title="${esc(item.message)}">${esc(preview)}</span>
              </div>
              <div class="queue-item-actions">
                <button type="button" class="queue-act-btn" data-q-up="${esc(item.id)}" ${idx === 0 ? 'disabled' : ''} title="순서 한 칸 위로">↑</button>
                ${ch.running ? `<button type="button" class="queue-act-btn steer" data-q-steer="${esc(item.id)}" title="지금 실행 중인 턴에 즉시 개입(Steer)으로 전환">⚡</button>` : ''}
                <button type="button" class="queue-act-btn" data-q-edit="${esc(item.id)}" title="입력창으로 꺼내 수정">✎</button>
                <button type="button" class="queue-act-btn del" data-q-del="${esc(item.id)}" title="대기열에서 삭제">×</button>
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
  if (tray.dataset.lastHtml === trayHtml) return;
  tray.dataset.lastHtml = trayHtml;
  tray.innerHTML = trayHtml;

  $('btn-queue-toggle-pause')?.addEventListener('click', async () => {
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/pause`, {
        method: 'POST',
        body: { paused: !paused },
      });
      toast(!paused ? '대기열 자동 실행을 일시정지했습니다.' : '대기열 실행을 재개했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-queue-clear')?.addEventListener('click', async () => {
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}/queue`, { method: 'DELETE' });
      toast('대기열을 비웠습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  tray.querySelectorAll('[data-q-up]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/${encodeURIComponent(btn.dataset.qUp)}/move`, {
          method: 'POST',
          body: { direction: 'up' },
        });
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  tray.querySelectorAll('[data-q-steer]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const parsedSteer = parseSteerTarget(state.steerTargetModel);
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/${encodeURIComponent(btn.dataset.qSteer)}/steer`, {
          method: 'POST',
          body: { model: parsedSteer.model, nodeId: parsedSteer.nodeId },
        });
        toast('대기 항목을 실시간 개입(Steer)으로 즉시 전달했습니다.');
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  tray.querySelectorAll('[data-q-edit]').forEach((btn) => {
    btn.onclick = async () => {
      const item = items.find((x) => x.id === btn.dataset.qEdit);
      if (!item) return;
      try {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/${encodeURIComponent(item.id)}`, {
          method: 'DELETE',
        });
        const ta = $('composer-input');
        ta.value = ta.value.trim() ? `${item.message}\n\n${ta.value}` : item.message;
        ta.dispatchEvent(new Event('input'));
        ta.focus();
        toast('대기 항목을 입력창으로 불러왔습니다.');
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  tray.querySelectorAll('[data-q-del]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/${encodeURIComponent(btn.dataset.qDel)}`, {
          method: 'DELETE',
        });
      } catch (err) {
        toast(err.message, true);
      }
    };
  });
}

function renderComposerState(ch) {
  const box = $('composer-box');
  const input = $('composer-input');
  const sendBtn = $('btn-send');
  const modeCodex = $('mode-codex');
  const modeSteer = $('mode-steer');
  const modeNote = $('mode-note');
  const steerSel = $('steer-target-select');
  const chipsEl = $('composer-model-chips');
  const models = getChannelModels(ch);
  const activeTurns = ch?.activeTurns || [];

  renderQueueTray(ch);

  if (ch?.running) {
    modeSteer?.classList.remove('hidden');
    modeCodex.textContent = '📥 대기열 추가';
    const isSteer = state.composerMode === 'steer';
    const isQueue = state.composerMode === 'codex';
    box.classList.toggle('steer-mode', isSteer);
    box.classList.toggle('queue-mode', isQueue);

    if (isSteer && activeTurns.length > 1) {
      steerSel.classList.remove('hidden');
      const opts = [
        `<option value="">전체 실행 중 (${activeTurns.length})</option>`,
        ...activeTurns.map((t) => {
          const val = `${t.nodeId}::${t.model}`;
          const info = nodeIdentityInfo(t.nodeId);
          return `<option value="${esc(val)}" ${state.steerTargetModel === val ? 'selected' : ''}>@${esc(info.hostname)} · ${esc(modelShortLabel(t.model))}</option>`;
        }),
      ];
      steerSel.innerHTML = opts.join('');
    } else {
      steerSel.classList.add('hidden');
      if (!isSteer) state.steerTargetModel = '';
    }

    if (isSteer) {
      input.placeholder = `#${ch.name} 실행 중인 모델에게 즉시 방향 수정 지시 보내기...`;
      sendBtn.textContent = '개입';
    } else if (isQueue) {
      input.placeholder = `#${ch.name} 현재 턴 완료 후 이어서 실행할 메시지 대기열에 추가...`;
      sendBtn.textContent = '대기열';
    } else {
      input.placeholder = `#${ch.name} 채널에 메모 남기기 (AI 미호출)...`;
      sendBtn.textContent = '메모';
    }
  } else {
    if (state.composerMode === 'steer') state.composerMode = 'codex';
    modeSteer?.classList.add('hidden');
    box.classList.remove('steer-mode', 'queue-mode');
    steerSel.classList.add('hidden');
    state.steerTargetModel = '';
    modeCodex.textContent = models.length > 1 ? `병렬 전송 (${models.length}모델)` : 'AI에게 전송';
    if (state.composerMode === 'codex') {
      if (state.me?.role === 'viewer') {
        input.placeholder = '보기 전용 권한 — 메시지를 보낼 수 없습니다.';
        sendBtn.textContent = '읽기 전용';
      } else if (ch?.triggerMode === 'mention') {
        const orchHint = ch?.orchestrator ? ` · @${getOrchestratorMentionHandle(ch)}` : '';
        input.placeholder = `#${ch.name} 단톡방 - 일반 대화는 AI 미호출 · @PC${orchHint} 멘션 시 AI 응답...`;
        sendBtn.textContent = '전송';
      } else if (ch?.autoGoal) {
        input.placeholder = `#${ch.name} 의 ${modelDisplayLabel(models[0], ch.nodeId)}에게 목표 지시 (🎯 오토 GOAL 켜짐 · 완료·독립 검증까지 자동 실행)...`;
        sendBtn.textContent = 'GOAL 전송';
      } else {
        input.placeholder =
          models.length > 1
            ? `#${ch?.name || 'general'} 의 ${models.length}개 모델(${models.map(modelShortLabel).join(', ')})에게 동시 질문...`
            : `#${ch?.name || 'general'} 의 ${modelDisplayLabel(models[0], ch?.nodeId)} (${(ch?.nodeId || 'mac').toUpperCase()})에게 메시지 보내기...`;
        sendBtn.textContent = '전송';
      }
    } else {
      input.placeholder = `#${ch?.name || 'general'} 채널에 메모 남기기 (Claude·Anti 참고용)...`;
      sendBtn.textContent = '메모';
    }
  }

  const autoGoalOn = Boolean(ch?.autoGoal);
  const autoGoalBtn = $('btn-auto-goal');
  if (autoGoalBtn) {
    autoGoalBtn.classList.toggle('active', autoGoalOn);
    autoGoalBtn.setAttribute('aria-pressed', String(autoGoalOn));
    const stEl = autoGoalBtn.querySelector('.auto-goal-state');
    if (stEl) stEl.textContent = autoGoalOn ? 'ON' : 'OFF';
    autoGoalBtn.title = autoGoalOn
      ? '🎯 오토 GOAL ON — /goal 없이 보낸 일반 메시지도 완료·독립 검증까지 끝까지 자동 실행됩니다 (클릭하여 끄기)'
      : '🎯 오토 GOAL OFF — 클릭하여 켜면 이 채널의 일반 메시지도 자율 완료·독립 검증 루프로 실행됩니다';
  }
  const groupSyncOn = ch?.groupSync !== false;
  const groupSyncBtn = $('btn-group-sync');
  if (groupSyncBtn) {
    const showGroupSync = models.length > 1;
    groupSyncBtn.classList.toggle('hidden', !showGroupSync);
    groupSyncBtn.classList.toggle('active', groupSyncOn);
    groupSyncBtn.setAttribute('aria-pressed', String(groupSyncOn));
    const gstEl = groupSyncBtn.querySelector('.group-sync-state');
    if (gstEl) gstEl.textContent = groupSyncOn ? 'ON' : 'OFF';
    groupSyncBtn.title = groupSyncOn
      ? '💬 단톡 맥락 공유 ON — 각 모델이 직전 타 모델 발언을 자동으로 읽고 반응합니다 (클릭하여 끄기)'
      : '💬 단톡 맥락 공유 OFF — 각 모델이 서로 답변을 보지 않고 독립 비교합니다 (클릭하여 켜기)';
  }

  const goalSendActive = autoGoalOn && !ch?.running && state.composerMode === 'codex';
  box.classList.toggle('auto-goal-mode', goalSendActive);
  sendBtn.classList.toggle('is-goal-send', goalSendActive);

  modeCodex.classList.toggle('active', state.composerMode === 'codex');
  modeSteer?.classList.toggle('active', state.composerMode === 'steer');
  modeNote.classList.toggle('active', state.composerMode === 'note');
  sendBtn.dataset.baseLabel = sendBtn.textContent;
  input.dataset.basePlaceholder = input.placeholder;
  syncComposerAttachmentCue();

  // Render quick model chips + Fast indicator/toggle in composer strip
  const fastOn = isChannelFast(ch);
  const fastChipHtml = `<button type="button" class="composer-fast-chip${fastOn ? '' : ' is-off'}" id="btn-composer-fast" title="${
    fastOn ? 'Codex Fast 모드 켜짐 — 클릭하여 표준 속도로 전환' : 'Codex Fast 모드 꺼짐 — 클릭하여 켜기'
  }">${FAST_ICON_SVG}<span>Fast</span></button>`;
  const chipsHtml =
    models
      .map(
        (m) => `
        <span class="model-chip">
          ${renderMiniBrandIconHtml(m)}
          ${esc(modelShortLabel(m))}
          ${models.length > 1 ? `<button type="button" class="model-chip-x" data-chip-remove="${esc(m)}" title="제거">&times;</button>` : ''}
        </span>
      `
      )
      .join('') +
    fastChipHtml +
    `<button type="button" class="model-chip-add" id="btn-composer-add-model">+ 모델</button>`;

  if (chipsEl.dataset.lastHtml !== chipsHtml) {
    chipsEl.dataset.lastHtml = chipsHtml;
    chipsEl.innerHTML = chipsHtml;
    chipsEl.querySelectorAll('[data-chip-remove]').forEach((b) => {
      b.addEventListener('click', () => {
        const activeCh = getActiveChannel();
        if (activeCh)
          setChannelModels(
            activeCh,
            getChannelModels(activeCh).filter((x) => x !== b.dataset.chipRemove)
          );
      });
    });
    $('btn-composer-fast')?.addEventListener('click', () => {
      const activeCh = getActiveChannel();
      if (activeCh) setChannelFastMode(activeCh, !isChannelFast(activeCh));
    });
    $('btn-composer-add-model')?.addEventListener('click', (e) => {
      e.stopPropagation();
      state.modelPopoverOpen = !state.modelPopoverOpen;
      renderModelPopover();
    });
  }
  renderMentionQuickBar();
}

function formatFileChangeKind(kind) {
  if (typeof kind === 'string') return kind.trim() || 'edit';
  if (kind && typeof kind === 'object') {
    const t = kind.type || kind.kind || kind.action;
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return 'edit';
}

function formatFileChangeEntry(c) {
  if (!c || typeof c !== 'object') return '';
  const kindStr = formatFileChangeKind(c.kind);
  const pathStr = typeof c.path === 'string' ? c.path : '';
  const movePath =
    c.movePath ||
    c.move_path ||
    (c.kind && typeof c.kind === 'object' ? c.kind.move_path || c.kind.movePath : null) ||
    '';
  if (movePath && pathStr) return `${kindStr} ${pathStr} → ${movePath}`;
  return `${kindStr} ${pathStr}`.trim();
}

function renderActivityItemsHtml(activities, isStreaming) {
  if (!activities || activities.length === 0) return '';
  return `<div class="activities-wrap">${activities
    .map((act) => {
      const running = act.status === 'inProgress' || (isStreaming && !act.status);
      const statusCls = running ? 'running' : act.exitCode && act.exitCode !== 0 ? 'err' : 'ok';
      let kindLabel = 'TOOL';
      let title = '';
      let body = '';
      let bodyCls = 'act-body';

      // Never auto-open/auto-close on step start/end (causes massive scroll bounce);
      // only expand when the user explicitly clicked this activity card.
      const isOpen = state.openActivityIds.has(act.id);

      if (act.kind === 'command') {
        kindLabel = 'CMD';
        title = act.command || '(command)';
        body = act.output || (act.compacted ? '상세 출력 불러오는 중...' : running ? '출력 대기 중...' : '(출력 없음)');
      } else if (act.kind === 'fileChange') {
        kindLabel = 'FILE';
        const paths = (act.changes || []).map((c) => formatFileChangeEntry(c)).filter(Boolean);
        const diffs = (act.changes || [])
          .map((c) => (typeof c?.diff === 'string' && c.diff.trim() ? `--- ${formatFileChangeEntry(c)}\n${c.diff.trim()}` : ''))
          .filter(Boolean)
          .join('\n\n');
        title = paths.length ? paths.join(', ') : '파일 변경';
        body = act.output || diffs || paths.join('\n') || '파일 패치 적용됨';
      } else if (act.kind === 'reasoning') {
        kindLabel = 'THINK';
        title = (act.summary || '추론 중...').split('\n')[0].slice(0, 90);
        body = act.summary || '';
        bodyCls = 'act-body reasoning-text';
      } else {
        kindLabel = 'TOOL';
        title = act.tool || 'tool call';
        body = act.status || '';
      }

      const statusText = running
        ? '실행 중'
        : act.exitCode != null
          ? `exit ${act.exitCode}${act.durationMs ? ` · ${fmtDuration(act.durationMs)}` : ''}`
          : act.durationMs
            ? fmtDuration(act.durationMs)
            : '완료';

      return `
        <details class="activity-embed act-${esc(act.kind || 'tool')}" data-act-id="${esc(act.id)}" ${isOpen ? 'open' : ''}>
          <summary>
            <span class="act-kind-label">${kindLabel}</span>
            <span class="act-title">${esc(title)}</span>
            <span class="act-status ${statusCls}">${esc(statusText)}</span>
          </summary>
          ${body ? `<div class="${bodyCls}">${esc(body)}</div>` : ''}
        </details>
      `;
    })
    .join('')}</div>`;
}

function renderActivitiesHtml(activities, isStreaming, msgId = '') {
  if (!activities || activities.length === 0) return '';
  const anyRunning = activities.some((act) => act.status === 'inProgress' || (isStreaming && !act.status));
  const activeStep = [...activities].reverse().find((act) => act.status === 'inProgress' || (isStreaming && !act.status));

  const groupEnabled = localStorage.readGroupActivities !== 'false';
  if (groupEnabled && msgId) {
    const live = Boolean(isStreaming || anyRunning);
    const cmdCnt = activities.filter((a) => a.kind === 'command').length;
    const fileCnt = activities.filter((a) => a.kind === 'fileChange').length;
    const thinkCnt = activities.filter((a) => a.kind === 'reasoning').length;
    const toolCnt = activities.length - cmdCnt - fileCnt - thinkCnt;
    const errCnt = activities.filter((a) => a.exitCode && a.exitCode !== 0).length;
    const breakdown = [];
    if (cmdCnt) breakdown.push(`명령 ${cmdCnt}회`);
    if (fileCnt) breakdown.push(`파일 ${fileCnt}건`);
    if (thinkCnt) breakdown.push(`추론 ${thinkCnt}회`);
    if (toolCnt > 0) breakdown.push(`도구 ${toolCnt}건`);
    if (errCnt) breakdown.push(`오류 ${errCnt}건`);

    let summaryDetail = breakdown.join(' · ') || '펼쳐서 보기';
    if (live && activeStep) {
      const firstFilePath = activeStep.kind === 'fileChange' ? activeStep.changes?.[0]?.path || '' : '';
      const firstFileName = firstFilePath ? firstFilePath.split(/[\\/]/).pop() : '';
      const liveHint =
        activeStep.kind === 'command'
          ? `CMD: ${activeStep.command || '실행 중'}`
          : activeStep.kind === 'fileChange'
            ? firstFileName
              ? `FILE: ${firstFileName}`
              : '파일 수정 중...'
            : activeStep.kind === 'reasoning'
              ? `THINK: ${(activeStep.summary || '추론 중...').split('\n')[0]}`
              : `${activeStep.tool || '도구 실행 중...'}`;
      summaryDetail = `${liveHint.slice(0, 80)}${breakdown.length ? ` · ${breakdown.join(' · ')}` : ''}`;
    }

    const groupOpen = state.openActivityGroups.has(msgId);
    const badgeText = live ? `⚡ 작업 중 ${activities.length}건` : `작업 과정 ${activities.length}건`;
    // Lazy-render inner activity cards ONLY when the summary group is actually expanded!
    const innerHtml = groupOpen
      ? renderActivityItemsHtml(activities, isStreaming)
      : `<div class="activities-lazy-host" data-lazy-act-group="${esc(msgId)}"></div>`;
    return `
      <details class="activity-summary-group${live ? ' is-live' : ''}" data-act-group="${esc(msgId)}" ${groupOpen ? 'open' : ''}>
        <summary>
          <span class="act-group-chevron" aria-hidden="true">▸</span>
          <span class="act-group-badge${live ? ' is-live' : ''}">${esc(badgeText)}</span>
          <span class="act-group-breakdown">${esc(summaryDetail)}</span>
        </summary>
        ${innerHtml}
      </details>
    `;
  }
  return renderActivityItemsHtml(activities, isStreaming);
}

function isLongReadableMessage(msg) {
  const content = String(msg?.content || '');
  return content.length >= 420 || content.split('\n').length >= 10;
}

function normalizeUiTokenBucket(raw, { isAgy = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rawTotal = Math.max(0, Number(raw.totalTokens ?? raw.total_tokens ?? 0) || 0);
  const rawInput = Math.max(0, Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0);
  const output = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
  const cached = Math.max(
    0,
    Number(raw.cachedTokens ?? raw.cachedInputTokens ?? raw.cacheReadTokens ?? raw.cache_read_tokens ?? 0) || 0
  );
  const reasoning = Math.max(
    0,
    Number(raw.reasoningTokens ?? raw.reasoningOutputTokens ?? raw.thinkingTokens ?? raw.thinking_tokens ?? 0) || 0
  );
  const isCacheExclusive =
    raw.cacheExclusive === true ||
    (isAgy && raw.cacheExclusive !== false && cached > 0 && rawTotal <= rawInput + output + 16);
  const input = isCacheExclusive ? rawInput + cached : Math.max(rawInput, cached);
  const uncachedInput = isCacheExclusive ? rawInput : Math.max(0, input - cached);
  const total = isCacheExclusive ? input + output : Math.max(rawTotal, input + output);
  return {
    totalTokens: total,
    inputTokens: input,
    uncachedInputTokens: uncachedInput,
    outputTokens: output,
    cachedTokens: cached,
    reasoningTokens: reasoning,
    effectiveTokens: uncachedInput + output,
    cacheExclusive: false,
  };
}

function diffUiTokenBuckets(cur, prev) {
  if (!cur) return null;
  if (
    prev &&
    cur.totalTokens >= prev.totalTokens &&
    cur.inputTokens >= prev.inputTokens &&
    cur.outputTokens >= prev.outputTokens
  ) {
    const input = Math.max(0, cur.inputTokens - prev.inputTokens);
    const cached = Math.min(input, Math.max(0, cur.cachedTokens - prev.cachedTokens));
    const uncachedInput = Math.max(0, input - cached);
    const output = Math.max(0, cur.outputTokens - prev.outputTokens);
    const total = Math.max(input + output, cur.totalTokens - prev.totalTokens);
    const reasoning = Math.max(0, cur.reasoningTokens - prev.reasoningTokens);
    return {
      totalTokens: total,
      inputTokens: input,
      uncachedInputTokens: uncachedInput,
      outputTokens: output,
      cachedTokens: cached,
      reasoningTokens: reasoning,
      effectiveTokens: uncachedInput + output,
      cacheExclusive: false,
    };
  }
  return { ...cur, cacheExclusive: false };
}

function resolveMessageTokenDisplay(msg) {
  const tu = msg?.tokenUsage;
  if (!tu || typeof tu !== 'object') return null;
  const isAgy = msg.authorKind === 'agy' || isAgyModel(msg.model);
  const cum = tu.total ? normalizeUiTokenBucket(tu.total, { isAgy }) : null;
  const last = tu.last ? normalizeUiTokenBucket(tu.last, { isAgy }) : null;

  let turn = tu.turn ? normalizeUiTokenBucket(tu.turn, { isAgy }) : null;
  let isFallbackCtx = false;

  if (!turn && cum) {
    // Reconstruct per-turn delta for legacy messages stored before `tokenUsage.turn` existed.
    const list = state.messagesByChannel.get(msg.channelId) || [];
    let prevCum = null;
    let prevThreadId = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const cand = list[i];
      if (cand.id === msg.id) continue;
      if (cand.seq != null && msg.seq != null && cand.seq >= msg.seq) continue;
      if (cand.authorKind !== msg.authorKind) continue;
      if ((cand.model || '') !== (msg.model || '')) continue;
      if (cand.tokenUsage?.total) {
        prevCum = normalizeUiTokenBucket(cand.tokenUsage.total, { isAgy });
        prevThreadId = cand.tokenUsage.threadId || null;
        break;
      }
    }
    const curThreadId = tu.threadId || null;
    const sameThread = !prevCum || !curThreadId || !prevThreadId || curThreadId === prevThreadId;
    if (prevCum && sameThread && cum.totalTokens >= prevCum.totalTokens) {
      turn = diffUiTokenBuckets(cum, prevCum);
    } else if (!prevCum && last && cum.totalTokens > Math.max(last.totalTokens * 12, 2_000_000)) {
      // Earliest visible message in a paginated long thread: avoid falsely showing cumulative 500M as 1 turn!
      isFallbackCtx = true;
      turn = last;
    } else {
      turn = cum;
    }
  } else if (!turn && last) {
    turn = last;
  }

  if (!turn || turn.totalTokens <= 0) return null;

  const cachePct = turn.inputTokens > 0 ? Math.min(100, Math.round((turn.cachedTokens / turn.inputTokens) * 100)) : 0;
  const label = isFallbackCtx
    ? `ctx ${fmtTokensCompact(turn.totalTokens)}`
    : `${fmtTokensCompact(turn.totalTokens)} tok`;

  const tipParts = [
    `${isFallbackCtx ? '최종 컨텍스트' : '이번 턴'}: ${turn.totalTokens.toLocaleString()} tok`,
  ];
  if (turn.effectiveTokens > 0 && turn.cachedTokens > 0) {
    tipParts.push(`실사용 ${fmtTokensCompact(turn.effectiveTokens)} · 캐시 ${cachePct}%`);
  }
  if (!isFallbackCtx && last?.totalTokens) {
    tipParts.push(`컨텍스트 ${fmtTokensCompact(last.totalTokens)}`);
  }
  if (cum?.totalTokens && cum.totalTokens > turn.totalTokens) {
    tipParts.push(`스레드 누적 ${fmtTokensCompact(cum.totalTokens)}`);
  }

  return { label, title: tipParts.join(' · '), turn, cum };
}

function renderFooterHtml(msg, { includeReadPill = true } = {}) {
  const beforeTok = [];
  if (msg.durationMs) beforeTok.push(`소요 ${fmtDuration(msg.durationMs)}`);
  if (msg.activities?.length) {
    const cmdCnt = msg.activities.filter((a) => a.kind === 'command').length;
    const fileCnt = msg.activities.filter((a) => a.kind === 'fileChange').length;
    if (cmdCnt) beforeTok.push(`명령 ${cmdCnt}회`);
    if (fileCnt) beforeTok.push(`파일 변경 ${fileCnt}건`);
  }
  const tokInfo = resolveMessageTokenDisplay(msg);
  const afterTok = [];
  const longReadable = isLongReadableMessage(msg);
  if (longReadable) {
    const { mins } = estimateReadingMeta(msg.content);
    afterTok.push(`약 ${mins}분 읽기`);
  }
  const fastPill =
    msg.serviceTier === 'fast'
      ? `<span class="fast-msg-pill" title="Codex Fast 모드(priority)로 생성됨">${FAST_ICON_SVG} Fast</span>`
      : '';
  const readBtn =
    includeReadPill && longReadable
      ? `<button type="button" class="msg-read-pill" data-msg-read="${esc(msg.id)}" title="집중 읽기 모달로 크게 보기">📖 집중 읽기</button>`
      : '';
  if (!beforeTok.length && !tokInfo && !afterTok.length && !readBtn && !fastPill) return '';
  const segments = [];
  if (beforeTok.length) segments.push(esc(beforeTok.join(' · ')));
  if (tokInfo) segments.push(`<span class="msg-tok-stat" title="${esc(tokInfo.title)}">${esc(tokInfo.label)}</span>`);
  if (afterTok.length) segments.push(esc(afterTok.join(' · ')));
  const metaHtml = segments.length ? `<span>${segments.join(' · ')}</span>` : '';
  return `<div class="msg-footer">${metaHtml}${fastPill}${readBtn}</div>`;
}

function getMessageMediaContext(msg) {
  const ch = state.channels.find((c) => c.id === msg?.channelId) || getActiveChannel();
  const nodeId = msg?.nodeId || ch?.nodeId || 'mac';
  const cwd = ch?.cwd || getNode(nodeId)?.defaultCwd || '';
  return { nodeId, cwd };
}

const MAX_RENDERED_MD_CACHE = 400;

function renderMessageMarkdownCached(msg) {
  const raw = msg?.content || '';
  if (!raw) return '';
  const mediaCtx = getMessageMediaContext(msg);
  if (msg.status === 'streaming') {
    return renderMarkdown(raw, mediaCtx);
  }
  const key = `${msg.id}|${mediaCtx.nodeId}|${mediaCtx.cwd}|${raw.length}|${raw.slice(0, 48)}|${raw.slice(-48)}`;
  const cached = state.renderedMdCache.get(key);
  if (cached !== undefined) {
    // Refresh LRU order
    state.renderedMdCache.delete(key);
    state.renderedMdCache.set(key, cached);
    return cached;
  }
  const html = renderMarkdown(raw, mediaCtx);
  if (state.renderedMdCache.size >= MAX_RENDERED_MD_CACHE) {
    const oldest = state.renderedMdCache.keys().next().value;
    if (oldest !== undefined) state.renderedMdCache.delete(oldest);
  }
  state.renderedMdCache.set(key, html);
  return html;
}

function renderMessageInnerHtml(msg) {
  const isStreaming = msg.status === 'streaming';
  const activitiesHtml = renderActivitiesHtml(msg.activities, isStreaming, msg.id);
  const contentHtml = msg.content
    ? renderMessageMarkdownCached(msg)
    : isStreaming
      ? '<p style="color:#9fa6b0;font-style:italic">응답 스트리밍 준비 중...</p>'
      : '';
  return { activitiesHtml, contentHtml, footerHtml: renderFooterHtml(msg) + social(msg) };
}

function renderHoverBarHtml(msg) {
  const hasReadableText = Boolean(String(msg.content || '').trim());
  return `
    <div class="msg-hover-bar">
    ${['👍', '⭐', '✅', '🔥', '답장', '📌', '삭제'].map((a) => `<button type="button" class="hover-action-btn" data-action="${a}" title="${a === '📌' ? '고정 토글' : a}">${a}</button>`).join('')}
      ${hasReadableText ? `<button type="button" class="hover-action-btn" data-msg-read="${esc(msg.id)}" title="집중 읽기 모달로 보기">📖 읽기</button>` : ''}
      <button type="button" class="hover-action-btn" data-msg-copy="${esc(msg.id)}" title="메시지 복사">복사</button>
      <button type="button" class="hover-action-btn" data-msg-quote="${esc(msg.id)}" title="인용하여 질문">인용</button>
      ${
        msg.status === 'streaming' && isResponderKind(msg.authorKind)
          ? `<button type="button" class="hover-action-btn danger" data-msg-stop="${esc(msg.model || '')}" title="이 모델 턴만 중단">중단</button>`
          : ''
      }
    </div>
  `;
}

function renderStatusTagHtml(msg) {
  if (msg.status === 'streaming') return '<span class="role-tag tag-streaming">LIVE</span>';
  if (msg.status === 'policy_blocked') return '<span class="role-tag tag-blocked">POLICY BLOCKED</span>';
  if (msg.status === 'failed') return '<span class="role-tag tag-failed">FAILED</span>';
  if (msg.status === 'interrupted') return '<span class="role-tag tag-interrupted">STOPPED</span>';
  return '';
}

function renderSingleMessageHtml(msg, isGroupStart) {
  if (msg.authorKind === 'system') {
    if (String(msg.content || '').startsWith('[HANDOFF ')) {
      return `
        <div class="msg-row ${msg.pinned ? 'pinned' : ''} msg-system msg-handoff-row" data-msg-id="${esc(msg.id)}">
          ${renderHoverBarHtml(msg)}<div class="sys-icon">📦</div>
          <div class="msg-body-col">${reference(msg)}
            <div class="msg-content">${renderMarkdown(msg.content, getMessageMediaContext(msg))}</div>
            <div class="msg-footer-slot">${social(msg)}<span class="msg-time">${fmtTime(msg.createdAt)}</span></div>
          </div>
        </div>
      `;
    }
    return `
      <div class="msg-row ${msg.pinned ? 'pinned' : ''} msg-system" data-msg-id="${esc(msg.id)}">
        ${renderHoverBarHtml(msg)}<div class="sys-icon">•</div>
        <div class="msg-body-col">${reference(msg)}
          <span>${renderMarkdown(msg.content, getMessageMediaContext(msg))}</span><div class="msg-footer-slot">${social(msg)}</div>
          <span class="msg-time" style="margin-left:8px">${fmtTime(msg.createdAt)}</span>
        </div>
      </div>
    `;
  }

  const meta = avatarMeta(msg);
  const { activitiesHtml, contentHtml, footerHtml } = renderMessageInnerHtml(msg);
  const nameStyle = meta.accentColor ? `style="color:${meta.accentColor}"` : '';
  const isAi = isResponderKind(msg.authorKind);
  const roleCls = msg.authorKind === 'owner' || msg.authorKind === 'member' ? 'msg-owner' : isAi ? 'msg-ai' : 'msg-mcp';
  const streamCls = msg.status === 'streaming' ? 'is-streaming' : '';
  const enterCls = state.recentNewMsgIds.has(msg.id) ? 'msg-enter' : '';
  const ch = getActiveChannel();
  const isOrchReply =
    isAi &&
    ch?.orchestrator &&
    ((ch.orchestrator.label && String(msg.authorName || '').includes(ch.orchestrator.label)) ||
      (msg.nodeId === ch.orchestrator.nodeId && msg.model === ch.orchestrator.model && ch.triggerMode === 'mention'));
  const nodePillHtml = isAi && msg.nodeId ? renderNodeIdentityPill(msg.nodeId, { showDetail: true }) : '';
  const orchTagHtml = isOrchReply ? '<span class="role-tag tag-orch">🧭 설계자</span>' : '';
  const nodeAccent = isAi && msg.nodeId ? nodeAccentColor(msg.nodeId) : '';
  const rowStyleParts = [];
  if (msg.status === 'streaming' && meta.accentColor) rowStyleParts.push(`--stream-accent:${meta.accentColor}`);
  if (nodeAccent) rowStyleParts.push(`--msg-node-accent:${nodeAccent}`);
  const rowStyle = rowStyleParts.length ? `style="${rowStyleParts.join(';')}"` : '';

  return `
    <article class="msg-row ${roleCls} ${isAi && msg.nodeId ? 'has-node-accent' : ''} ${streamCls} ${enterCls} ${msg.pinned ? 'pinned' : ''} ${isGroupStart ? 'msg-group-start' : ''}" data-msg-id="${esc(msg.id)}" ${rowStyle}>
      ${renderHoverBarHtml(msg)}
      <div class="msg-avatar-col">
        ${isGroupStart ? meta.avatarHtml : `<span class="msg-compact-time">${fmtTime(msg.createdAt)}</span>`}
      </div>
      <div class="msg-body-col">${reference(msg)}
        ${
          isGroupStart
            ? `<div class="msg-head">
                ${nodePillHtml}
                <span class="msg-author ${meta.nameCls}" ${nameStyle}>${esc(msg.authorName)}</span>
                ${orchTagHtml}
                <span class="role-tag ${meta.tagCls}">${esc(meta.tag)}</span>
                ${msg.model ? badge(msg.model) : ''}
                <span class="msg-status-slot">${renderStatusTagHtml(msg)}</span>
                <span class="msg-time">${fmtTime(msg.createdAt)}</span>
              </div>`
            : ''
        }
        <div class="msg-activities-slot">${activitiesHtml}</div>
        <div class="msg-content">${contentHtml}</div>
        <div class="msg-footer-slot">${footerHtml}</div>
      </div>
    </article>
  `;
}

function renderCompareBatchHtml(batchId, msgs) {
  const layout = state.compareLayoutByBatch.get(batchId) || 'grid';
  const uniqueNodes = [...new Set(msgs.map((m) => m.nodeId).filter(Boolean))];
  const isMultiNode = uniqueNodes.length > 1;
  const nodeShorts = uniqueNodes.map((id) => nodeIdentityInfo(id).short);

  const cards = msgs
    .map((msg) => {
      const modelAccent = modelColor(msg.model);
      const nInfo = msg.nodeId ? nodeIdentityInfo(msg.nodeId) : null;
      const accent = isMultiNode && nInfo ? nInfo.color : modelAccent;
      const displayTitle = modelDisplayLabel(msg.model, msg.nodeId) || msg.model || msg.authorName;
      const { activitiesHtml, contentHtml, footerHtml } = renderMessageInnerHtml(msg);
      const nodeBannerHtml =
        nInfo
          ? `<div class="compare-node-banner" style="--node-accent:${nInfo.color}">
              ${osIcon(nInfo.node || nInfo.id)}
              <strong class="compare-node-short">${esc(nInfo.hostname)}</strong>
              <code class="compare-node-id">@${esc(nInfo.id)}</code>
            </div>`
          : '';
      return `
        <article class="compare-card ${isMultiNode ? 'compare-card-multinode' : ''} ${msg.status === 'streaming' ? 'is-streaming' : ''} ${msg.pinned ? 'pinned' : ''}" data-msg-id="${esc(msg.id)}" style="border-top-color:${accent};--stream-accent:${accent}">
          ${renderHoverBarHtml(msg)}
          ${nodeBannerHtml}
          <div class="msg-head">
            ${modelAvatar(msg.model, 'avatar-xs')}
            <span class="msg-author" style="color:${modelAccent};font-size:13px">${esc(displayTitle)}</span>
            ${badge(msg.model)}<span class="msg-status-slot">${renderStatusTagHtml(msg)}</span>
            <span class="msg-time">${fmtTime(msg.createdAt)}</span>
          </div>
          <div class="msg-activities-slot">${activitiesHtml}</div>
          <div class="msg-content">${contentHtml}</div>
          <div class="msg-footer-slot">${footerHtml}</div>
        </article>
      `;
    })
    .join('');

  const batchTitle = isMultiNode ? '🖥️ 멀티 PC 병렬 응답' : '⚡ 병렬 비교';
  const batchPill = isMultiNode ? `${uniqueNodes.length}개 노드 · ${nodeShorts.join(' · ')}` : `${msgs.length}개 모델`;

  return `
    <section class="compare-batch" data-batch-id="${esc(batchId)}">
      <div class="compare-batch-bar">
        <div class="compare-batch-title">
          <span>${batchTitle}</span>
          <span class="count-pill">${esc(batchPill)}</span>
        </div>
        <div class="compare-toggle-group">
          <button type="button" class="compare-toggle-btn ${layout === 'grid' ? 'active' : ''}" data-batch-layout="grid">나란히</button>
          <button type="button" class="compare-toggle-btn ${layout === 'stacked' ? 'active' : ''}" data-batch-layout="stacked">세로</button>
        </div>
      </div>
      <div class="compare-grid ${layout === 'stacked' ? 'stacked' : ''}">
        ${cards}
      </div>
    </section>
  `;
}

function isNearBottom(el, threshold = 100) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

function updateJumpBottomButton() {
  const btn = $('btn-jump-bottom');
  const scrollEl = $('message-scroll');
  if (!btn || !scrollEl) return;
  const distFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  if (state.stickToBottom || distFromBottom <= 16) {
    btn.classList.add('hidden');
    return;
  }
  const ch = getActiveChannel();
  const isStreaming = Boolean(ch?.running);
  btn.textContent = isStreaming ? '📌 화면 고정됨 · 새 출력 보기 ↓' : '맨 아래로 ↓';
  btn.classList.remove('hidden');
}

function unlockBottomFollow({ graceMs = 450 } = {}) {
  state.stickToBottom = false;
  state.userScrollUnlockUntil = Math.max(state.userScrollUnlockUntil, performance.now() + graceMs);
  updateJumpBottomButton();
}

function setProgrammaticScrollTop(el, nextTop) {
  if (!el) return;
  state.programmaticScrollUntil = performance.now() + 90;
  el.scrollTop = Math.max(0, nextTop);
  state.lastScrollTop = el.scrollTop;
  state.lastScrollHeight = el.scrollHeight;
}

function scrollChatToBottom(el = $('message-scroll'), { force = false } = {}) {
  if (!el) return;
  if (
    !force &&
    (!state.stickToBottom ||
      state.userTouchScrolling ||
      state.userScrollbarDragging ||
      performance.now() < state.userScrollUnlockUntil)
  ) {
    updateJumpBottomButton();
    return;
  }
  if (force) {
    state.userScrollUnlockUntil = 0;
  }
  state.stickToBottom = true;
  setProgrammaticScrollTop(el, el.scrollHeight);
  $('btn-jump-bottom')?.classList.add('hidden');
}

function computeMessagesFingerprint(ch, msgs) {
  if (!ch || !Array.isArray(msgs)) return '';
  return `${ch.id}:${msgs.length}:${msgs
    .map(
      (m) =>
        `${m.id}:${m.status}:${(m.content || '').length}:${(m.activities || []).length}:${m.pinned ? 1 : 0}:${Object.keys(m.reactions || {}).length}`
    )
    .join('|')}`;
}

function bindCodeBlocksInContainer(container, scopePrefix) {
  const globalLines = document.body.classList.contains('code-line-numbers');
  container.querySelectorAll('.code-block-wrap').forEach((wrap, idx) => {
    const key = `${scopePrefix}:${idx}`;
    wrap.dataset.codeKey = key;

    const lineCount = Number(wrap.dataset.codeLines || 0);
    const expanded = state.expandedCodeBlocks.has(key);
    wrap.classList.toggle('is-expanded', expanded);
    const expBtn = wrap.querySelector('.code-expand-btn');
    if (expBtn) {
      expBtn.textContent = expanded ? '코드 접기' : `코드 전체 펼치기 (${lineCount}줄)`;
      expBtn.onclick = () => {
        const next = !wrap.classList.contains('is-expanded');
        wrap.classList.toggle('is-expanded', next);
        if (next) state.expandedCodeBlocks.add(key);
        else state.expandedCodeBlocks.delete(key);
        expBtn.textContent = next ? '코드 접기' : `코드 전체 펼치기 (${lineCount}줄)`;
      };
    }

    const linesBtn = wrap.querySelector('.code-lines-btn');
    const override = state.codeLineOverrides.has(key) ? state.codeLineOverrides.get(key) : null;
    const effectiveLines = override !== null ? override : globalLines;
    wrap.classList.toggle('show-lines', override === true);
    wrap.classList.toggle('hide-lines', override === false);
    if (linesBtn) {
      linesBtn.classList.toggle('active', effectiveLines);
      linesBtn.onclick = () => {
        const curGlobal = document.body.classList.contains('code-line-numbers');
        const curState = state.codeLineOverrides.has(key) ? state.codeLineOverrides.get(key) : curGlobal;
        const next = !curState;
        state.codeLineOverrides.set(key, next);
        wrap.classList.toggle('show-lines', next);
        wrap.classList.toggle('hide-lines', !next);
        linesBtn.classList.toggle('active', next);
      };
    }

    const copyBtn = wrap.querySelector('.code-copy-btn');
    if (copyBtn) {
      copyBtn.onclick = () => {
        const code = wrap.querySelector('pre code')?.textContent || '';
        copyText(code).then((ok) => {
          if (!ok) return;
          flashCopiedButton(copyBtn, '복사');
          toast('코드를 복사했습니다.');
        });
      };
    }

    const saveBtn = wrap.querySelector('.code-save-btn');
    if (saveBtn) {
      saveBtn.onclick = () => {
        const code = wrap.querySelector('pre code')?.textContent || '';
        const lang = (wrap.dataset.codeLang || 'txt').toLowerCase();
        const extMap = {
          javascript: 'js',
          typescript: 'ts',
          python: 'py',
          bash: 'sh',
          shell: 'sh',
          markdown: 'md',
          text: 'txt',
        };
        const ext = extMap[lang] || (lang.replace(/[^a-z0-9]/g, '') || 'txt');
        let filename = `snippet.${ext}`;
        const prev = wrap.previousElementSibling;
        if (prev?.tagName === 'BLOCKQUOTE') {
          const codeName = prev.querySelector('code')?.textContent?.trim();
          if (codeName && !/[\\/]/.test(codeName)) filename = codeName;
        }
        const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast(`💾 ${filename} 파일로 저장했습니다.`);
      };
    }
  });
}

function bindActivityItemToggles(container) {
  container.querySelectorAll('details[data-act-id]').forEach((det) => {
    det.ontoggle = () => {
      const id = det.dataset.actId;
      if (det.open) {
        state.openActivityIds.add(id);
        state.closedActivityIds.delete(id);
      } else {
        state.openActivityIds.delete(id);
        state.closedActivityIds.add(id);
      }
    };
  });
}

async function hydrateActivityGroupDetails(det, msgId) {
  const ch = getActiveChannel();
  const msg = (state.messagesByChannel.get(ch?.id) || []).find((m) => m.id === msgId);
  if (!msg) return;

  const renderIntoGroup = (activities, isStreaming) => {
    if (!det.isConnected) return;
    const oldWrap = det.querySelector(':scope > .activities-wrap');
    const host = det.querySelector(':scope > .activities-lazy-host');
    const html = renderActivityItemsHtml(activities, isStreaming);
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const nextEl = tpl.content.firstElementChild;
    if (!nextEl) return;
    if (oldWrap) oldWrap.replaceWith(nextEl);
    else if (host) host.replaceWith(nextEl);
    else det.appendChild(nextEl);
    bindActivityItemToggles(nextEl);
  };

  // Immediately render whatever metadata we already have
  const needsRemoteDetails =
    Boolean(msg.activitiesCompacted) || (msg.activities || []).some((a) => Boolean(a?.compacted));
  if (!det.querySelector(':scope > .activities-wrap')) {
    renderIntoGroup(msg.activities || [], msg.status === 'streaming');
  }
  if (!needsRemoteDetails || det.dataset.actHydrating === '1') return;
  det.dataset.actHydrating = '1';
  try {
    const res = await api(`/api/messages/${encodeURIComponent(msgId)}/activities`);
    if (Array.isArray(res?.activities)) {
      msg.activities = res.activities;
      msg.activitiesCompacted = false;
      if (det.open && det.isConnected) {
        renderIntoGroup(msg.activities, msg.status === 'streaming');
      }
    }
  } catch {
    // Keep compact preview if detail fetch fails
  } finally {
    delete det.dataset.actHydrating;
  }
}

function bindMessageDomInteractions(root) {
  bindActivityItemToggles(root);

  root.querySelectorAll('details[data-act-group]').forEach((det) => {
    det.ontoggle = () => {
      const id = det.dataset.actGroup;
      if (det.open) {
        state.openActivityGroups.add(id);
        hydrateActivityGroupDetails(det, id);
      } else {
        state.openActivityGroups.delete(id);
      }
    };
  });

  root.querySelectorAll('[data-msg-read]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      openReader(btn.dataset.msgRead);
    };
  });

  root.querySelectorAll('[data-msg-copy]').forEach((btn) => {
    btn.onclick = () => {
      const ch = getActiveChannel();
      const msg = (state.messagesByChannel.get(ch?.id) || []).find((m) => m.id === btn.dataset.msgCopy);
      if (msg) {
        copyText(msg.content || '').then((ok) => {
          if (!ok) return;
          flashCopiedButton(btn, '복사');
          toast('메시지를 복사했습니다.');
        });
      }
    };
  });

  root.querySelectorAll('[data-msg-quote]').forEach((btn) => {
    btn.onclick = () => {
      const ch = getActiveChannel();
      const msg = (state.messagesByChannel.get(ch?.id) || []).find((m) => m.id === btn.dataset.msgQuote);
      if (!msg) return;
      const snippet = (msg.content || '')
        .split('\n')
        .slice(0, 3)
        .map((l) => `> ${l}`)
        .join('\n');
      const input = $('composer-input');
      input.value = `${snippet}\n\n${input.value}`;
      input.dispatchEvent(new Event('input'));
      input.focus();
    };
  });

  root.querySelectorAll('[data-msg-stop]').forEach((btn) => {
    btn.onclick = async () => {
      const ch = getActiveChannel();
      if (!ch) return;
      try {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/interrupt`, {
          method: 'POST',
          body: { authorKind: 'owner', authorName: 'Owner', model: btn.dataset.msgStop || null },
        });
        toast(`${btn.dataset.msgStop || 'Codex'} 턴 중단을 요청했습니다.`);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  root.querySelectorAll('[data-batch-layout]').forEach((btn) => {
    btn.onclick = () => {
      const batchId = btn.closest('.compare-batch')?.dataset.batchId;
      if (!batchId) return;
      state.compareLayoutByBatch.set(batchId, btn.dataset.batchLayout);
      renderMessages();
    };
  });

  // Assign deterministic spoiler & code-block keys and restore local state across re-renders
  const msgRoots = root.matches?.('[data-msg-id]') ? [root] : [...root.querySelectorAll('[data-msg-id]')];
  for (const msgEl of msgRoots) {
    const mid = msgEl.dataset.msgId;
    bindCodeBlocksInContainer(msgEl, mid);
    msgEl.querySelectorAll('.spoiler').forEach((sp, idx) => {
      const key = `${mid}:${idx}`;
      sp.dataset.spoilerKey = key;
      if (state.revealedSpoilers.has(key)) sp.classList.add('revealed');
    });
  }
  bindMediaDomInteractions(root);
}

function bindMediaDomInteractions(root) {
  if (!root) return;

  const handleImgError = (img) => {
    if (img.dataset.autoDetect === '1') {
      const item = img.closest('[data-media-gallery-item]');
      const gallery = img.closest('[data-media-gallery]');
      item?.remove();
      if (gallery && !gallery.querySelector('[data-media-gallery-item]')) {
        gallery.remove();
      }
      return;
    }
    const card = img.closest('[data-media-card]');
    if (card) card.classList.add('is-error');
  };

  root.querySelectorAll('img[data-media-img]').forEach((img) => {
    if (img.dataset.mediaBound === '1') return;
    img.dataset.mediaBound = '1';
    img.onerror = () => handleImgError(img);
    img.onload = () => {
      const card = img.closest('[data-media-card]');
      if (card) card.classList.remove('is-error');
      const scrollEl = $('message-scroll');
      if (scrollEl && state.stickToBottom && !state.userTouchScrolling && scrollEl.contains(img)) {
        scrollChatToBottom(scrollEl);
      }
    };
    if (img.complete && img.naturalWidth === 0) {
      handleImgError(img);
    }
  });

  root.querySelectorAll('[data-lightbox-src]').forEach((btn) => {
    if (btn.dataset.mediaBound === '1') return;
    btn.dataset.mediaBound = '1';
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLightbox({
        src: btn.dataset.lightboxSrc,
        downloadUrl: btn.dataset.lightboxDownload || btn.dataset.lightboxSrc,
        caption: btn.dataset.lightboxCaption || '이미지 미리보기',
        rawTarget: btn.dataset.lightboxRaw || btn.dataset.lightboxSrc,
        nodeLabel: btn.dataset.lightboxNode || 'MAC',
        nodePillClass: btn.dataset.lightboxNodeCls || 'node-mac',
        kind: btn.dataset.lightboxKind || 'node',
      });
    };
  });

  root.querySelectorAll('[data-copy-path]').forEach((btn) => {
    if (btn.dataset.mediaBound === '1') return;
    btn.dataset.mediaBound = '1';
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = btn.dataset.copyPath || '';
      if (!text) return;
      copyText(text).then((ok) => {
        if (!ok) return;
        if (btn.classList.contains('md-img-copy-btn')) {
          flashCopiedButton(btn, '복사');
        } else {
          btn.classList.add('copied');
          clearTimeout(btn._chipTimer);
          btn._chipTimer = setTimeout(() => btn.classList.remove('copied'), 1400);
        }
        toast(`경로를 복사했습니다: ${text.length > 64 ? '…' + text.slice(-60) : text}`);
      });
    };
  });

  probeFileCardsInRoot(root);
}

const FILE_STAT_TTL_MS = 5 * 60_000;
const FILE_PROBE_CONCURRENCY = 4;

function applyFileProbeResultToCard(card, res) {
  if (!card?.isConnected) return;
  const gallery = card.closest('[data-file-gallery]');
  if (!res?.ok) {
    card.remove();
    if (gallery && !gallery.querySelector('[data-file-card]')) {
      gallery.remove();
    }
    return;
  }
  const scrollEl = $('message-scroll');
  const inChat = Boolean(scrollEl && scrollEl.contains(card));
  const prevH = inChat ? scrollEl.scrollHeight : 0;
  const wasAbove =
    inChat &&
    !state.stickToBottom &&
    gallery &&
    gallery.getBoundingClientRect().top < scrollEl.getBoundingClientRect().top;

  const sizeEl = card.querySelector('.md-file-size');
  if (sizeEl && res.size >= 0) sizeEl.textContent = fmtFileSize(res.size);
  card.classList.remove('hidden');
  gallery?.classList.remove('hidden');

  if (inChat) {
    if (state.stickToBottom && !state.userTouchScrolling) {
      scrollChatToBottom(scrollEl);
    } else if (wasAbove && !state.userTouchScrolling) {
      const delta = scrollEl.scrollHeight - prevH;
      if (delta > 0) setProgrammaticScrollTop(scrollEl, scrollEl.scrollTop + delta);
    }
  }
}

function drainFileProbeQueue() {
  while (state.fileProbeActive < FILE_PROBE_CONCURRENCY && state.fileProbeQueue.length > 0) {
    const job = state.fileProbeQueue.shift();
    if (!job?.card?.isConnected) continue;
    const { card, url } = job;
    const cached = state.fileStatCache.get(url);
    if (cached && Date.now() - cached.ts < FILE_STAT_TTL_MS) {
      applyFileProbeResultToCard(card, cached);
      continue;
    }
    let promise = state.fileProbeInFlight.get(url);
    if (!promise) {
      state.fileProbeActive++;
      promise = fetch(url, { method: 'HEAD' })
        .then((resp) => {
          const entry = resp.ok
            ? { ok: true, size: Number(resp.headers.get('content-length') || 0), ts: Date.now() }
            : { ok: false, size: 0, ts: Date.now() };
          state.fileStatCache.set(url, entry);
          return entry;
        })
        .catch(() => {
          const entry = { ok: false, size: 0, ts: Date.now() };
          state.fileStatCache.set(url, entry);
          return entry;
        })
        .finally(() => {
          state.fileProbeInFlight.delete(url);
          state.fileProbeActive = Math.max(0, state.fileProbeActive - 1);
          drainFileProbeQueue();
        });
      state.fileProbeInFlight.set(url, promise);
    }
    promise.then((entry) => applyFileProbeResultToCard(card, entry));
  }
}

function enqueueFileProbe(card) {
  const url = card?.dataset?.fileUrl;
  if (!url || !card.isConnected) return;
  const cached = state.fileStatCache.get(url);
  if (cached && Date.now() - cached.ts < FILE_STAT_TTL_MS) {
    applyFileProbeResultToCard(card, cached);
    return;
  }
  state.fileProbeQueue.push({ card, url });
  drainFileProbeQueue();
}

function ensureFileProbeObserver() {
  if (state.fileProbeObserver || typeof IntersectionObserver !== 'function') return state.fileProbeObserver;
  const scrollEl = $('message-scroll');
  state.fileProbeObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const target = entry.target;
        state.fileProbeObserver?.unobserve(target);
        const pending = target._pendingFileCards;
        if (Array.isArray(pending) && pending.length > 0) {
          target._pendingFileCards = [];
          for (const c of pending) enqueueFileProbe(c);
        } else {
          enqueueFileProbe(target);
        }
      }
    },
    { root: scrollEl || null, rootMargin: '320px 0px' }
  );
  return state.fileProbeObserver;
}

function resetPendingFileProbes() {
  state.fileProbeQueue.length = 0;
  if (state.fileProbeObserver) {
    state.fileProbeObserver.disconnect();
    state.fileProbeObserver = null;
  }
}

function probeFileCardsInRoot(root) {
  const cards = root.querySelectorAll('[data-file-probe="1"]');
  if (!cards.length) return;
  const inChat = root === $('message-list') || Boolean($('message-list')?.contains(root));
  const obs = inChat ? ensureFileProbeObserver() : null;
  cards.forEach((card) => {
    if (card.dataset.fileProbed === '1') return;
    card.dataset.fileProbed = '1';
    const url = card.dataset.fileUrl;
    if (!url) return;
    const cached = state.fileStatCache.get(url);
    if (cached && Date.now() - cached.ts < FILE_STAT_TTL_MS) {
      applyFileProbeResultToCard(card, cached);
      return;
    }
    if (obs) {
      // Observe the enclosing visible message row since hidden file cards start display:none
      const watchTarget = card.closest('[data-msg-id]') || card;
      if (!watchTarget._pendingFileCards) watchTarget._pendingFileCards = [];
      watchTarget._pendingFileCards.push(card);
      if (!watchTarget.dataset.fileObsBound) {
        watchTarget.dataset.fileObsBound = '1';
        obs.observe(watchTarget);
      }
    } else {
      enqueueFileProbe(card);
    }
  });
}

// --- Zero-flicker Block-Level Reconcilers & Throttled Streaming Patch ---
const STREAM_PATCH_INTERVAL_MS = 75;

function stampBlockSignatures(container) {
  if (!container) return;
  for (const child of container.children) {
    if (!child.dataset.blockSig) {
      child.dataset.blockSig = child.outerHTML;
    }
  }
}

function initMessageSlotCaches(root, { onlyStreaming = false } = {}) {
  if (!root) return;
  const rows = root.matches?.('[data-msg-id]') ? [root] : [...root.querySelectorAll('[data-msg-id]')];
  for (const row of rows) {
    if (onlyStreaming && !row.classList.contains('is-streaming')) continue;
    const contentSlot = row.querySelector('.msg-content');
    if (contentSlot) {
      contentSlot.dataset.lastHtml = contentSlot.innerHTML;
      stampBlockSignatures(contentSlot);
    }
    const actSlot = row.querySelector('.msg-activities-slot');
    if (actSlot) actSlot.dataset.lastHtml = actSlot.innerHTML;
    const statusSlot = row.querySelector('.msg-status-slot');
    if (statusSlot) statusSlot.dataset.lastHtml = statusSlot.innerHTML;
    const footerSlot = row.querySelector('.msg-footer-slot');
    if (footerSlot) footerSlot.dataset.lastHtml = footerSlot.innerHTML;
  }
}

function reconcileContentDom(container, nextHtml) {
  if (!container) return false;
  if (container.dataset.lastHtml === nextHtml) return false;
  container.dataset.lastHtml = nextHtml;

  const tpl = document.createElement('template');
  tpl.innerHTML = nextHtml;
  const nextNodes = [...tpl.content.childNodes];
  const curNodes = [...container.childNodes];

  let i = 0;
  const minLen = Math.min(curNodes.length, nextNodes.length);
  while (i < minLen) {
    const cur = curNodes[i];
    const nxt = nextNodes[i];
    if (cur.nodeType === nxt.nodeType) {
      if (cur.nodeType === Node.TEXT_NODE && cur.nodeValue === nxt.nodeValue) {
        i++;
        continue;
      }
      if (cur.nodeType === Node.ELEMENT_NODE && cur.tagName === nxt.tagName) {
        const curSig = cur.dataset?.blockSig ?? cur.outerHTML;
        if (curSig === nxt.outerHTML) {
          i++;
          continue;
        }
      }
    }
    break;
  }

  // Fast in-place update when only the trailing plain paragraph grew during token streaming
  if (
    i === curNodes.length - 1 &&
    i === nextNodes.length - 1 &&
    curNodes[i].nodeType === Node.ELEMENT_NODE &&
    nextNodes[i].nodeType === Node.ELEMENT_NODE &&
    curNodes[i].tagName === 'P' &&
    nextNodes[i].tagName === 'P' &&
    !curNodes[i].querySelector('img, button') &&
    !nextNodes[i].querySelector('img, button')
  ) {
    curNodes[i].innerHTML = nextNodes[i].innerHTML;
    curNodes[i].dataset.blockSig = nextNodes[i].outerHTML;
    return true;
  }

  while (container.childNodes.length > i) {
    container.removeChild(container.lastChild);
  }
  for (let j = i; j < nextNodes.length; j++) {
    const node = nextNodes[j];
    if (node.nodeType === Node.ELEMENT_NODE) {
      node.dataset.blockSig = node.outerHTML;
    }
    container.appendChild(node);
  }
  return true;
}

function reconcileActivityListWrap(curWrap, nextWrap) {
  const curById = new Map();
  for (const det of curWrap.querySelectorAll(':scope > details[data-act-id]')) {
    curById.set(det.dataset.actId, det);
  }
  const nextDets = [...nextWrap.querySelectorAll(':scope > details[data-act-id]')];
  const nextIds = new Set(nextDets.map((d) => d.dataset.actId));

  for (const [id, det] of curById) {
    if (!nextIds.has(id)) det.remove();
  }

  for (const nextDet of nextDets) {
    const id = nextDet.dataset.actId;
    const curDet = curById.get(id);
    if (!curDet) {
      curWrap.appendChild(nextDet);
      continue;
    }

    if (curDet.className !== nextDet.className) curDet.className = nextDet.className;

    const curKind = curDet.querySelector('.act-kind-label');
    const nextKind = nextDet.querySelector('.act-kind-label');
    if (curKind && nextKind && curKind.textContent !== nextKind.textContent) {
      curKind.textContent = nextKind.textContent;
    }

    const curTitle = curDet.querySelector('.act-title');
    const nextTitle = nextDet.querySelector('.act-title');
    if (curTitle && nextTitle && curTitle.textContent !== nextTitle.textContent) {
      curTitle.textContent = nextTitle.textContent;
    }

    const curStatus = curDet.querySelector('.act-status');
    const nextStatus = nextDet.querySelector('.act-status');
    if (curStatus && nextStatus) {
      if (curStatus.className !== nextStatus.className) curStatus.className = nextStatus.className;
      if (curStatus.textContent !== nextStatus.textContent) curStatus.textContent = nextStatus.textContent;
    }

    const curBody = curDet.querySelector('.act-body');
    const nextBody = nextDet.querySelector('.act-body');
    if (nextBody && curBody) {
      const bodyStick = curBody.scrollHeight - curBody.scrollTop - curBody.clientHeight < 36;
      if (curBody.className !== nextBody.className) curBody.className = nextBody.className;
      if (curBody.textContent !== nextBody.textContent) {
        curBody.textContent = nextBody.textContent;
        if (bodyStick) curBody.scrollTop = curBody.scrollHeight;
      }
    } else if (nextBody && !curBody) {
      curDet.appendChild(nextBody);
    } else if (!nextBody && curBody) {
      curBody.remove();
    }
  }
}

function reconcileActivitiesDom(actSlot, nextHtml) {
  if (!actSlot) return false;
  if (actSlot.dataset.lastHtml === nextHtml) return false;
  actSlot.dataset.lastHtml = nextHtml;

  if (!nextHtml) {
    actSlot.innerHTML = '';
    return true;
  }

  const tpl = document.createElement('template');
  tpl.innerHTML = nextHtml;
  const curRoot = actSlot.firstElementChild;
  const nextRoot = tpl.content.firstElementChild;

  // In-place update when both are fixed-height activity-summary-group (zero open/close flicker!)
  if (
    curRoot &&
    nextRoot &&
    curRoot.classList.contains('activity-summary-group') &&
    nextRoot.classList.contains('activity-summary-group')
  ) {
    if (curRoot.className !== nextRoot.className) curRoot.className = nextRoot.className;
    const curBadge = curRoot.querySelector(':scope > summary .act-group-badge');
    const nextBadge = nextRoot.querySelector(':scope > summary .act-group-badge');
    if (curBadge && nextBadge) {
      if (curBadge.className !== nextBadge.className) curBadge.className = nextBadge.className;
      if (curBadge.textContent !== nextBadge.textContent) curBadge.textContent = nextBadge.textContent;
    }
    const curBreak = curRoot.querySelector(':scope > summary .act-group-breakdown');
    const nextBreak = nextRoot.querySelector(':scope > summary .act-group-breakdown');
    if (curBreak && nextBreak && curBreak.textContent !== nextBreak.textContent) {
      curBreak.textContent = nextBreak.textContent;
    }
    // If the summary group is collapsed, never allocate/reconcile hidden inner activity cards
    if (!curRoot.open) {
      return true;
    }
    const curWrap = curRoot.querySelector(':scope > .activities-wrap');
    const nextWrap = nextRoot.querySelector(':scope > .activities-wrap');
    if (curWrap && nextWrap) {
      reconcileActivityListWrap(curWrap, nextWrap);
      return true;
    }
    if (!curWrap && nextWrap) {
      const host = curRoot.querySelector(':scope > .activities-lazy-host');
      if (host) host.replaceWith(nextWrap);
      else curRoot.appendChild(nextWrap);
      bindActivityItemToggles(nextWrap);
      return true;
    }
  }

  if (
    curRoot &&
    nextRoot &&
    curRoot.classList.contains('activities-wrap') &&
    nextRoot.classList.contains('activities-wrap')
  ) {
    reconcileActivityListWrap(curRoot, nextRoot);
    return true;
  }

  actSlot.innerHTML = nextHtml;
  return true;
}

function flushStreamPatches() {
  state.patchRaf = null;
  state.lastPatchAt = performance.now();
  const scrollEl = $('message-scroll');
  const stick = state.stickToBottom;
  let anyGeometryChanged = false;

  for (const m of state.pendingPatchMsgs.values()) {
    if (m.channelId !== state.activeChannelId) continue;
    const el = document.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`);
    if (!el) {
      renderMessages();
      anyGeometryChanged = false;
      break;
    }
    const { activitiesHtml, contentHtml, footerHtml } = renderMessageInnerHtml(m);
    const actSlot = el.querySelector('.msg-activities-slot');
    const contentSlot = el.querySelector('.msg-content');
    const footerSlot = el.querySelector('.msg-footer-slot');
    const statusSlot = el.querySelector('.msg-status-slot');

    const actChanged = reconcileActivitiesDom(actSlot, activitiesHtml);
    const contentChanged = reconcileContentDom(contentSlot, contentHtml);
    let footerChanged = false;
    if (footerSlot && footerSlot.dataset.lastHtml !== footerHtml) {
      footerSlot.dataset.lastHtml = footerHtml;
      footerSlot.innerHTML = footerHtml;
      footerChanged = true;
    }

    el.classList.toggle('pinned', !!m.pinned);
    el.classList.toggle('is-streaming', m.status === 'streaming');

    const nextStatusHtml = renderStatusTagHtml(m);
    if (statusSlot && statusSlot.dataset.lastHtml !== nextStatusHtml) {
      statusSlot.dataset.lastHtml = nextStatusHtml;
      statusSlot.innerHTML = nextStatusHtml;
    }

    if (m.status !== 'streaming') {
      el.querySelector('[data-msg-stop]')?.remove();
    }

    let hoverChanged = false;
    if (m.content && !el.querySelector('[data-msg-read]')) {
      const hoverBar = el.querySelector('.msg-hover-bar');
      if (hoverBar) {
        hoverBar.outerHTML = renderHoverBarHtml(m);
        hoverChanged = true;
      }
    }

    if (actChanged || contentChanged || footerChanged || hoverChanged) {
      bindMessageDomInteractions(el);
    }
    if (actChanged || contentChanged || footerChanged) {
      anyGeometryChanged = true;
    }
    if (state.readerMsgId === m.id && (actChanged || contentChanged || footerChanged || m.status !== 'streaming')) {
      syncReaderContent(m);
    }
  }

  state.pendingPatchMsgs.clear();

  if (anyGeometryChanged) {
    if (stick && state.stickToBottom && !state.userTouchScrolling && !state.userScrollbarDragging) {
      scrollChatToBottom(scrollEl);
    } else {
      updateJumpBottomButton();
    }
    scheduleProgressUpdate();
  }
}

function scheduleStreamPatch(msg, { immediate = false } = {}) {
  state.pendingPatchMsgs.set(msg.id, msg);
  if (immediate) {
    if (state.patchTimer) {
      clearTimeout(state.patchTimer);
      state.patchTimer = null;
    }
    if (!state.patchRaf) {
      state.patchRaf = requestAnimationFrame(flushStreamPatches);
    }
    return;
  }
  if (state.patchRaf || state.patchTimer) return;
  const elapsed = performance.now() - state.lastPatchAt;
  if (elapsed >= STREAM_PATCH_INTERVAL_MS) {
    state.patchRaf = requestAnimationFrame(flushStreamPatches);
  } else {
    state.patchTimer = setTimeout(() => {
      state.patchTimer = null;
      if (!state.patchRaf && state.pendingPatchMsgs.size > 0) {
        state.patchRaf = requestAnimationFrame(flushStreamPatches);
      }
    }, Math.max(16, Math.round(STREAM_PATCH_INTERVAL_MS - elapsed)));
  }
}

function tryAppendNewMessageToDom(msg, { forceScrollBottom = false } = {}) {
  const ch = getActiveChannel();
  const listEl = $('message-list');
  if (!ch || ch.id !== msg.channelId || !listEl) return false;
  if (state.messageSearch.trim()) return false;
  if (listEl.dataset.channelId !== ch.id) return false;

  const allMsgs = state.messagesByChannel.get(ch.id) || [];
  if (allMsgs.length === 0 || allMsgs[allMsgs.length - 1].id !== msg.id) return false;
  if (listEl.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)) return false;

  // If this message joins an existing responder message with the same batchId,
  // fall back to full render so they group into a side-by-side compare batch.
  if (msg.batchId && isResponderKind(msg.authorKind)) {
    const hasPeerInBatch = allMsgs.some(
      (x) => x.id !== msg.id && x.batchId === msg.batchId && isResponderKind(x.authorKind)
    );
    if (hasPeerInBatch) return false;
  }

  const scrollEl = $('message-scroll');
  const shouldStick = forceScrollBottom || state.stickToBottom;
  const prev = allMsgs.length >= 2 ? allMsgs[allMsgs.length - 2] : null;
  const prevDay = prev ? new Date(prev.createdAt).toLocaleDateString('ko-KR', { dateStyle: 'long' }) : '';
  const curDay = new Date(msg.createdAt).toLocaleDateString('ko-KR', { dateStyle: 'long' });

  let prefixHtml = '';
  let resetGroup = false;
  if (curDay !== prevDay) {
    prefixHtml += `<div class="divider">${curDay}</div>`;
    resetGroup = true;
  }
  if (firstNew.get(ch.id) === msg.id) {
    prefixHtml += '<div class="divider fresh">NEW</div>';
    resetGroup = true;
  }

  const groupStart =
    resetGroup ||
    !prev ||
    msg.replyToId ||
    prev.nodeId !== msg.nodeId ||
    prev.model !== msg.model ||
    prev.authorId !== msg.authorId ||
    prev.authorName !== msg.authorName ||
    prev.authorKind === 'system' ||
    msg.authorKind === 'system' ||
    msg.createdAt - prev.createdAt > 5 * 60 * 1000;

  const tpl = document.createElement('template');
  tpl.innerHTML = prefixHtml + renderSingleMessageHtml(msg, groupStart);
  const frag = tpl.content;
  const newRow = frag.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`);
  if (!newRow) return false;

  initMessageSlotCaches(newRow);
  listEl.appendChild(frag);
  listEl.dataset.msgSig = computeMessagesFingerprint(ch, allMsgs);
  bindMessageDomInteractions(newRow);

  if (shouldStick && !state.userTouchScrolling) {
    scrollChatToBottom(scrollEl, { force: forceScrollBottom });
  }
  scheduleProgressUpdate();
  return true;
}

function renderMessages({ forceScrollBottom = false, preserveAnchor = false } = {}) {
  const ch = getActiveChannel();
  const scrollEl = $('message-scroll');
  const prevScrollTop = scrollEl.scrollTop;
  const prevScrollHeight = scrollEl.scrollHeight;
  const shouldStick = !preserveAnchor && (forceScrollBottom || state.stickToBottom);
  const listEl = $('message-list');

  if (!ch) {
    listEl.innerHTML = '';
    $('load-older-wrap').classList.add('hidden');
    return;
  }

  $('load-older-wrap').classList.toggle('hidden', !state.hasMoreByChannel.get(ch.id) || Boolean(state.messageSearch));

  const allMsgs = state.messagesByChannel.get(ch.id) || [];
  const q = state.messageSearch.trim().toLowerCase();
  const nextSig = computeMessagesFingerprint(ch, allMsgs);

  // Instant DOM fragment restore when revisiting a cached channel with unchanged messages (<2ms!)
  if (!q && state.channelLoadingId !== ch.id && state.channelDomCache.has(ch.id)) {
    const cachedDom = state.channelDomCache.get(ch.id);
    state.channelDomCache.delete(ch.id);
    if (cachedDom && cachedDom.msgSig === nextSig && cachedDom.frag) {
      listEl.dataset.channelId = ch.id;
      listEl.dataset.msgSig = nextSig;
      listEl.replaceChildren(cachedDom.frag);
      if (shouldStick && !state.userTouchScrolling) {
        scrollChatToBottom(scrollEl, { force: forceScrollBottom });
      } else if (preserveAnchor) {
        setProgrammaticScrollTop(scrollEl, Math.max(0, prevScrollTop + (scrollEl.scrollHeight - prevScrollHeight)));
      } else {
        setProgrammaticScrollTop(scrollEl, prevScrollTop);
      }
      scheduleProgressUpdate();
      return;
    }
  }

  const msgs = q
    ? allMsgs.filter(
        (m) =>
          (m.content || '').toLowerCase().includes(q) ||
          (m.authorName || '').toLowerCase().includes(q) ||
          (m.model || '').toLowerCase().includes(q)
      )
    : allMsgs;

  const models = getChannelModels(ch);
  const isInitialLoading = state.channelLoadingId === ch.id && allMsgs.length === 0 && !q;
  const welcome = q
    ? `<div class="search-result-banner" style="padding:8px 20px;color:#9fa6b0;font-size:12px">검색 결과: "${esc(state.messageSearch)}" (${msgs.length}건)</div>`
    : isInitialLoading
      ? `<div class="channel-loading-state"><span class="channel-loading-dot"></span><span>#${esc(ch.name)} 대화 불러오는 중...</span></div>`
      : `
      <div class="empty-channel">
        <div class="empty-channel-badge">#</div>
        <h3>#${esc(ch.name)} 채널에 오신 것을 환영합니다</h3>
        <p>${esc(ch.topic || `대상 노드: ${ch.nodeId.toUpperCase()} · 모델: ${models.join(', ')} (${ch.effort}) · 경로: ${ch.cwd}`)}</p>
      </div>
    `;

  const chunks = [];
  let day = '';
  let prev = null;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const date = fmtDateLong(m.createdAt);
    if (date !== day) {
      day = date;
      chunks.push(`<div class="divider">${date}</div>`);
      prev = null;
    }
    if (firstNew.get(ch.id) === m.id) {
      chunks.push('<div class="divider fresh">NEW</div>');
      prev = null;
    }
    // Group parallel batch replies (2+ Codex/Antigravity messages sharing batchId)
    if (m.batchId && isResponderKind(m.authorKind)) {
      const batchMsgs = [m];
      while (i + 1 < msgs.length && msgs[i + 1].batchId === m.batchId && isResponderKind(msgs[i + 1].authorKind)) {
        batchMsgs.push(msgs[++i]);
      }
      if (batchMsgs.length > 1) {
        chunks.push(renderCompareBatchHtml(m.batchId, batchMsgs));
        prev = null;
        continue;
      }
    }
    const groupStart =
      !prev ||
      m.replyToId ||
      prev.nodeId !== m.nodeId ||
      prev.model !== m.model ||
      prev.authorId !== m.authorId ||
      prev.authorName !== m.authorName ||
      prev.authorKind === 'system' ||
      m.authorKind === 'system' ||
      m.createdAt - prev.createdAt > 5 * 60 * 1000;
    prev = m;
    chunks.push(renderSingleMessageHtml(m, groupStart));
  }

  listEl.dataset.channelId = ch.id;
  listEl.dataset.msgSig = computeMessagesFingerprint(ch, allMsgs);
  resetPendingFileProbes();
  listEl.innerHTML = welcome + chunks.join('');
  initMessageSlotCaches(listEl, { onlyStreaming: true });
  bindMessageDomInteractions(listEl);

  if (shouldStick && !state.userTouchScrolling) {
    scrollChatToBottom(scrollEl, { force: forceScrollBottom });
  } else if (preserveAnchor) {
    setProgrammaticScrollTop(scrollEl, Math.max(0, prevScrollTop + (scrollEl.scrollHeight - prevScrollHeight)));
  } else {
    setProgrammaticScrollTop(scrollEl, prevScrollTop);
  }
  scheduleProgressUpdate();
}

function renderLoopBanner() {
  const ch = getActiveChannel();
  const banner = $('loop-banner');
  if (!banner) return;
  const g = ch?.activeGoal;
  const r = ch?.activeRelay;
  const o = ch?.activeOrchestratorLoop;
  if (!g && !r && !o) {
    banner.classList.add('hidden');
    banner.classList.remove('is-relay', 'is-verifying');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.classList.toggle('is-relay', Boolean((r || o) && !g));
  const isVerifying = Boolean(g && (g.phase === 'verifying' || g.phase === 'verifying_cmd'));
  banner.classList.toggle('is-verifying', isVerifying);
  const label = g
    ? `🎯 GOAL ${g.round}/${g.maxRounds} · ${esc(modelShortLabel(g.model))}`
    : r
      ? `🔁 RELAY ${r.round}/${r.maxRounds} · ${esc((r.models || []).map(modelShortLabel).join(' ↔ '))}`
      : `🧭 자율 오케스트레이션 Round ${o.round}/${o.maxRounds}`;
  const phasePill = g
    ? g.phase === 'verifying'
      ? '<span class="loop-phase-pill is-verify">🔍 독립 검증 중</span>'
      : g.phase === 'verifying_cmd'
        ? '<span class="loop-phase-pill is-verify">🧪 검증 명령 실행 중</span>'
        : g.phase === 'fixing'
          ? '<span class="loop-phase-pill is-fix">🔁 자동 보완 중</span>'
          : '<span class="loop-phase-pill">실행 중</span>'
    : o
      ? o.phase === 'orchestrator'
        ? '<span class="loop-phase-pill is-verify">🧭 설계자 검수 · 다음 배정 중</span>'
        : `<span class="loop-phase-pill">⚡ 워커 실행 중 (${(o.pendingNodes || []).map((id) => esc(nodeIdentityInfo(id).hostname)).join(', ')})</span>`
      : '';
  const rejectPill = g && g.rejections > 0 ? `<span class="loop-meta-pill">보완 ${g.rejections}회</span>` : '';
  const verifyPill = g && g.verifyCmd ? `<span class="loop-meta-pill" title="${esc(g.verifyCmd)}">verify</span>` : '';
  const text = g ? g.objective : r ? r.topic : '워커 완료 시 설계자가 자동 콜백되어 다음 단계를 이어갑니다 (중단 버튼으로 즉시 정지)';
  banner.innerHTML = `
    <div class="loop-banner-info">
      <span class="mode-badge ${g ? 'mode-goal' : 'mode-relay'}">${label}</span>
      ${phasePill}${rejectPill}${verifyPill}
      <span class="loop-banner-text" title="${esc(text)}">${esc(text)}</span>
    </div>
    <button type="button" class="btn btn-danger btn-sm" id="btn-stop-loop">루프 중단</button>
  `;
  $('btn-stop-loop').onclick = () => $('btn-stop-turn').click();
}

function renderPendingHandoffBanner() {
  const ch = getActiveChannel();
  const banner = $('handoff-pending-banner');
  if (!banner) return;
  const list = Array.isArray(ch?.pendingHandoffs) ? ch.pendingHandoffs : [];
  if (!ch || list.length === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const latest = list.at(-1);
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="loop-banner-info">
      <span class="mode-badge mode-handoff">📦 인계 컨텍스트 대기 (${list.length})</span>
      <span class="loop-banner-text">
        <strong>#${esc(latest.sourceSlug || 'channel')}</strong> 에서 압축 인계됨 — 다음 메시지를 보내면 대상 모델 스레드에 자동 주입됩니다.
      </span>
    </div>
  `;
}

function renderApprovals() {
  const ch = getActiveChannel();
  const banner = $('approval-banner');
  const relevant = state.approvals.filter((a) => !ch || !a.channelId || a.channelId === ch.id);
  if (relevant.length === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.innerHTML = relevant
    .map(
      (a) => `
      <div class="approval-card" data-approval-id="${esc(a.id)}">
        <div class="approval-info">
          <div class="approval-title">⚠️ [${esc(a.nodeId.toUpperCase())}${a.model ? ` · ${esc(a.model)}` : ''}] Codex ${a.kind === 'fileChange' ? '파일 변경' : '명령 실행'} 승인 요청</div>
          <div class="approval-cmd">${esc(a.command || a.reason || a.grantRoot || a.method)}</div>
        </div>
        <div class="approval-actions">
          <button type="button" class="btn btn-success btn-sm" data-decide="accept">승인</button>
          <button type="button" class="btn btn-secondary btn-sm" data-decide="acceptForSession">세션 허용</button>
          <button type="button" class="btn btn-danger btn-sm" data-decide="decline">거절</button>
        </div>
      </div>
    `
    )
    .join('');

  banner.querySelectorAll('[data-decide]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.approval-card').dataset.approvalId;
      const decision = btn.dataset.decide;
      try {
        await api(`/api/approvals/${encodeURIComponent(id)}`, {
          method: 'POST',
          body: { decision, resolvedBy: 'Owner' },
        });
        const decisionLabels = { accept: '승인', acceptForSession: '세션 허용', decline: '거절', cancel: '취소' };
        toast(`승인 요청을 '${decisionLabels[decision] || decision}' 처리했습니다.`);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

function renderTyping() {
  const ch = getActiveChannel();
  const t = ch ? state.typingByChannel.get(ch.id) : null;
  const inner = $('typing-inner');
  if (!ch || (!ch.running && !t?.active)) {
    inner.classList.add('hidden');
    return;
  }
  const activeTurns = Array.isArray(ch.activeTurns) ? ch.activeTurns : [];
  if (activeTurns.length > 0) {
    const parts = activeTurns.map((turn) => {
      const info = nodeIdentityInfo(turn.nodeId);
      const isOrch =
        ch.orchestrator && ch.orchestrator.nodeId === turn.nodeId && ch.orchestrator.model === turn.model;
      const who = isOrch ? `🧭 ${ch.orchestrator.label || '설계자'}` : info.hostname;
      return `${who} (${modelShortLabel(turn.model)}) · ${turn.phase || '응답 중...'}`;
    });
    $('typing-text').textContent = parts.join('  |  ');
  } else {
    const n = getNode(ch.nodeId);
    const phase = t?.phase || ch.activeTurn?.phase || '응답 중...';
    $('typing-text').textContent = `${n?.short || ch.nodeId.toUpperCase()} · ${phase}`;
  }
  inner.classList.remove('hidden');
}

function renderMemberSidebar() {
  renderUsageSidebar();
  renderModels();
  const onlineKinds = new Set(state.presence.map((p) => p.kind));
  const orchs = [
    {
      kind: 'owner',
      tag: 'YOU',
      tagCls: 'tag-owner',
      name: 'Owner (You)',
      avatarHtml: '<div class="avatar avatar-sm avatar-owner">' + person + '</div>',
      online: true,
      sub: 'Web UI 접속 중',
    },
    {
      kind: 'claude',
      tag: 'MCP',
      tagCls: 'tag-claude',
      name: 'Claude Desktop',
      avatarHtml: renderBrandAvatarHtml(modelBrand('claude'), 'avatar-sm'),
      online: onlineKinds.has('claude'),
      sub: onlineKinds.has('claude') ? 'MCP 연결됨' : '대기 중',
    },
    {
      kind: 'antigravity',
      tag: 'MCP',
      tagCls: 'tag-antigravity',
      name: 'Antigravity',
      avatarHtml: renderBrandAvatarHtml(modelBrand('gemini'), 'avatar-sm'),
      online: onlineKinds.has('antigravity'),
      sub: onlineKinds.has('antigravity') ? 'MCP 연결됨' : '대기 중',
    },
    {
      kind: 'codex-mcp',
      tag: 'MCP',
      tagCls: 'tag-codex',
      name: 'Codex',
      avatarHtml: renderBrandAvatarHtml(modelBrand('openai'), 'avatar-sm'),
      online: onlineKinds.has('codex-mcp'),
      sub: onlineKinds.has('codex-mcp') ? 'MCP 연결됨' : '대기 중',
    },
  ];

  const ch = getActiveChannel();
  const participants = Array.isArray(ch?.participants) ? ch.participants : [];
  const participantSet = new Set(participants.map((p) => p.nodeId));
  const activeTurns = Array.isArray(ch?.activeTurns) ? ch.activeTurns : [];
  const threadKeys = Object.keys(ch?.modelThreads || {});
  const nodeHasThread = (nodeId) =>
    threadKeys.some((k) => k.startsWith(`${nodeId}::`) || (!k.includes('::') && ch?.nodeId === nodeId));
  const partTitleEl = $('participants-title');
  const partListEl = $('member-participants');
  if (partTitleEl) partTitleEl.textContent = `👥 이 방 참여 PC (${participants.length})`;
  if (partListEl) {
    if (participants.length === 0) {
      partListEl.innerHTML = `<div class="member-empty-hint">초대된 PC 세션이 없습니다. <strong>+ PC 초대</strong>로 PC를 추가하고 <code>@DESKTOP-...</code>로 별개 지시하세요.</div>`;
    } else {
      partListEl.innerHTML = participants
        .map((p) => {
          const info = nodeIdentityInfo(p.nodeId);
          const st = info.node?.status || 'offline';
          const modelSub = p.model ? modelShortLabel(p.model) : '';
          const cwdSub = p.cwd ? p.cwd : info.node?.defaultCwd || '';
          const isAdmin = state.me?.isAdmin !== false;
          const runningTurn = activeTurns.find((t) => t.nodeId === p.nodeId);
          const hasThread = nodeHasThread(p.nodeId);
          const effCls = ['high', 'xhigh', 'max', 'ultra', 'persistent'].includes(p.effort) ? ' is-high' : '';
          const effBadge = p.effort ? `<span class="member-effort-pill${effCls}">${esc(p.effort)}</span>` : '';
          const busyBadge = runningTurn ? `<span class="member-busy-pill">실행 중</span>` : '';
          const subLine = runningTurn
            ? `${modelSub} · ${runningTurn.phase || '응답 중...'}`
            : `${modelSub}${cwdSub ? ` · ${cwdSub}` : ''}`;
          return `
            <div class="member-row member-node-row member-participant-row member-card-2row${runningTurn ? ' is-node-running' : ''}" style="--node-accent:${info.color}" title="${esc(`${info.hostname} (@${p.nodeId}) · 모델: ${p.model || '기본'}${p.effort ? ` · Effort: ${p.effort}` : ''} · 경로: ${cwdSub}`)}">
              <div class="member-card-top">
                <div class="member-avatar-wrap">
                  <div class="avatar avatar-sm member-node-avatar" style="border-color:${info.color}">${osIcon(info.node || p.nodeId)}</div>
                  <span class="member-dot status-${esc(st)}"></span>
                </div>
                <div class="member-info">
                  <div class="member-name">
                    <span class="member-node-title">${esc(info.hostname)}</span>
                    ${busyBadge}
                  </div>
                  <div class="member-sub">${esc(subLine)}</div>
                </div>
                <div class="member-node-actions">
                  ${
                    runningTurn
                      ? `<button type="button" class="member-mini-btn stop" data-stop-node="${esc(p.nodeId)}" title="${esc(info.hostname)} 실행만 중단">■</button>`
                      : ''
                  }
                  <button type="button" class="member-mention-btn" data-member-mention="${esc(info.hostname)}" title="@${esc(info.hostname)} 태그하여 별개 지시">@</button>
                </div>
              </div>
              <div class="member-card-foot">
                <div class="member-card-badges">
                  ${effBadge || '<span class="member-effort-pill">기본</span>'}
                  <span class="member-node-id-tag">@${esc(p.nodeId)}</span>
                </div>
                ${
                  isAdmin
                    ? `<div class="member-card-tools">
                         <button type="button" class="member-mini-btn${hasThread ? ' has-thread' : ''}" data-reset-node-thread="${esc(p.nodeId)}" title="${esc(info.hostname)} 스레드만 초기화 (다른 PC·설계자 유지)">↻</button>
                         <button type="button" class="member-mini-btn" data-edit-participant="${esc(p.nodeId)}" title="모델 · Effort · 작업 경로 편집">✎</button>
                         <button type="button" class="member-kick-btn" data-kick-participant="${esc(p.nodeId)}" title="이 방에서 내보내기">&times;</button>
                       </div>`
                    : ''
                }
              </div>
            </div>
          `;
        })
        .join('');

      partListEl.querySelectorAll('[data-member-mention]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          insertQuickMention(btn.dataset.memberMention);
        });
      });
      partListEl.querySelectorAll('[data-stop-node]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!ch) return;
          const targetId = btn.dataset.stopNode;
          try {
            await api(`/api/channels/${encodeURIComponent(ch.id)}/interrupt`, {
              method: 'POST',
              body: { nodeId: targetId, authorKind: 'owner', authorName: 'Owner' },
            });
            toast(`${nodeIdentityInfo(targetId).hostname} 실행을 중단했습니다.`);
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
      partListEl.querySelectorAll('[data-reset-node-thread]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!ch) return;
          const targetId = btn.dataset.resetNodeThread;
          try {
            const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/reset-thread`, {
              method: 'POST',
              body: { nodeId: targetId },
            });
            if (res?.channel) {
              upsertChannelLocal(res.channel);
              renderMemberSidebar();
            }
            toast(`${nodeIdentityInfo(targetId).hostname} 스레드만 초기화했습니다.`);
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
      partListEl.querySelectorAll('[data-edit-participant]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (typeof window.__acOpenEditParticipant === 'function') {
            window.__acOpenEditParticipant(btn.dataset.editParticipant);
          }
        });
      });
      partListEl.querySelectorAll('[data-kick-participant]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!ch) return;
          const targetId = btn.dataset.kickParticipant;
          try {
            const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/participants/${encodeURIComponent(targetId)}`, {
              method: 'DELETE',
            });
            if (res?.channel) {
              upsertChannelLocal(res.channel);
              renderMemberSidebar();
            }
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
    }
  }

  const orchSec = $('sec-sidebar-orch');
  const orchListEl = $('member-channel-orch');
  if (orchSec && orchListEl) {
    const hasOrch = Boolean(ch?.triggerMode === 'mention' && ch?.orchestrator && ch.orchestrator.model);
    orchSec.classList.toggle('hidden', !hasOrch);
    if (hasOrch) {
      const oInfo = nodeIdentityInfo(ch.orchestrator.nodeId);
      const oName = ch.orchestrator.label || '설계자';
      const oHandle = getOrchestratorMentionHandle(ch);
      const oRunning = activeTurns.find(
        (t) => t.nodeId === ch.orchestrator.nodeId && t.model === ch.orchestrator.model
      );
      const isAdmin = state.me?.isAdmin !== false;
      const oEff = ch.orchestrator.effort
        ? `<span class="member-effort-pill is-high">${esc(ch.orchestrator.effort)}</span>`
        : '';
      const oMaxR = Number(ch.orchestrator.maxDispatchRounds) || 1;
      const oAuto = ch.orchestrator.autoDispatch
        ? `<span class="member-effort-pill">${oMaxR > 1 ? `자율 ${oMaxR}R` : '자동배정'}</span>`
        : '';
      const oBusy = oRunning ? `<span class="member-busy-pill">실행 중</span>` : '';
      const oSub = oRunning
        ? `${oInfo.short} · ${oRunning.phase || '응답 중...'}`
        : `${oInfo.short} · ${modelShortLabel(ch.orchestrator.model)} · @${oHandle}`;
      orchListEl.innerHTML = `
        <div class="member-row member-orch-row member-card-2row${oRunning ? ' is-node-running' : ''}" data-member-mention="${esc(oHandle)}" title="클릭하여 @${esc(oHandle)} 멘션 삽입">
          <div class="member-card-top">
            <div class="member-avatar-wrap">
              ${modelAvatar(ch.orchestrator.model, 'avatar-sm')}
              <span class="member-dot status-${esc(oInfo.node?.status || 'online')}"></span>
            </div>
            <div class="member-info">
              <div class="member-name">${esc(oName)} <span class="role-tag tag-orch">🧭 설계자</span> ${oBusy}</div>
              <div class="member-sub">${esc(oSub)}</div>
            </div>
            <div class="member-node-actions">
              ${
                oRunning
                  ? `<button type="button" class="member-mini-btn stop" data-stop-orch="1" title="설계자 실행 중단">■</button>`
                  : ''
              }
              <button type="button" class="member-mention-btn" data-member-mention="${esc(oHandle)}" title="@${esc(oHandle)} 입력">@</button>
            </div>
          </div>
          <div class="member-card-foot">
            <div class="member-card-badges">
              ${oEff}
              ${oAuto}
              <span class="member-node-id-tag">@${esc(oHandle)}</span>
            </div>
            ${
              isAdmin
                ? `<div class="member-card-tools">
                     <button type="button" class="member-mini-btn" data-reset-orch-thread="1" title="설계자 스레드만 초기화 (워커 PC 유지)">↻</button>
                   </div>`
                : ''
            }
          </div>
        </div>
      `;
      orchListEl.querySelectorAll('[data-member-mention]').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          insertQuickMention(el.dataset.memberMention);
        });
      });
      orchListEl.querySelector('[data-stop-orch]')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await api(`/api/channels/${encodeURIComponent(ch.id)}/interrupt`, {
            method: 'POST',
            body: {
              nodeId: ch.orchestrator.nodeId,
              model: ch.orchestrator.model,
              authorKind: 'owner',
              authorName: 'Owner',
            },
          });
          toast(`${oName} 실행을 중단했습니다.`);
        } catch (err) {
          toast(err.message, true);
        }
      });
      orchListEl.querySelector('[data-reset-orch-thread]')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/reset-thread`, {
            method: 'POST',
            body: { nodeId: ch.orchestrator.nodeId, model: ch.orchestrator.model },
          });
          if (res?.channel) {
            upsertChannelLocal(res.channel);
            renderMemberSidebar();
          }
          toast(`${oName} 스레드만 초기화했습니다.`);
        } catch (err) {
          toast(err.message, true);
        }
      });
    } else {
      orchListEl.innerHTML = '';
    }
  }

  $('member-orchestrators').innerHTML = orchs
    .map(
      (o) => `
      <div class="member-row" data-kind="${esc(o.kind)}">
        <div class="member-avatar-wrap">
          ${o.avatarHtml}
          <span class="member-dot ${o.online ? 'status-online' : 'status-offline'}"></span>
        </div>
        <div class="member-info">
          <div class="member-name">${esc(o.name)} <span class="role-tag ${o.tagCls}">${o.tag}</span></div>
          <div class="member-sub">${esc(o.sub)}</div>
        </div>
      </div>
    `
    )
    .join('');

  $('member-nodes').innerHTML = state.nodes
    .map((n) => {
      const info = nodeIdentityInfo(n);
      const cCnt = n.codexModelsCount ?? 0;
      const aCnt = n.agyModelsCount ?? 0;
      const isPrimary = ch && ch.nodeId === n.id;
      const statusText =
        n.status === 'online'
          ? `온라인${n.latencyMs != null ? ` · ${n.latencyMs}ms` : ''} · Codex ${cCnt}${aCnt ? ` · AGY ${aCnt}` : ''}`
          : n.lastError || n.status;
      const isInvited = participantSet.has(n.id);
      const isAdmin = state.me?.isAdmin !== false;
      return `
        <div class="member-row member-node-row ${isPrimary ? 'is-channel-primary' : ''}" style="--node-accent:${info.color}" title="${esc(`${info.hostname} (@${n.id}) — Codex: ${n.codexStatus || n.status} (${cCnt}), AGY: ${n.agyStatus || 'offline'} (${aCnt})`)}">
          <div class="member-avatar-wrap">
            <div class="avatar avatar-sm member-node-avatar" style="border-color:${info.color}">${osIcon(n)}</div>
            <span class="member-dot status-${esc(n.status)}"></span>
          </div>
          <div class="member-info">
            <div class="member-name">
              <span class="member-node-title">${esc(info.hostname)}</span>
              ${isInvited ? '<span class="role-tag tag-member">참여 중</span>' : isPrimary && ch.triggerMode !== 'mention' ? '<span class="role-tag tag-codex">기본</span>' : ''}
            </div>
            <div class="member-sub"><code>@${esc(n.id)}</code> · ${esc(statusText)}</div>
          </div>
          <div class="member-node-actions">
            ${
              !isInvited && isAdmin && n.enabled !== false && ch
                ? `<button type="button" class="member-invite-mini-btn" data-quick-invite-node="${esc(n.id)}" title="이 방에 ${esc(info.hostname)} 초대">+초대</button>`
                : ''
            }
            ${
              n.enabled !== false
                ? `<button type="button" class="member-mention-btn" data-member-mention="${esc(info.hostname)}" title="@${esc(info.hostname)} 태그하여 별개 지시">@</button>`
                : ''
            }
            ${
              n.status !== 'online'
                ? `<button type="button" class="icon-btn" data-reconnect-node="${esc(n.id)}" title="재연결">↻</button>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  $('member-nodes')
    .querySelectorAll('[data-quick-invite-node]')
    .forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!ch) return;
        const targetId = btn.dataset.quickInviteNode;
        try {
          const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/participants`, {
            method: 'POST',
            body: { nodeId: targetId },
          });
          if (res?.channel) {
            upsertChannelLocal(res.channel);
            renderMemberSidebar();
            toast(`${nodeIdentityInfo(targetId).hostname} 세션을 이 방에 초대했습니다.`);
          }
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

  $('member-nodes')
    .querySelectorAll('[data-member-mention]')
    .forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        insertQuickMention(btn.dataset.memberMention);
      });
    });

  renderMentionQuickBar();

  $('member-nodes')
    .querySelectorAll('[data-reconnect-node]')
    .forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.reconnectNode;
        try {
          await api(`/api/nodes/${encodeURIComponent(id)}/reconnect`, { method: 'POST', body: {} });
          toast(`${id.toUpperCase()} 노드 재연결 시도 중...`);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
}

function updateDrawerScrim() {
  const narrow = window.innerWidth <= 1080;
  const mobileOpen = $('app').classList.contains('mobile-drawer-open');
  const showScrim = mobileOpen || (narrow && state.membersVisible);
  $('drawer-scrim').classList.toggle('hidden', !showScrim);
}

function closeDrawers() {
  $('app').classList.remove('mobile-drawer-open');
  if (window.innerWidth <= 1080) {
    state.membersVisible = false;
  }
  $('app').classList.toggle('members-collapsed', !state.membersVisible);
  $('btn-toggle-members').classList.toggle('active', state.membersVisible);
  updateDrawerScrim();
}

function renderAll({ forceScrollBottom = false } = {}) {
  $('app').classList.toggle('members-collapsed', !state.membersVisible);
  $('btn-toggle-members').classList.toggle('active', state.membersVisible);
  updateDrawerScrim();
  renderRail();
  renderChannelSidebar();
  renderHeaderAndInspector();
  renderApprovals();
  renderLoopBanner();
  renderPendingHandoffBanner();
  renderMessages({ forceScrollBottom });
  renderTyping();
  renderMemberSidebar();
}

const CHANNEL_PAGE_SIZE = 40;

function mergeFetchedMessages(existing, fetched) {
  const byId = new Map();
  for (const m of fetched || []) {
    if (m?.id) byId.set(m.id, m);
  }
  const seqs = (fetched || []).map((m) => Number(m?.seq || 0)).filter((n) => n > 0);
  const maxFetchedSeq = seqs.length ? Math.max(...seqs) : 0;
  const minFetchedSeq = seqs.length ? Math.min(...seqs) : Infinity;

  for (const old of existing || []) {
    if (!old?.id) continue;
    const incoming = byId.get(old.id);
    if (!incoming) {
      const oldSeq = Number(old.seq || 0);
      if (oldSeq > maxFetchedSeq || oldSeq < minFetchedSeq) byId.set(old.id, old);
      continue;
    }
    // Preserve richer live streaming state or already-hydrated full activities over compact stubs
    const keepFullActs =
      !old.activitiesCompacted &&
      incoming.activitiesCompacted &&
      (old.activities?.length || 0) === (incoming.activities?.length || 0);
    if (
      incoming.status === 'streaming' &&
      old.status === 'streaming' &&
      (old.content || '').length > (incoming.content || '').length
    ) {
      byId.set(old.id, {
        ...incoming,
        content: old.content,
        activities: old.activities || incoming.activities,
        activitiesCompacted: false,
      });
    } else if (keepFullActs) {
      byId.set(old.id, {
        ...incoming,
        activities: old.activities,
        activitiesCompacted: false,
      });
    }
  }
  return [...byId.values()].sort(
    (a, b) => (Number(a.seq || 0) - Number(b.seq || 0)) || (Number(a.createdAt || 0) - Number(b.createdAt || 0))
  );
}

function renderChromeOnly() {
  renderRail();
  renderChannelSidebar();
  renderHeaderAndInspector();
  renderLoopBanner();
  renderPendingHandoffBanner();
  renderApprovals();
  renderTyping();
  renderMemberSidebar();
}

const MAX_CHANNEL_DOM_CACHE = 6;

function snapshotActiveChannelDom(prevChannelId) {
  if (!prevChannelId || state.messageSearch.trim()) return;
  const listEl = $('message-list');
  if (!listEl || listEl.dataset.channelId !== prevChannelId) return;
  const sig = listEl.dataset.msgSig;
  if (!sig || !listEl.childNodes.length || state.channelLoadingId === prevChannelId) return;
  const frag = document.createDocumentFragment();
  while (listEl.firstChild) frag.appendChild(listEl.firstChild);
  state.channelDomCache.delete(prevChannelId);
  state.channelDomCache.set(prevChannelId, { frag, msgSig: sig });
  if (state.channelDomCache.size > MAX_CHANNEL_DOM_CACHE) {
    const oldest = state.channelDomCache.keys().next().value;
    if (oldest !== undefined) state.channelDomCache.delete(oldest);
  }
}

// --- Channel Selection & Loading ---
async function selectChannel(channelId) {
  const prevChannelId = state.activeChannelId;
  const switching = prevChannelId !== channelId;
  if (switching) {
    snapshotActiveChannelDom(prevChannelId);
    clearDraft();
    hidePanel();
    firstNew.delete(prevChannelId);
    state.pendingPatchMsgs.clear();
    resetPendingFileProbes();
  }
  if (state.channelFetchController) {
    try {
      state.channelFetchController.abort();
    } catch {
      // ignore
    }
    state.channelFetchController = null;
  }
  const controller = new AbortController();
  state.channelFetchController = controller;

  const loadSeq = ++state.channelLoadSeq;
  localStorage.activeChannelId = state.activeChannelId = channelId;
  state.unreadByChannel.delete(channelId);
  state.messageSearch = '';
  $('msg-search-input').value = '';
  state.modelPopoverOpen = false;
  renderModelPopover();
  state.readingPopoverOpen = false;
  renderReadingPopover();
  state.templatesPopoverOpen = false;
  renderTemplatesPopover();
  if (state.readerMsgId) closeModals();
  state.stickToBottom = true;

  const hasCached = state.messagesByChannel.has(channelId);
  state.channelLoadingId = hasCached ? null : channelId;
  renderAll({ forceScrollBottom: true });

  try {
    const { channel, messages } = await api(
      `/api/channels/${encodeURIComponent(channelId)}/messages?limit=${CHANNEL_PAGE_SIZE}&compact=1`,
      { signal: controller.signal }
    );
    if (state.channelFetchController === controller) state.channelFetchController = null;
    upsertChannelLocal(channel);
    const merged = mergeFetchedMessages(state.messagesByChannel.get(channel.id), messages);
    state.messagesByChannel.set(channel.id, merged);
    state.hasMoreByChannel.set(channel.id, messages.length >= CHANNEL_PAGE_SIZE);
    if (state.activeChannelId !== channel.id || loadSeq !== state.channelLoadSeq) return;
    const wasLoadingPlaceholder = state.channelLoadingId === channel.id;
    state.channelLoadingId = null;

    const listEl = $('message-list');
    const nextSig = computeMessagesFingerprint(channel, merged);
    if (
      !wasLoadingPlaceholder &&
      !state.messageSearch.trim() &&
      listEl?.dataset.channelId === channel.id &&
      listEl.dataset.msgSig === nextSig
    ) {
      // Cached DOM is already up to date — skip redundant full re-render!
      $('load-older-wrap').classList.toggle('hidden', !state.hasMoreByChannel.get(channel.id));
      renderChromeOnly();
    } else {
      renderAll({ forceScrollBottom: true });
    }
    loadSkillsForChannel(channel);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    if (state.channelLoadingId === channelId) state.channelLoadingId = null;
    if (state.activeChannelId === channelId) toast(`메시지 불러오기 실패: ${err.message}`, true);
  }
}

async function refreshActiveChannel({ preserveScroll = true } = {}) {
  const channelId = state.activeChannelId;
  if (!channelId) return;
  const loadSeq = ++state.channelLoadSeq;
  const wasSticking = state.stickToBottom;
  try {
    const { channel, messages } = await api(
      `/api/channels/${encodeURIComponent(channelId)}/messages?limit=${CHANNEL_PAGE_SIZE}&compact=1`
    );
    upsertChannelLocal(channel);
    const merged = mergeFetchedMessages(state.messagesByChannel.get(channel.id), messages);
    state.messagesByChannel.set(channel.id, merged);
    state.hasMoreByChannel.set(channel.id, messages.length >= CHANNEL_PAGE_SIZE);
    if (state.activeChannelId !== channel.id || loadSeq !== state.channelLoadSeq) return;
    const listEl = $('message-list');
    const nextSig = computeMessagesFingerprint(channel, merged);
    if (
      preserveScroll &&
      !state.messageSearch.trim() &&
      listEl?.dataset.channelId === channel.id &&
      listEl.dataset.msgSig === nextSig
    ) {
      // Messages are already up-to-date: refresh chrome only so scroll & images stay rock-solid!
      renderChromeOnly();
      return;
    }
    renderAll({ forceScrollBottom: !preserveScroll || wasSticking });
  } catch {
    // Silent resync failure; next WS event or manual switch will recover.
  }
}

async function loadOlderMessages() {
  const ch = getActiveChannel();
  if (!ch) return;
  const existing = state.messagesByChannel.get(ch.id) || [];
  if (existing.length === 0) return;
  const oldestSeq = existing[0].seq;
  try {
    const { messages } = await api(
      `/api/channels/${encodeURIComponent(ch.id)}/messages?limit=${CHANNEL_PAGE_SIZE}&beforeSeq=${oldestSeq}&compact=1`
    );
    if (ch.id !== state.activeChannelId) return;
    const byId = new Map();
    for (const m of [...messages, ...existing]) byId.set(m.id, m);
    const sorted = [...byId.values()].sort(
      (a, b) => (Number(a.seq || 0) - Number(b.seq || 0)) || (Number(a.createdAt || 0) - Number(b.createdAt || 0))
    );
    state.messagesByChannel.set(ch.id, sorted);
    state.hasMoreByChannel.set(ch.id, messages.length >= CHANNEL_PAGE_SIZE);
    renderMessages({ forceScrollBottom: false, preserveAnchor: true });
  } catch (err) {
    toast(err.message, true);
  }
}

function upsertChannelLocal(ch) {
  if (!ch) return;
  const idx = state.channels.findIndex((c) => c.id === ch.id);
  if (idx >= 0) state.channels[idx] = ch;
  else state.channels.unshift(ch);
  state.channels.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function upsertMessageLocal(msg) {
  if (!msg) return;
  if (msg.channelId !== state.activeChannelId) {
    state.channelDomCache.delete(msg.channelId);
  }
  const list = state.messagesByChannel.get(msg.channelId) || [];
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx >= 0) list[idx] = msg;
  else list.push(msg);
  list.sort(
    (a, b) => (Number(a.seq || 0) - Number(b.seq || 0)) || (Number(a.createdAt || 0) - Number(b.createdAt || 0))
  );
  state.messagesByChannel.set(msg.channelId, list);
}

function trackTurnId(channelId, id, ids) {
  if (!id || ids.has(id)) return;
  ids.add(id);
  if (!state.turnIdsByChannel.has(channelId)) state.turnIdsByChannel.set(channelId, new Set());
  state.turnIdsByChannel.get(channelId).add(id);
}

function trackStreaming(channelId, id) {
  if (!state.notifiedMsgIds.has(id)) trackTurnId(channelId, id, state.streamingMsgIds);
}

function trackActiveTurns(channel) {
  for (const turn of channel.activeTurns || []) trackStreaming(channel.id, turn.messageId);
}

function forgetTurn(channelId, id) {
  state.streamingMsgIds.delete(id);
  state.notifiedMsgIds.delete(id);
  state.turnIdsByChannel.get(channelId)?.delete(id);
}

// --- Live WebSocket Stream ---
let ws = null;
let wsRetryMs = 1000;
let wsReconnectTimer = null;

function connectWs() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const badge = $('ws-badge');
  badge.textContent = '연결 중';
  badge.className = 'ws-badge connecting';

  const socket = new WebSocket(`${proto}://${location.host}/ws`);
  ws = socket;
  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    state.wsConnected = true;
    wsRetryMs = 1000;
    badge.textContent = 'LIVE';
    badge.className = 'ws-badge live';
  });

  socket.addEventListener('message', (ev) => {
    if (ws !== socket) return;
    let payload;
    try {
      payload = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleWsEvent(payload);
  });

  socket.addEventListener('close', () => {
    if (ws !== socket) return;
    ws = null;
    state.wsConnected = false;
    badge.textContent = '재연결 중';
    badge.className = 'ws-badge offline';
    wsReconnectTimer = setTimeout(connectWs, wsRetryMs);
    wsRetryMs = Math.min(wsRetryMs * 1.5, 8000);
  });
}

function handleWsEvent({ type, data }) {
  if (type === 'bootstrap') {
    state.me = data.me || {
      authorId: 'owner',
      authorName: 'Owner',
      role: 'admin',
      scope: 'hub',
      channelId: null,
      isAdmin: true,
    };
    state.config = data.config;
    state.nodes = data.nodes || [];
    state.channels = data.channels || [];
    state.streamingMsgIds.clear();
    state.pendingPatchMsgs.clear();
    for (const channel of state.channels) trackActiveTurns(channel);
    state.approvals = data.approvals || [];
    state.presence = data.presence || [];
    if (data.usage) state.usage = data.usage;
    applyIdentityUi();
    if (!state.activeChannelId && state.channels.length > 0) {
      const sp = new URLSearchParams(location.search);
      const queryCh = (sp.get('ch') || '').trim();
      if (queryCh) {
        sp.delete('ch');
        const nextQs = sp.toString();
        const nextUrl = `${location.pathname}${nextQs ? `?${nextQs}` : ''}${location.hash || ''}`;
        try {
          history.replaceState(null, '', nextUrl);
        } catch {
          // ignore
        }
      }
      const byQuery = queryCh ? state.channels.find((c) => c.slug === queryCh || c.id === queryCh) : null;
      const hash = String(location.hash || '').replace(/^#/, '');
      const hashChan = hash.startsWith('channel=') ? decodeURIComponent(hash.slice('channel='.length)) : '';
      const byHash = hashChan ? state.channels.find((c) => c.slug === hashChan || c.id === hashChan) : null;
      selectChannel(
        byQuery?.id ||
          byHash?.id ||
          state.channels.find((c) => c.id === localStorage.activeChannelId)?.id ||
          state.channels[0].id
      );
      if (state.me.isAdmin && (hash === 'usage' || hash.startsWith('usage='))) {
        const range = hash.split('=')[1];
        if (range === 'today' || range === '7d' || range === 'all') state.usageRange = range;
        setTimeout(() => openUsageModal({ force: false }), 150);
      } else if (state.me.isAdmin && (hash === 'mcp' || hash.startsWith('mcp=') || hash === 'remote')) {
        const mcpTab = hash.startsWith('mcp=') ? hash.split('=')[1] : '';
        if (mcpTab) activeMcpClientTab = mcpTab;
        setTimeout(() => openRemoteModal(), 150);
      }
    } else if (state.activeChannelId && state.channels.some((c) => c.id === state.activeChannelId)) {
      // Resync active channel from server after WS reconnect / Hub restart so no ghost LIVE cards remain!
      refreshActiveChannel({ preserveScroll: true });
    } else if (state.channels.length > 0) {
      selectChannel(state.channels[0].id);
    } else {
      renderAll();
    }
    const localMidnight = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    })();
    const bootTzMismatch =
      state.usageRange === 'today' &&
      state.usage?.local?.sinceMs != null &&
      Math.abs(Number(state.usage.local.sinceMs) - localMidnight) > 60_000;
    if (state.me.isAdmin && (!state.usage || !state.usage.providers || bootTzMismatch)) {
      fetchUsage({ force: false, silent: true });
    }
    return;
  }

  if (type === 'node:added') {
    const idx = state.nodes.findIndex((n) => n.id === data.id);
    if (idx >= 0) state.nodes[idx] = { ...state.nodes[idx], ...data };
    else state.nodes.push(data);
    syncNodeSelectOptions();
    renderRail();
    renderChannelSidebar();
    renderMemberSidebar();
    renderHeaderAndInspector();
    if (state.modelPopoverOpen) renderModelPopover();
    if (isRemoteModalOpen()) renderRemoteNodeCards();
    return;
  }

  if (type === 'node:removed') {
    state.nodes = state.nodes.filter((n) => n.id !== data.id);
    if (state.activeNodeFilter === data.id) state.activeNodeFilter = 'all';
    syncNodeSelectOptions();
    renderRail();
    renderChannelSidebar();
    renderMemberSidebar();
    renderHeaderAndInspector();
    if (state.modelPopoverOpen) renderModelPopover();
    if (isRemoteModalOpen()) renderRemoteNodeCards();
    return;
  }

  if (type === 'config:update') {
    state.config = { ...(state.config || {}), ...(data || {}) };
    const pubInput = $('setup-public-base-url');
    if (pubInput && document.activeElement !== pubInput) {
      pubInput.value = state.config.publicBaseUrl || '';
    }
    if (isRemoteModalOpen()) {
      refreshRemoteSetupInfo();
    }
    return;
  }

  if (type === 'node:status') {
    const idx = state.nodes.findIndex((n) => n.id === data.id);
    if (idx >= 0) state.nodes[idx] = { ...state.nodes[idx], ...data };
    else state.nodes.push(data);
    syncNodeSelectOptions();
    renderRail();
    renderChannelSidebar();
    renderMemberSidebar();
    if (state.modelPopoverOpen) renderModelPopover();
    if (isRemoteModalOpen()) {
      const statusBadge = document.querySelector(`[data-node-status="${CSS.escape(data.id)}"]`);
      if (statusBadge) statusBadge.textContent = data.status || 'offline';
    }
    return;
  }

  if (type === 'presence:update') {
    state.presence = data || [];
    renderMemberSidebar();
    return;
  }

  if (type === 'channel:upsert') {
    trackActiveTurns(data);
    upsertChannelLocal(data);
    renderChannelSidebar();
    if (data.id === state.activeChannelId) {
      renderHeaderAndInspector();
      renderMemberSidebar();
      renderLoopBanner();
      renderPendingHandoffBanner();
      renderModels();
      renderTyping();
    }
    return;
  }

  if (type === 'channel:delete') {
    for (const id of state.turnIdsByChannel.get(data.id) || []) forgetTurn(data.id, id);
    state.turnIdsByChannel.delete(data.id);
    state.channels = state.channels.filter((c) => c.id !== data.id);
    state.messagesByChannel.delete(data.id);
    if (state.activeChannelId === data.id) {
      clearDraft();
      hidePanel();
      firstNew.delete(data.id);
      state.activeChannelId = null;
      localStorage.removeItem('activeChannelId');
      if (state.channels.length) selectChannel(state.channels[0].id);
    }
    renderAll();
    return;
  }

  if (type === 'message:delete') {
    const { channelId, id } = data;
    forgetTurn(channelId, id);
    state.pendingPatchMsgs.delete(id);
    state.channelDomCache.delete(channelId);
    if (state.readerMsgId === id) closeModals();
    const list = (state.messagesByChannel.get(channelId) || []).filter((m) => m.id !== id);
    for (const m of list) if (m.replyToId === id) m.replyTo = null;
    state.messagesByChannel.set(channelId, list);
    if (reply?.id === id) setReply(null);
    if (channelId === state.activeChannelId) {
      renderMessages();
      refreshPins();
    }
    return;
  }
  if (type === 'message:new') {
    if (data.status === 'streaming') trackStreaming(data.channelId, data.id);
    if (document.hidden) document.title = '(' + ++backgroundCount + ') ' + pageTitle;
    if (document.hidden || data.channelId !== state.activeChannelId || !isNearBottom($('message-scroll'))) {
      if (!firstNew.has(data.channelId)) firstNew.set(data.channelId, data.id);
    }
    upsertMessageLocal(data);
    if (data.channelId === state.activeChannelId) {
      state.recentNewMsgIds.add(data.id);
      setTimeout(() => state.recentNewMsgIds.delete(data.id), 450);
      const stick = state.stickToBottom;
      if (!tryAppendNewMessageToDom(data, { forceScrollBottom: stick })) {
        renderMessages({ forceScrollBottom: stick });
      }
      if (!stick) updateJumpBottomButton();
    } else {
      state.unreadByChannel.set(data.channelId, (state.unreadByChannel.get(data.channelId) || 0) + 1);
      renderChannelSidebar();
    }
    return;
  }

  if (type === 'message:update') {
    const old = state.messagesByChannel.get(data.channelId)?.find((m) => m.id === data.id);
    const wasStreaming = old?.status === 'streaming' || state.streamingMsgIds.has(data.id);
    if (data.status !== 'streaming') state.streamingMsgIds.delete(data.id);
    if (
      !data.silentSplit &&
      wasStreaming &&
      (data.status === 'completed' || data.status === 'failed' || data.status === 'policy_blocked') &&
      isResponderKind(data.authorKind) &&
      !state.notifiedMsgIds.has(data.id)
    ) {
      trackTurnId(data.channelId, data.id, state.notifiedMsgIds);
      onTurnFinished(data);
    }
    if (data.channelId === state.activeChannelId && data.pinned !== old?.pinned) refreshPins();
    if (!old) {
      if (data.channelId === state.activeChannelId) {
        upsertMessageLocal(data);
        const stick = state.stickToBottom;
        if (!tryAppendNewMessageToDom(data, { forceScrollBottom: stick })) {
          renderMessages({ forceScrollBottom: stick });
        }
        if (!stick) updateJumpBottomButton();
      }
      return;
    }
    // Pin and reaction updates can contain an older persisted stream snapshot.
    if (old.status === 'streaming' && data.status === 'streaming') {
      data = { ...old, pinned: data.pinned, reactions: data.reactions };
    }
    upsertMessageLocal(data);
    if (data.channelId === state.activeChannelId) {
      scheduleStreamPatch(data, { immediate: true });
    }
    return;
  }

  if (type === 'message:delta' || type === 'message:live') {
    const list = state.messagesByChannel.get(data.channelId);
    if (list) {
      const msg = list.find((m) => m.id === data.messageId);
      if (msg) {
        if (data.content !== undefined) msg.content = data.content;
        if (data.activities !== undefined) msg.activities = data.activities;
        if (data.tokenUsage !== undefined) msg.tokenUsage = data.tokenUsage;
        if (data.channelId === state.activeChannelId) {
          scheduleStreamPatch(msg);
        }
      }
    }
    return;
  }

  if (type === 'typing') {
    state.typingByChannel.set(data.channelId, data);
    if (data.channelId === state.activeChannelId) {
      renderTyping();
    }
    return;
  }

  if (type === 'approval:new') {
    state.approvals = [...state.approvals.filter((a) => a.id !== data.id), data];
    renderApprovals();
    toast(`[${data.nodeId.toUpperCase()}${data.model ? `/${data.model}` : ''}] Codex 승인 요청이 도착했습니다.`);
    return;
  }

  if (type === 'approval:resolved') {
    state.approvals = state.approvals.filter((a) => a.id !== data.id);
    renderApprovals();
    return;
  }

  if (type === 'usage:update' && data) {
    const localMidnight = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    })();
    const tzMismatch =
      state.usageRange === 'today' &&
      data.local?.sinceMs != null &&
      Math.abs(Number(data.local.sinceMs) - localMidnight) > 60_000;
    if ((isUsageModalOpen() && state.usageRange !== 'today') || tzMismatch) {
      state.usage = {
        ...(state.usage || {}),
        fetchedAt: data.fetchedAt,
        providers: data.providers,
      };
      renderUsageSidebar();
      fetchUsage({ force: false, range: state.usageRange, silent: true });
    } else {
      state.usage = data;
      renderUsageSidebar();
      if (isUsageModalOpen()) renderUsageModal();
    }
  }
}

// --- Modals ---
function openModal(id) {
  state.modelPopoverOpen = false;
  renderModelPopover();
  state.readingPopoverOpen = false;
  renderReadingPopover();
  state.templatesPopoverOpen = false;
  renderTemplatesPopover();
  hidePanel();
  $('modal-backdrop').classList.remove('hidden');
  const el = $(id);
  el.setAttribute('open', '');
  el.classList.remove('hidden');
}

function closeModals() {
  closeLightbox();
  state.readerMsgId = null;
  state.inviteEditNodeId = null;
  if ($('invite-node-select')) $('invite-node-select').disabled = false;
  $('modal-backdrop').classList.add('hidden');
  document.querySelectorAll('.modal-card').forEach((m) => {
    m.removeAttribute('open');
    m.classList.add('hidden');
  });
}

let activeLightboxRawTarget = '';

function isLightboxOpen() {
  const el = $('lightbox-overlay');
  return Boolean(el && !el.classList.contains('hidden'));
}

function openLightbox({ src, downloadUrl, caption, rawTarget, nodeLabel, nodePillClass }) {
  const overlay = $('lightbox-overlay');
  const img = $('lightbox-img');
  const stage = $('lightbox-stage');
  if (!overlay || !img || !src) return;

  activeLightboxRawTarget = rawTarget || src;
  const pill = $('lightbox-node-pill');
  pill.textContent = nodeLabel || 'IMG';
  pill.className = `md-img-node-pill ${nodePillClass || 'node-mac'}`;
  $('lightbox-caption').textContent = caption || '이미지 미리보기';
  $('lightbox-sub').textContent = activeLightboxRawTarget;
  $('lightbox-sub').title = activeLightboxRawTarget;

  const openLink = $('btn-lightbox-open');
  openLink.href = src;
  const dlLink = $('btn-lightbox-download');
  dlLink.href = downloadUrl || src;
  dlLink.setAttribute('download', extractMediaBaseName(activeLightboxRawTarget));

  stage.classList.remove('is-zoomed');
  $('lightbox-dims').textContent = '이미지 불러오는 중... · Esc 닫기';
  img.onload = () => {
    const dims = img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight}px · ` : '';
    $('lightbox-dims').textContent = `${dims}클릭하여 원본 크기 확대/축소 · Esc 닫기`;
  };
  img.onerror = () => {
    $('lightbox-dims').textContent = '이미지를 불러올 수 없습니다 · Esc 닫기';
  };
  img.alt = caption || '';
  img.src = src;

  overlay.classList.remove('hidden');
}

function closeLightbox() {
  const overlay = $('lightbox-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  overlay.classList.add('hidden');
  $('lightbox-stage')?.classList.remove('is-zoomed');
  const img = $('lightbox-img');
  if (img) img.removeAttribute('src');
  activeLightboxRawTarget = '';
}

// --- Reading Comfort, Themes, Zen Mode, Progress Bar & Full-Screen Focus Reader ---
const READ_SIZE_PX = { sm: 13.5, md: 15, lg: 16.5, xl: 18 };
const READ_THEME_LABELS = { warm: 'Warm Charcoal', classic: 'Discord Dark', midnight: 'Midnight OLED' };

function getReadTheme() {
  const t = localStorage.readTheme || 'warm';
  return READ_THEME_LABELS[t] ? t : 'warm';
}

function getReadSize() {
  const s = localStorage.readSize || 'md';
  return READ_SIZE_PX[s] ? s : 'md';
}

function getReadWidth() {
  return localStorage.readWidth === 'wide' ? 'wide' : 'comfort';
}

function applyReadingPreferences() {
  const theme = getReadTheme();
  const size = getReadSize();
  const width = getReadWidth();
  const fx = localStorage.readFx !== 'false';
  const codeLines = localStorage.readCodeLines === 'true';
  const groupActs = localStorage.readGroupActivities !== 'false';

  document.documentElement.dataset.theme = theme;
  document.body.dataset.readSize = size;
  document.body.dataset.readWidth = width;
  document.body.dataset.fx = fx ? 'on' : 'off';
  document.body.classList.toggle('code-line-numbers', codeLines);

  const effectiveZen = state.zenMode && window.innerWidth > 760;
  $('app').classList.toggle('zen-mode', effectiveZen);
  const zenBtn = $('btn-zen-mode');
  if (zenBtn) {
    zenBtn.classList.toggle('active', effectiveZen);
    zenBtn.title = effectiveZen ? '집중 읽기 모드 해제 (⌘.)' : '집중 읽기 모드 전환 (⌘.)';
  }

  document.querySelectorAll('[data-read-theme]').forEach((b) => {
    b.classList.toggle('active', b.dataset.readTheme === theme);
  });
  document.querySelectorAll('[data-read-size]').forEach((b) => {
    b.classList.toggle('active', b.dataset.readSize === size);
  });
  document.querySelectorAll('[data-read-width]').forEach((b) => {
    b.classList.toggle('active', b.dataset.readWidth === width);
  });
  if ($('read-size-badge')) $('read-size-badge').textContent = `${READ_SIZE_PX[size]}px`;
  if ($('toggle-read-fx')) $('toggle-read-fx').checked = fx;
  if ($('toggle-code-lines')) $('toggle-code-lines').checked = codeLines;
  if ($('toggle-group-acts')) $('toggle-group-acts').checked = groupActs;

  // Sync per-block line-number buttons when global code-line-numbers changes
  document.querySelectorAll('.code-block-wrap').forEach((wrap) => {
    const key = wrap.dataset.codeKey;
    const override = key && state.codeLineOverrides.has(key) ? state.codeLineOverrides.get(key) : null;
    const effective = override !== null ? override : codeLines;
    wrap.querySelector('.code-lines-btn')?.classList.toggle('active', effective);
  });

  if (state.readerMsgId && state.readerFontPx == null) {
    applyReaderFontSize(READ_SIZE_PX[size]);
  }
  scheduleProgressUpdate();
}

function renderReadingPopover() {
  const pop = $('reading-popover');
  const btn = $('btn-reading-prefs');
  if (!pop || !btn) return;
  pop.classList.toggle('hidden', !state.readingPopoverOpen);
  btn.classList.toggle('open', state.readingPopoverOpen);
}

function toggleZenMode(force = null) {
  if (window.innerWidth <= 760) {
    toast('모바일 화면에서는 기본적으로 전체 폭 읽기 화면이 적용됩니다.');
    return;
  }
  state.zenMode = force === null ? !state.zenMode : Boolean(force);
  localStorage.zenMode = String(state.zenMode);
  applyReadingPreferences();
  toast(state.zenMode ? '집중 읽기 모드를 켰습니다. (⌘. 로 해제)' : '집중 읽기 모드를 해제했습니다.');
}

function scheduleProgressUpdate() {
  if (state.progressRaf) return;
  state.progressRaf = requestAnimationFrame(() => {
    state.progressRaf = null;
    updateReadProgressAndNav();
  });
}

function updateReadProgressAndNav() {
  const scrollEl = $('message-scroll');
  const track = $('read-progress-track');
  const bar = $('read-progress-bar');
  const nav = $('thread-nav');
  if (!scrollEl || !track || !bar || !nav) return;

  const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
  if (maxScroll > 120) {
    const ratio = Math.min(1, Math.max(0, scrollEl.scrollTop / maxScroll));
    track.classList.add('visible');
    bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
  } else {
    track.classList.remove('visible');
    bar.style.transform = 'scaleX(0)';
  }

  const landmarks = $('message-list')?.querySelectorAll('.msg-row.msg-group-start:not(.msg-system), .compare-batch');
  nav.classList.toggle('hidden', !(maxScroll > 180 && landmarks && landmarks.length >= 2));
}

function flashJumpTarget(el) {
  if (!el) return;
  el.classList.remove('jump-flash');
  void el.offsetWidth;
  el.classList.add('jump-flash');
  clearTimeout(el._flashTimer);
  el._flashTimer = setTimeout(() => el.classList.remove('jump-flash'), 1700);
}

function navigateThread(dir) {
  const scrollEl = $('message-scroll');
  const listEl = $('message-list');
  if (!scrollEl || !listEl) return;
  const landmarks = [...listEl.querySelectorAll('.msg-row.msg-group-start:not(.msg-system), .compare-batch')];
  if (landmarks.length === 0) return;

  const containerTop = scrollEl.getBoundingClientRect().top;
  let target = null;
  if (dir > 0) {
    target = landmarks.find((el) => el.getBoundingClientRect().top - containerTop > 28) || landmarks.at(-1);
  } else {
    for (let i = landmarks.length - 1; i >= 0; i--) {
      if (landmarks[i].getBoundingClientRect().top - containerTop < -28) {
        target = landmarks[i];
        break;
      }
    }
    if (!target) target = landmarks[0];
  }
  if (!target) return;
  if (dir < 0) unlockBottomFollow({ graceMs: 600 });
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  flashJumpTarget(target);
}

function applyReaderFontSize(px) {
  const clamped = Math.round(Math.max(13, Math.min(22, Number(px) || 15)) * 2) / 2;
  state.readerFontPx = clamped;
  $('reader-body')?.style.setProperty('--reader-font-size', `${clamped}px`);
  if ($('reader-size-label')) $('reader-size-label').textContent = `${clamped}px`;
}

function updateReaderTocActive() {
  const scrollEl = $('reader-scroll');
  const bodyEl = $('reader-body');
  const tocList = $('reader-toc-list');
  if (!scrollEl || !bodyEl || !tocList || tocList.childElementCount === 0) return;

  const headings = [...bodyEl.querySelectorAll('h1[id], h2[id], h3[id], h4[id]')];
  if (headings.length === 0) return;
  const topEdge = scrollEl.getBoundingClientRect().top + 48;
  let activeId = headings[0].id;
  for (const h of headings) {
    if (h.getBoundingClientRect().top <= topEdge) activeId = h.id;
    else break;
  }
  tocList.querySelectorAll('.toc-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tocTarget === activeId);
  });
}

function syncReaderContent(msg) {
  if (!msg || state.readerMsgId !== msg.id) return;
  const ch = getActiveChannel();
  const meta = avatarMeta(msg);
  const displayName = isResponderKind(msg.authorKind)
    ? modelDisplayLabel(msg.model, msg.nodeId) || msg.authorName
    : msg.authorName;

  const readerAvatarEl = $('reader-avatar');
  const nextAvatarHtml = isResponderKind(msg.authorKind)
    ? modelAvatar(msg.model, 'avatar-sm')
    : meta.avatarHtml.replace('class="avatar ', 'class="avatar avatar-sm ');
  if (readerAvatarEl.dataset.lastHtml !== nextAvatarHtml) {
    readerAvatarEl.dataset.lastHtml = nextAvatarHtml;
    readerAvatarEl.innerHTML = nextAvatarHtml;
  }
  $('reader-title').textContent = displayName;
  const readerBadgesEl = $('reader-badges');
  const nextBadgesHtml =
    `<span class="role-tag ${meta.tagCls}">${esc(meta.tag)}</span>` +
    (msg.model ? ` ${badge(msg.model)}` : '') +
    ` ${renderStatusTagHtml(msg)}`;
  if (readerBadgesEl.dataset.lastHtml !== nextBadgesHtml) {
    readerBadgesEl.dataset.lastHtml = nextBadgesHtml;
    readerBadgesEl.innerHTML = nextBadgesHtml;
  }

  const { chars, mins } = estimateReadingMeta(msg.content);
  const subParts = [
    ch ? `#${ch.name}` : '',
    fmtTime(msg.createdAt),
    `약 ${mins}분 읽기`,
    `${chars.toLocaleString()}자`,
  ].filter(Boolean);
  $('reader-sub').textContent = subParts.join(' · ');

  const readerActEl = $('reader-activities');
  reconcileActivitiesDom(readerActEl, renderActivitiesHtml(msg.activities, msg.status === 'streaming', `reader:${msg.id}`));
  const bodyEl = $('reader-body');
  const nextReaderBodyHtml = msg.content
    ? renderMarkdown(msg.content, getMessageMediaContext(msg))
    : '<p style="color:var(--text-muted)">내용이 없습니다.</p>';
  reconcileContentDom(bodyEl, nextReaderBodyHtml);
  const readerFooterEl = $('reader-footer');
  const nextReaderFooterHtml = renderFooterHtml(msg, { includeReadPill: false });
  if (readerFooterEl.dataset.lastHtml !== nextReaderFooterHtml) {
    readerFooterEl.dataset.lastHtml = nextReaderFooterHtml;
    readerFooterEl.innerHTML = nextReaderFooterHtml;
  }

  // Build automatic H1-H4 Table of Contents
  const headings = [...bodyEl.querySelectorAll('h1, h2, h3, h4')];
  const tocPane = $('reader-toc-pane');
  const tocList = $('reader-toc-list');
  const tocBtn = $('btn-reader-toc');
  const shell = $('reader-shell');

  if (headings.length >= 2) {
    headings.forEach((h, idx) => {
      h.id = `reader-h-${idx}`;
    });
    tocList.innerHTML = headings
      .map((h) => {
        const lvl = Number(h.tagName[1]) || 1;
        return `<button type="button" class="toc-item lvl-${lvl}" data-toc-target="${esc(h.id)}">${esc(h.textContent.trim())}</button>`;
      })
      .join('');
    tocList.querySelectorAll('.toc-item').forEach((btn) => {
      btn.onclick = () => {
        const target = document.getElementById(btn.dataset.tocTarget);
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        tocList.querySelectorAll('.toc-item').forEach((b) => b.classList.toggle('active', b === btn));
        if (window.innerWidth <= 760) {
          state.readerTocVisible = false;
          tocPane.classList.add('mobile-collapsed');
        }
      };
    });
    tocPane.classList.remove('hidden');
    tocBtn.classList.remove('hidden');
    shell.classList.add('has-toc');
    tocPane.classList.toggle('mobile-collapsed', window.innerWidth <= 760 && !state.readerTocVisible);
    updateReaderTocActive();
  } else {
    tocList.innerHTML = '';
    tocPane.classList.add('hidden');
    tocBtn.classList.add('hidden');
    shell.classList.remove('has-toc');
  }

  // Bind code blocks, activities, media & spoilers inside reader modal
  bindCodeBlocksInContainer(bodyEl, `reader:${msg.id}`);
  bindMediaDomInteractions(bodyEl);
  $('reader-activities')
    .querySelectorAll('details[data-act-group]')
    .forEach((det) => {
      det.ontoggle = () => {
        const id = det.dataset.actGroup;
        if (det.open) state.openActivityGroups.add(id);
        else state.openActivityGroups.delete(id);
      };
    });
  bodyEl.querySelectorAll('.spoiler').forEach((sp, idx) => {
    const key = `${msg.id}:${idx}`;
    sp.dataset.spoilerKey = key;
    if (state.revealedSpoilers.has(key)) sp.classList.add('revealed');
  });
}

function openReader(msgId) {
  const msg = historyList().find((m) => m.id === msgId);
  if (!msg) return toast('메시지를 찾을 수 없습니다.', true);
  state.readerMsgId = msg.id;
  state.readerTocVisible = window.innerWidth > 760;
  delete $('reader-body').dataset.lastHtml;
  delete $('reader-activities').dataset.lastHtml;
  delete $('reader-footer').dataset.lastHtml;
  applyReaderFontSize(state.readerFontPx ?? READ_SIZE_PX[getReadSize()]);
  syncReaderContent(msg);
  openModal('modal-reader');
  $('reader-scroll').scrollTop = 0;
  updateReaderTocActive();
}

function populateNewChannelModels(nodeId) {
  const catalog = getCatalogForNode(nodeId);
  const codexMods = catalog.filter((m) => m.provider !== 'antigravity');
  const agyMods = catalog.filter((m) => m.provider === 'antigravity');
  const renderOpt = (m, checked) => `
    <label class="new-ch-model-opt">
      <input type="checkbox" name="newChModel" value="${esc(m.id)}" ${checked ? 'checked' : ''} />
      ${renderMiniBrandIconHtml(m.id)}
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.displayName || m.id)}</span>
      ${m.hidden ? '<span class="role-tag tag-interrupted" style="margin-left:auto;flex-shrink:0">HIDDEN</span>' : ''}
    </label>
  `;
  const grid = $('new-ch-model-grid');
  const parts = [];
  if (codexMods.length) {
    parts.push('<div class="new-ch-provider-head">Codex (GPT)</div>');
    parts.push(...codexMods.map((m, idx) => renderOpt(m, m.isDefault || idx === 0)));
  }
  if (agyMods.length) {
    parts.push('<div class="new-ch-provider-head">Antigravity (Gemini · Claude · Orchestrator)</div>');
    parts.push(...agyMods.map((m) => renderOpt(m, false)));
  }
  grid.innerHTML = parts.join('');
}

let importCodexState = {
  nodeId: null,
  threads: [],
  nextCursor: null,
  loading: false,
  importingId: null,
  dest: 'new',
};

function setImportCodexDest(dest) {
  importCodexState.dest = dest === 'current' ? 'current' : 'new';
  document.querySelectorAll('[data-import-dest]').forEach((b) => {
    b.classList.toggle('active', b.dataset.importDest === importCodexState.dest);
  });
  const nameWrap = $('import-codex-name-wrap');
  if (nameWrap) nameWrap.classList.toggle('hidden', importCodexState.dest !== 'new');
}

function setImportCodexError(msg = '') {
  const el = $('import-codex-error');
  if (!el) return;
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function formatImportRelTime(ts) {
  const ms = Number(ts);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '방금 전';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}일 전`;
  return new Date(ms).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
}

function renderImportCodexList() {
  const listEl = $('import-codex-list');
  const moreWrap = $('import-codex-more-wrap');
  if (!listEl) return;

  const q = String($('import-codex-search')?.value || '').trim().toLowerCase();
  const filtered = importCodexState.threads.filter((t) => {
    if (!q) return true;
    const hay = `${t.name || ''} ${t.preview || ''} ${t.cwd || ''} ${t.model || ''} ${t.id || ''}`.toLowerCase();
    return hay.includes(q);
  });

  if (importCodexState.loading && importCodexState.threads.length === 0) {
    listEl.innerHTML = '<div class="codex-import-empty">Codex 세션 목록을 불러오는 중...</div>';
    moreWrap?.classList.add('hidden');
    return;
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="codex-import-empty">${
      importCodexState.threads.length === 0
        ? '불러올 수 있는 기존 Codex 세션이 없습니다.'
        : '검색어와 일치하는 Codex 세션이 없습니다.'
    }</div>`;
  } else {
    listEl.innerHTML = filtered
      .map((t) => {
        const title = (t.name || t.preview || '(제목 없음)').split(/\r?\n/)[0].trim();
        const preview = (t.preview || '').replace(/\s+/g, ' ').trim();
        const subPreview = preview && preview !== title ? preview.slice(0, 140) : '';
        const isBusy = importCodexState.importingId === t.id;
        const when = formatImportRelTime(t.updatedAt || t.createdAt);
        const linkedHtml = t.linkedChannelId
          ? `<button type="button" class="btn btn-secondary btn-sm" data-open-linked="${esc(t.linkedChannelId)}" title="이미 연결된 채널로 이동">#${esc(t.linkedChannelName || t.linkedChannelSlug || '열기')}</button>`
          : '';
        return `
          <div class="codex-import-item">
            <div class="codex-import-main">
              <div class="codex-import-title">${esc(title)}</div>
              ${subPreview ? `<div class="codex-import-preview">${esc(subPreview)}</div>` : ''}
              <div class="codex-import-meta">
                ${t.model ? `<span class="codex-import-badge">${esc(t.model)}</span>` : ''}
                ${when ? `<span class="codex-import-meta-item">${esc(when)}</span>` : ''}
                ${t.cwd ? `<span class="codex-import-meta-item codex-import-cwd" title="${esc(t.cwd)}">${esc(t.cwd)}</span>` : ''}
                <code class="codex-import-id">${esc(t.id.slice(0, 12))}</code>
              </div>
            </div>
            <div class="codex-import-actions">
              ${linkedHtml}
              <button type="button" class="btn btn-primary btn-sm" data-import-thread="${esc(t.id)}" ${importCodexState.importingId ? 'disabled' : ''}>
                ${isBusy ? '불러오는 중...' : '불러오기'}
              </button>
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('[data-open-linked]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.openLinked;
        if (!cid) return;
        closeModals();
        await selectChannel(cid);
      });
    });

    listEl.querySelectorAll('[data-import-thread]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.importThread;
        if (tid) handleImportCodexThread(tid);
      });
    });
  }

  if (moreWrap) {
    moreWrap.classList.toggle('hidden', !importCodexState.nextCursor || importCodexState.loading);
  }
}

async function loadImportCodexThreads({ reset = true, cursor = null } = {}) {
  const nodeId = $('import-codex-node')?.value || importCodexState.nodeId;
  if (!nodeId) return;
  importCodexState.nodeId = nodeId;
  importCodexState.loading = true;
  if (reset) {
    importCodexState.threads = [];
    importCodexState.nextCursor = null;
  }
  setImportCodexError('');
  const refreshBtn = $('btn-import-codex-refresh');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = '조회 중...';
  }
  renderImportCodexList();

  try {
    const qs = new URLSearchParams({ limit: '50' });
    if (cursor) qs.set('cursor', cursor);
    const res = await api(`/api/nodes/${encodeURIComponent(nodeId)}/codex-threads?${qs.toString()}`);
    const incoming = Array.isArray(res?.threads) ? res.threads : [];
    if (reset) {
      importCodexState.threads = incoming;
    } else {
      const seen = new Set(importCodexState.threads.map((t) => t.id));
      for (const t of incoming) {
        if (!seen.has(t.id)) importCodexState.threads.push(t);
      }
    }
    importCodexState.nextCursor = res?.nextCursor || null;
  } catch (err) {
    setImportCodexError(`Codex 세션 목록 조회 실패: ${err.message}`);
  } finally {
    importCodexState.loading = false;
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = '↻ 새로고침';
    }
    renderImportCodexList();
  }
}

async function handleImportCodexThread(threadId) {
  if (importCodexState.importingId) return;
  const nodeId = $('import-codex-node')?.value || importCodexState.nodeId;
  const createNew = importCodexState.dest !== 'current';
  const activeCh = getActiveChannel();
  if (!createNew && !activeCh) {
    setImportCodexError('연결할 현재 채널이 선택되어 있지 않습니다. 새 채널로 불러오기를 선택해 주세요.');
    return;
  }

  importCodexState.importingId = threadId;
  setImportCodexError('');
  renderImportCodexList();

  try {
    const res = await api('/api/codex-threads/import', {
      method: 'POST',
      body: {
        nodeId,
        threadId,
        createNew,
        channelId: createNew ? null : activeCh.id,
        name: createNew ? $('import-codex-name')?.value?.trim() || null : null,
        includeHistory: Boolean($('import-codex-history')?.checked),
      },
    });
    if (res?.channel?.id) {
      upsertChannelLocal(res.channel);
      closeModals();
      await selectChannel(res.channel.id);
      if (res.activeWriterLocked) {
        toast(`📥 #${res.channel.name} 로 대화 내역(${res.importedMessages || 0}건)을 불러왔습니다. (이어서 보내려면 Codex 앱에서 해당 세션을 닫아 주세요)`);
      } else {
        toast(`📥 #${res.channel.name} 로 기존 Codex 세션(${res.importedTurns || 0}턴 · ${res.importedMessages || 0}건)을 불러왔습니다.`);
      }
    }
  } catch (err) {
    setImportCodexError(err.message);
    toast(`세션 불러오기 실패: ${err.message}`, true);
  } finally {
    importCodexState.importingId = null;
    renderImportCodexList();
  }
}

function openImportCodexModal() {
  syncNodeSelectOptions();
  const preferredLocal =
    state.nodes.find((n) => n.enabled && n.codexStatus === 'online')?.id ||
    state.nodes.find((n) => n.enabled && n.transport === 'stdio')?.id ||
    state.nodes.find((n) => n.enabled)?.id ||
    state.nodes[0]?.id ||
    'mac';
  const nodeId = state.activeNodeFilter === 'all' ? preferredLocal : state.activeNodeFilter;
  const nodeSel = $('import-codex-node');
  if (nodeSel) nodeSel.value = nodeId;
  if ($('import-codex-search')) $('import-codex-search').value = '';
  if ($('import-codex-name')) $('import-codex-name').value = '';
  if ($('import-codex-history')) $('import-codex-history').checked = true;
  setImportCodexDest('new');
  setImportCodexError('');
  openModal('modal-import-codex');
  loadImportCodexThreads({ reset: true });
  setTimeout(() => $('import-codex-search')?.focus(), 20);
}

function openNewChannelModal() {
  syncNodeSelectOptions();
  const preferredLocal = state.nodes.find((n) => n.enabled && n.transport === 'stdio')?.id || state.nodes.find((n) => n.enabled)?.id || state.nodes[0]?.id || 'mac';
  const nodeId = state.activeNodeFilter === 'all' ? preferredLocal : state.activeNodeFilter;
  $('new-ch-node').value = nodeId;
  const n = getNode(nodeId);
  $('new-ch-cwd').placeholder = n?.defaultCwd || '비워두면 노드 기본 경로 사용';
  populateNewChannelModels(nodeId);
  openModal('modal-new-channel');
  setTimeout(() => $('new-ch-name').focus(), 20);
}

const USAGE_PROVIDERS_META = [
  { id: 'codex', label: 'Codex', sub: 'OpenAI', icon: '/icons/openai-white.svg', cls: 'provider-codex' },
  { id: 'gemini', label: 'Gemini', sub: 'Antigravity', icon: '/icons/gemini-color.svg', cls: 'provider-gemini' },
  { id: 'claude', label: 'Claude', sub: 'Antigravity', icon: '/icons/claude-color.svg', cls: 'provider-claude' },
];

function isUsageModalOpen() {
  const el = $('modal-usage');
  return Boolean(el && !el.classList.contains('hidden'));
}

function setUsageSpinning(loading) {
  state.usageLoading = Boolean(loading);
  const sBtn = $('btn-sidebar-usage-refresh');
  if (sBtn) {
    sBtn.classList.toggle('is-spinning', state.usageLoading);
    sBtn.disabled = state.usageLoading;
  }
  const mBtn = $('btn-usage-refresh');
  if (mBtn) {
    mBtn.disabled = state.usageLoading;
    mBtn.textContent = state.usageLoading ? '조회 중...' : '↻ 새로고침';
  }
}

async function fetchUsage({ force = false, range = state.usageRange, silent = false } = {}) {
  const cleanRange = range === '7d' || range === 'all' ? range : 'today';
  state.usageRange = cleanRange;
  setUsageSpinning(true);
  try {
    const qs = new URLSearchParams({
      range: cleanRange,
      tzOffsetMin: String(new Date().getTimezoneOffset()),
    });
    if (force) qs.set('refresh', '1');
    const snap = await api(`/api/usage?${qs.toString()}`);
    state.usage = snap;
    renderUsageSidebar();
    if (isUsageModalOpen()) renderUsageModal();
    return snap;
  } catch (err) {
    if (!silent) toast(`사용량 조회 실패: ${err.message}`, true);
    renderUsageSidebar();
    if (isUsageModalOpen()) renderUsageModal();
    return null;
  } finally {
    setUsageSpinning(false);
  }
}

let usageFreshnessTimer = null;
function startUsageFreshnessLoop() {
  if (usageFreshnessTimer) return;
  const checkFreshness = ({ fromVisibility = false } = {}) => {
    if (document.hidden || state.usageLoading) return;
    const snap = state.usage;
    const now = Date.now();
    if (!snap || !snap.providers) {
      fetchUsage({ force: false, silent: true });
      return;
    }
    // Always re-render live countdowns so reset times tick down smoothly
    renderUsageSidebar();
    if (isUsageModalOpen()) renderUsageModal();

    const ageMs = now - Number(snap.fetchedAt || 0);
    const anyResetPassed = Object.values(snap.providers || {}).some((p) =>
      (p?.windows || []).some((w) => Number(w?.resetsAt) > 0 && Number(w.resetsAt) <= now && Number(snap.fetchedAt || 0) < Number(w.resetsAt))
    );
    const threshold = fromVisibility ? 30_000 : 60_000;
    if (anyResetPassed || ageMs >= threshold) {
      fetchUsage({ force: true, range: state.usageRange, silent: true });
    }
  };

  usageFreshnessTimer = setInterval(() => checkFreshness({ fromVisibility: false }), 30_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkFreshness({ fromVisibility: true });
  });
}

function renderUsageSidebar() {
  const container = $('sidebar-usage-list');
  if (!container) return;
  const snap = state.usage;
  if (!snap || !snap.providers) {
    container.innerHTML = `<div class="usage-mini-empty">${state.usageLoading ? '실시간 쿼터 불러오는 중...' : '쿼터 정보 대기 중 (클릭하여 조회)'}</div>`;
    container.onclick = () => openUsageModal({ force: true });
    return;
  }
  container.onclick = null;

  const cardsHtml = USAGE_PROVIDERS_META.map((meta) => {
    const p = snap.providers?.[meta.id] || null;
    const windows = Array.isArray(p?.windows) ? p.windows : [];
    const primary = windows[0] || null;
    const badge =
      p?.planType
        ? String(p.planType).toUpperCase()
        : p?.sourceNode
          ? String(p.sourceNode).toUpperCase()
          : '';

    let bodyHtml = '';
    if (p?.available && windows.length > 0) {
      bodyHtml = windows
        .slice(0, 2)
        .map((w) => {
          const pct = Math.max(0, Math.min(100, Number(w.remainingPercent ?? 0)));
          const tone = quotaToneClass(pct);
          const resetRel = w.resetsAt ? fmtResetCountdown(w.resetsAt) : '';
          return `
            <div class="usage-mini-win" title="${esc(`${meta.label} ${w.label}: 잔여 ${pct}%${resetRel ? ` (${resetRel} 리셋)` : ''}`)}">
              <div class="usage-mini-win-row">
                <span class="usage-mini-win-label">${esc(w.label)}</span>
                <span class="usage-mini-win-meta">
                  ${resetRel ? `<span class="usage-mini-reset">${esc(resetRel)}</span>` : ''}
                  <strong class="usage-mini-pct ${tone}">${pct}%</strong>
                </span>
              </div>
              <div class="usage-bar-track usage-bar-thin">
                <div class="usage-bar-fill ${meta.cls} ${tone}" style="width:${pct}%"></div>
              </div>
            </div>
          `;
        })
        .join('');
    } else {
      const reason = p?.error || '조회 불가';
      bodyHtml = `<div class="usage-mini-unavail" title="${esc(reason)}">${esc(reason)}</div>`;
    }

    const headPct = primary ? `${primary.remainingPercent}%` : p?.available ? '—' : '오프라인';
    const headTone = primary ? quotaToneClass(primary.remainingPercent) : 'is-muted';

    return `
      <button type="button" class="usage-mini-card ${meta.cls}" data-open-usage="${esc(meta.id)}" title="${esc(`${meta.label} 상세 사용량 보기`)}">
        <div class="usage-mini-head">
          <span class="usage-mini-brand">
            <img class="usage-brand-icon" src="${esc(meta.icon)}" alt="" width="14" height="14" />
            <span class="usage-mini-name">${esc(meta.label)}</span>
            ${badge ? `<span class="usage-mini-pill">${esc(badge)}</span>` : ''}
          </span>
          <span class="usage-mini-head-pct ${headTone}">${esc(headPct)}</span>
        </div>
        <div class="usage-mini-bars">${bodyHtml}</div>
      </button>
    `;
  }).join('');

  const localTot = snap.local?.totals;
  const footHtml =
    localTot && localTot.turns > 0
      ? `<div class="usage-mini-foot" title="AgentCord 로컬 누적 통계 (${snap.local.range === 'today' ? '오늘' : snap.local.range === '7d' ? '최근 7일' : '전체'})">
           <span>${snap.local.range === 'today' ? '오늘' : snap.local.range === '7d' ? '7일' : '전체'} 로컬</span>
           <strong>${localTot.turns}턴 · ${esc(fmtTokensCompact(localTot.totalTokens))} tok</strong>
         </div>`
      : '';

  container.innerHTML = cardsHtml + footHtml;
  container.querySelectorAll('[data-open-usage]').forEach((el) => {
    el.addEventListener('click', () => openUsageModal({ force: false }));
  });
}

function renderUsageModal() {
  const snap = state.usage;
  const updEl = $('usage-updated-at');
  if (updEl) {
    if (snap?.fetchedAt) {
      updEl.textContent = `마지막 갱신: ${fmtTime(snap.fetchedAt)} · 턴 종료 시 자동 업데이트`;
    } else {
      updEl.textContent = state.usageLoading ? '실시간 쿼터 조회 중...' : '아직 조회된 데이터가 없습니다.';
    }
  }

  document.querySelectorAll('[data-usage-range]').forEach((btn) => {
    const active = btn.dataset.usageRange === state.usageRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const grid = $('usage-quota-grid');
  if (grid) {
    if (!snap || !snap.providers) {
      grid.innerHTML = `<div class="usage-empty-state">${state.usageLoading ? 'Codex · Gemini · Claude 실시간 쿼터를 불러오는 중입니다...' : '새로고침을 눌러 실시간 쿼터를 조회하세요.'}</div>`;
    } else {
      grid.innerHTML = USAGE_PROVIDERS_META.map((meta) => {
        const p = snap.providers?.[meta.id] || null;
        const windows = Array.isArray(p?.windows) ? p.windows : [];
        const badges = [];
        if (p?.planType) badges.push(`<span class="usage-tag is-plan">${esc(String(p.planType).toUpperCase())}</span>`);
        if (p?.sourceNode) badges.push(`<span class="usage-tag">${esc(String(p.sourceNode).toUpperCase())}</span>`);
        if (p?.resetCredits > 0) badges.push(`<span class="usage-tag is-credit">리셋 크레딧 ${p.resetCredits}</span>`);
        if (p?.spendControlReached) badges.push(`<span class="usage-tag is-danger">한도 도달</span>`);

        let content = '';
        if (p?.available && windows.length > 0) {
          content = windows
            .map((w) => {
              const rem = Math.max(0, Math.min(100, Number(w.remainingPercent ?? 0)));
              const used = Math.max(0, Math.min(100, Number(w.usedPercent ?? 100 - rem)));
              const tone = quotaToneClass(rem);
              const resetText = w.resetsAt ? `리셋: ${fmtResetCountdown(w.resetsAt, { withClock: true })}` : '리셋 시각 정보 없음';
              return `
                <div class="usage-win-block">
                  <div class="usage-win-head">
                    <span class="usage-win-label">${esc(w.label)} 한도</span>
                    <span class="usage-win-nums">
                      <strong class="usage-win-rem ${tone}">${rem === 0 ? '소진 (0%)' : `잔여 ${rem}%`}</strong>
                      <small>사용 ${used}%</small>
                    </span>
                  </div>
                  <div class="usage-bar-track">
                    <div class="usage-bar-fill ${meta.cls} ${tone}" style="width:${rem}%"></div>
                  </div>
                  <div class="usage-win-reset">${esc(resetText)}</div>
                </div>
              `;
            })
            .join('');
        } else {
          content = `
            <div class="usage-card-error">
              <strong>실시간 쿼터 조회 불가</strong>
              <span>${esc(p?.error || '연결된 온라인 노드에서 한도를 가져오지 못했습니다.')}</span>
            </div>
          `;
        }

        const subText = p?.email || p?.groupName || meta.sub;
        return `
          <article class="usage-quota-card ${meta.cls}">
            <div class="usage-card-top">
              <div class="usage-card-brand">
                <span class="usage-card-icon-wrap">
                  <img src="${esc(meta.icon)}" alt="" width="18" height="18" />
                </span>
                <div>
                  <div class="usage-card-title">${esc(meta.label)}</div>
                  <div class="usage-card-sub" title="${esc(subText)}">${esc(subText)}</div>
                </div>
              </div>
              <div class="usage-card-badges">${badges.join('')}</div>
            </div>
            <div class="usage-card-windows">${content}</div>
          </article>
        `;
      }).join('');
    }
  }

  const sumEl = $('usage-local-summary');
  const modEl = $('usage-local-models');
  const local = snap?.local;
  if (!local) {
    if (sumEl) sumEl.innerHTML = '';
    if (modEl) modEl.innerHTML = '<div class="usage-empty-state">로컬 통계를 불러오는 중입니다...</div>';
    return;
  }

  const summaryItems = [
    { key: 'total', label: '전체 합계', icon: null, cls: 'provider-all', data: local.totals },
    { key: 'codex', label: 'Codex', icon: '/icons/openai-white.svg', cls: 'provider-codex', data: local.byProvider?.codex },
    { key: 'gemini', label: 'Gemini', icon: '/icons/gemini-color.svg', cls: 'provider-gemini', data: local.byProvider?.gemini },
    { key: 'claude', label: 'Claude', icon: '/icons/claude-color.svg', cls: 'provider-claude', data: local.byProvider?.claude },
  ];

  if (sumEl) {
    sumEl.innerHTML = summaryItems
      .map((item) => {
        const d = item.data || {
          turns: 0,
          totalTokens: 0,
          inputTokens: 0,
          uncachedInputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          effectiveTokens: 0,
          avgDurationMs: 0,
        };
        const cachePct = d.inputTokens > 0 ? Math.min(100, Math.round((d.cachedTokens / d.inputTokens) * 100)) : 0;
        const eff = d.effectiveTokens ?? Math.max(0, (d.totalTokens || 0) - (d.cachedTokens || 0));
        const subMeta =
          d.turns > 0
            ? `${d.turns}턴${eff > 0 && d.cachedTokens > 0 ? ` · 실사용 ${fmtTokensCompact(eff)}` : ''}${cachePct > 0 ? ` · 캐시 ${cachePct}%` : ''}${d.avgDurationMs > 0 ? ` · 평균 ${fmtDuration(d.avgDurationMs)}` : ''}`
            : '실행 기록 없음';
        const tip =
          d.turns > 0
            ? `총 ${Number(d.totalTokens || 0).toLocaleString()} tok (신규 입력 ${Number(d.uncachedInputTokens || 0).toLocaleString()} + 캐시 ${Number(d.cachedTokens || 0).toLocaleString()} + 출력 ${Number(d.outputTokens || 0).toLocaleString()})`
            : '실행 기록 없음';
        return `
          <div class="usage-stat-tile ${item.cls}" title="${esc(tip)}">
            <div class="usage-stat-head">
              ${item.icon ? `<img src="${esc(item.icon)}" alt="" width="13" height="13" />` : ''}
              <span>${esc(item.label)}</span>
            </div>
            <div class="usage-stat-value">${esc(fmtTokensCompact(d.totalTokens))} <small>tok</small></div>
            <div class="usage-stat-sub">${esc(subMeta)}</div>
          </div>
        `;
      })
      .join('');
  }

  if (modEl) {
    const models = Array.isArray(local.byModel) ? local.byModel : [];
    if (models.length === 0) {
      const rLabel = state.usageRange === 'today' ? '오늘' : state.usageRange === '7d' ? '최근 7일' : '전체 기간';
      modEl.innerHTML = `<div class="usage-empty-state">${rLabel} 동안 AgentCord에서 완료된 모델 실행 기록이 없습니다.</div>`;
    } else {
      const maxTok = Math.max(1, ...models.map((m) => Number(m.totalTokens || 0)));
      modEl.innerHTML = models
        .map((m) => {
          const sharePct = Math.max(2, Math.round(((m.totalTokens || 0) / maxTok) * 100));
          const pCls = m.provider === 'claude' ? 'provider-claude' : m.provider === 'gemini' ? 'provider-gemini' : 'provider-codex';
          const cachePct = m.inputTokens > 0 ? Math.min(100, Math.round((m.cachedTokens / m.inputTokens) * 100)) : 0;
          const eff = m.effectiveTokens ?? Math.max(0, (m.totalTokens || 0) - (m.cachedTokens || 0));
          const rowTip = `총 ${Number(m.totalTokens || 0).toLocaleString()} tok · 실사용 ${Number(eff || 0).toLocaleString()} (신규 입력 ${Number(m.uncachedInputTokens || 0).toLocaleString()} + 출력 ${Number(m.outputTokens || 0).toLocaleString()}) · 캐시 ${Number(m.cachedTokens || 0).toLocaleString()}`;
          return `
            <div class="usage-model-row" title="${esc(rowTip)}">
              <div class="usage-model-main">
                <div class="usage-model-title">
                  ${renderMiniBrandIconHtml(m.model)}
                  <span class="usage-model-name">${esc(modelDisplayLabel(m.model))}</span>
                  <span class="usage-tag">${esc(m.provider.toUpperCase())}</span>
                </div>
                <div class="usage-model-metrics">
                  <strong>${esc(fmtTokensCompact(m.totalTokens))} tok</strong>
                  <span>${m.turns}턴</span>
                  ${eff > 0 && m.cachedTokens > 0 ? `<span>실사용 ${esc(fmtTokensCompact(eff))}</span>` : ''}
                  ${cachePct > 0 ? `<span>캐시 ${cachePct}%</span>` : ''}
                  ${m.avgDurationMs > 0 ? `<span>평균 ${esc(fmtDuration(m.avgDurationMs))}</span>` : ''}
                </div>
              </div>
              <div class="usage-bar-track usage-bar-thin">
                <div class="usage-bar-fill ${pCls}" style="width:${sharePct}%"></div>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }
}

function openUsageModal({ force = false } = {}) {
  openModal('modal-usage');
  renderUsageModal();
  const stale = !state.usage?.fetchedAt || Date.now() - state.usage.fetchedAt > 30_000;
  if (force || stale || state.usage?.range !== state.usageRange) {
    fetchUsage({ force, range: state.usageRange });
  }
}

let handoffSourceChannelId = null;
let handoffDestMode = 'new';
let handoffLastStats = null;

function populateHandoffModels(nodeId, preferredModel = null) {
  const catalog = getCatalogForNode(nodeId);
  const sel = $('handoff-model');
  if (!sel) return;
  const opts = catalog.map((m) => {
    const providerTag = m.provider === 'antigravity' ? 'AGY' : 'CODEX';
    return `<option value="${esc(m.id)}">${esc(m.displayName || m.id)} (${providerTag})</option>`;
  });
  if (preferredModel && !catalog.some((m) => m.id === preferredModel)) {
    opts.unshift(`<option value="${esc(preferredModel)}">${esc(preferredModel)}</option>`);
  }
  sel.innerHTML = opts.join('');
  if (preferredModel) sel.value = preferredModel;
}

function setHandoffDestMode(mode) {
  handoffDestMode = mode === 'existing' ? 'existing' : 'new';
  document.querySelectorAll('[data-handoff-dest]').forEach((b) => {
    b.classList.toggle('active', b.dataset.handoffDest === handoffDestMode);
  });
  $('handoff-new-fields')?.classList.toggle('hidden', handoffDestMode !== 'new');
  $('handoff-existing-fields')?.classList.toggle('hidden', handoffDestMode !== 'existing');
}

function updateHandoffSubmitLabel() {
  const btn = $('btn-handoff-submit');
  if (!btn) return;
  const autoStart = Boolean($('handoff-autostart')?.checked);
  const hasSummary = Boolean($('handoff-summary')?.value.trim());
  if (autoStart) {
    btn.textContent = hasSummary ? '🚀 인계 후 바로 이어서 실행' : '🚀 압축 인계 + 바로 실행';
  } else {
    btn.textContent = hasSummary ? '📦 편집된 컨텍스트 인계' : '📦 압축 후 타 세션으로 인계';
  }
}

function openHandoffModal(sourceCh = getActiveChannel()) {
  if (!sourceCh) return toast('먼저 원본 채널을 선택해 주세요.', true);
  handoffSourceChannelId = sourceCh.id;
  handoffLastStats = null;

  syncNodeSelectOptions();
  $('handoff-source-sub').textContent = `원본: #${sourceCh.name} (${sourceCh.nodeId.toUpperCase()} · ${sourceCh.model} · ${sourceCh.cwd})`;
  $('handoff-new-name').value = `${sourceCh.name}-handoff`;
  $('handoff-node').value = sourceCh.nodeId;
  $('handoff-cwd').value = sourceCh.cwd || '';
  $('handoff-effort').value = sourceCh.effort || 'medium';
  $('handoff-autogoal').value = 'inherit';
  $('handoff-mode').value = 'ai';
  $('handoff-instructions').value = '';
  $('handoff-summary').value = '';
  $('handoff-autostart').checked = false;
  const pill = $('handoff-stats-pill');
  pill.textContent = '';
  pill.classList.add('hidden');
  populateHandoffModels(sourceCh.nodeId, sourceCh.model);

  const others = state.channels.filter((c) => c.id !== sourceCh.id);
  const targetSel = $('handoff-target-channel');
  if (others.length > 0) {
    targetSel.innerHTML = others
      .map((c) => `<option value="${esc(c.id)}">#${esc(c.name)} (${esc(c.nodeId.toUpperCase())} · ${esc(modelShortLabel(c.model))})</option>`)
      .join('');
    targetSel.disabled = false;
  } else {
    targetSel.innerHTML = '<option value="">(선택 가능한 다른 채널 없음 — 새 채널로 인계하세요)</option>';
    targetSel.disabled = true;
  }

  setHandoffDestMode('new');
  updateHandoffSubmitLabel();
  openModal('modal-handoff');
  setTimeout(() => $('handoff-new-name').focus(), 20);
}

let cachedMcpSnippets = null;
let activeMcpClientTab = 'claudeDesktop';

function renderMcpSnippetTab() {
  document.querySelectorAll('[data-mcp-client]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mcpClient === activeMcpClientTab);
  });
  const box = $('setup-mcp-snippet');
  if (!box) return;
  box.textContent = cachedMcpSnippets?.[activeMcpClientTab] || '스니펫을 불러오지 못했습니다.';
}

function isRemoteModalOpen() {
  const dlg = $('modal-remote');
  return Boolean(dlg && !dlg.classList.contains('hidden'));
}

async function refreshRemoteSetupInfo() {
  try {
    const info = await api('/api/remote-setup');
    $('setup-ui-url').textContent = info.tailscaleUiUrl;
    $('setup-win-cmd').textContent = info.windowsCommand;
    $('setup-linux-cmd').textContent = info.linuxCommand;
    const pubInput = $('setup-public-base-url');
    if (pubInput && document.activeElement !== pubInput) {
      pubInput.value = info.publicBaseUrl ?? state.config?.publicBaseUrl ?? '';
    }
    cachedMcpSnippets = info.mcpSnippets || null;
    renderMcpSnippetTab();
  } catch (err) {
    $('setup-ui-url').textContent = `불러오기 실패: ${err.message}`;
    if ($('setup-mcp-snippet')) $('setup-mcp-snippet').textContent = `불러오기 실패: ${err.message}`;
  }
}

function renderRemoteNodeCards() {
  const container = $('remote-node-cards');
  if (!container) return;
  container.innerHTML = state.nodes
    .map((n) => {
      const curOs = resolveNodeOs(n);
      const tagsText = Array.isArray(n.tags) ? n.tags.join(', ') : '';
      const metaText = formatNodeMetaText(n.meta);
      return `
      <form class="remote-node-card" data-node-form="${esc(n.id)}">
        <div class="remote-node-head">
          <span>${osIcon(n)} · ${esc(n.label || n.id)} · <em class="remote-node-status" data-node-status="${esc(n.id)}">${esc(n.status)}</em></span>
          <span class="node-pill ${nodeClass(n)}">${esc(n.id)} · ${esc(n.transport)}</span>
        </div>
        <div class="remote-node-grid-2">
          <label class="field"><span>표시 이름</span><input name="label" value="${esc(n.label || n.id)}" /></label>
          <label class="field"><span>약어 (Short)</span><input name="short" maxlength="8" value="${esc(n.short || n.id.slice(0, 4).toUpperCase())}" /></label>
        </div>
        <label class="field">
          <span>OS</span>
          <select name="os">
            <option value="macos" ${curOs === 'macos' ? 'selected' : ''}>macos</option>
            <option value="windows" ${curOs === 'windows' ? 'selected' : ''}>windows</option>
            <option value="linux" ${curOs === 'linux' ? 'selected' : ''}>linux</option>
          </select>
        </label>
        ${
          n.transport === 'ws'
            ? `<div class="remote-node-grid-2">
                 <label class="field"><span>Tailscale / LAN IP</span><input name="host" placeholder="예: 100.64.0.20" value="${esc(n.host || '')}" /></label>
                 <label class="field"><span>Port</span><input name="port" type="number" min="1" max="65535" value="${esc(n.port || 4871)}" /></label>
               </div>
               <label class="handoff-autostart-row"><input type="checkbox" name="enabled" ${n.enabled ? 'checked' : ''} /><span>원격 노드 활성화</span></label>`
            : `<label class="field"><span>Codex Binary</span><input name="codexBin" value="${esc(n.codexBin || '')}" /></label>
               <label class="field"><span>Antigravity (agy) Binary</span><input name="agyBin" value="${esc(n.agyBin || '')}" /></label>`
        }
        <label class="field"><span>기본 작업 경로</span><input name="defaultCwd" value="${esc(n.defaultCwd || '')}" /></label>
        <label class="field"><span>태그 (쉼표 구분)</span><input name="tags" placeholder="예: gpu, build" value="${esc(tagsText)}" /></label>
        <label class="field"><span>메타데이터 (key=value)</span><textarea name="meta" rows="2" class="remote-node-meta-input" placeholder="region=ap-northeast">${esc(metaText)}</textarea></label>
        <div class="remote-node-actions">
          ${
            n.transport === 'ws'
              ? `<button type="button" class="btn btn-secondary btn-sm" data-copy-node-setup="${esc(n.id)}">설치 명령 복사</button>
                 <button type="button" class="btn btn-ghost-danger btn-sm" data-delete-node="${esc(n.id)}">삭제</button>`
              : ''
          }
          <button type="submit" class="btn btn-primary btn-sm">저장 &amp; 재연결</button>
        </div>
      </form>
    `;
    })
    .join('');

  container.querySelectorAll('[data-copy-node-setup]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nodeId = btn.dataset.copyNodeSetup;
      try {
        const info = await api(`/api/remote-setup?nodeId=${encodeURIComponent(nodeId)}`);
        const cmd = info.command || (info.os === 'windows' ? info.windowsCommand : info.linuxCommand);
        await copyText(cmd, `${nodeId.toUpperCase()} 설치 명령을 클립보드에 복사했습니다.`);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  container.querySelectorAll('[data-delete-node]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nodeId = btn.dataset.deleteNode;
      if (!confirm(`원격 노드 "${nodeId}"를 삭제하시겠습니까?`)) return;
      try {
        await api(`/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' });
        state.nodes = state.nodes.filter((x) => x.id !== nodeId);
        if (state.activeNodeFilter === nodeId) state.activeNodeFilter = 'all';
        syncNodeSelectOptions();
        renderRail();
        renderChannelSidebar();
        renderMemberSidebar();
        renderRemoteNodeCards();
        toast(`${nodeId.toUpperCase()} 노드를 삭제했습니다.`);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  container.querySelectorAll('[data-node-form]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nodeId = form.dataset.nodeForm;
      const fd = new FormData(form);
      const patch = {};
      for (const [k, v] of fd.entries()) {
        if (k === 'enabled') continue;
        if (k === 'port') {
          patch.port = Number(v);
        } else if (k === 'tags') {
          patch.tags = String(v)
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
        } else if (k === 'meta') {
          patch.meta = parseNodeMetaText(String(v));
        } else {
          patch[k] = String(v).trim();
        }
      }
      const enabledInput = form.querySelector('input[name="enabled"]');
      if (enabledInput) {
        patch.enabled = enabledInput.checked || Boolean(patch.host && !getNode(nodeId)?.host);
      }
      try {
        const res = await api(`/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'PATCH', body: patch });
        if (res?.node) {
          const idx = state.nodes.findIndex((x) => x.id === nodeId);
          if (idx >= 0) state.nodes[idx] = { ...state.nodes[idx], ...res.node };
          syncNodeSelectOptions();
          renderRail();
          renderMemberSidebar();
          renderHeaderAndInspector();
        }
        await api(`/api/nodes/${encodeURIComponent(nodeId)}/reconnect`, { method: 'POST', body: {} });
        toast(`${nodeId.toUpperCase()} 노드 설정을 저장하고 재연결했습니다.`);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

async function openRemoteModal() {
  openModal('modal-remote');
  renderRemoteNodeCards();
  await refreshRemoteSetupInfo();
}

// --- Event Listeners ---
function bindEvents() {
  document.querySelector('[data-node-filter="all"]').addEventListener('click', () => {
    state.activeNodeFilter = 'all';
    renderAll();
  });

  $('channel-filter').addEventListener('input', (e) => {
    state.channelFilter = e.target.value;
    renderChannelSidebar();
  });

  $('msg-search-input').addEventListener('input', (e) => {
    state.messageSearch = e.target.value;
    renderMessages({ forceScrollBottom: false });
  });

  $('btn-new-channel').addEventListener('click', openNewChannelModal);
  $('btn-import-codex')?.addEventListener('click', openImportCodexModal);
  $('btn-rail-new').addEventListener('click', openNewChannelModal);
  $('import-codex-node')?.addEventListener('change', () => loadImportCodexThreads({ reset: true }));
  $('import-codex-search')?.addEventListener('input', () => renderImportCodexList());
  $('btn-import-codex-refresh')?.addEventListener('click', () => loadImportCodexThreads({ reset: true }));
  $('btn-import-codex-more')?.addEventListener('click', () => {
    if (importCodexState.nextCursor) loadImportCodexThreads({ reset: false, cursor: importCodexState.nextCursor });
  });
  document.querySelectorAll('[data-import-dest]').forEach((btn) => {
    btn.addEventListener('click', () => setImportCodexDest(btn.dataset.importDest));
  });
  $('btn-rail-remote').addEventListener('click', openRemoteModal);
  $('btn-open-remote').addEventListener('click', openRemoteModal);

  function readNotifyFormPayload() {
    const tokenVal = ($('notify-token')?.value || '').trim();
    const payload = {
      enabled: Boolean($('notify-enabled')?.checked),
      provider: $('notify-provider')?.value || 'ntfy',
      url: ($('notify-url')?.value || '').trim(),
      events: {
        handoff: Boolean($('notify-ev-handoff')?.checked),
        done: Boolean($('notify-ev-done')?.checked),
        error: Boolean($('notify-ev-error')?.checked),
        reply: Boolean($('notify-ev-reply')?.checked),
      },
    };
    if (tokenVal) payload.token = tokenVal;
    return payload;
  }

  function openNotifyModal() {
    const n = state.config?.notifications || {};
    if ($('notify-enabled')) $('notify-enabled').checked = Boolean(n.enabled);
    if ($('notify-provider')) $('notify-provider').value = n.provider || 'ntfy';
    if ($('notify-url')) $('notify-url').value = n.url || '';
    if ($('notify-token')) {
      $('notify-token').value = '';
      $('notify-token').placeholder = n.hasToken ? '토큰 저장됨 (변경할 때만 입력)' : '공개 ntfy.sh 랜덤 토픽이면 비워두세요';
    }
    const ev = n.events || {};
    if ($('notify-ev-handoff')) $('notify-ev-handoff').checked = ev.handoff !== false;
    if ($('notify-ev-done')) $('notify-ev-done').checked = ev.done !== false;
    if ($('notify-ev-error')) $('notify-ev-error').checked = ev.error !== false;
    if ($('notify-ev-reply')) $('notify-ev-reply').checked = Boolean(ev.reply);
    openModal('modal-notifications');
  }

  $('btn-rail-notify')?.addEventListener('click', openNotifyModal);
  $('btn-notify-gen-topic')?.addEventListener('click', () => {
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
    if ($('notify-provider')) $('notify-provider').value = 'ntfy';
    if ($('notify-url')) $('notify-url').value = `https://ntfy.sh/agentcord-${rand}`;
    if ($('notify-enabled')) $('notify-enabled').checked = true;
    toast(`랜덤 토픽 생성됨: agentcord-${rand}`);
  });
  $('btn-notify-test')?.addEventListener('click', async () => {
    const payload = readNotifyFormPayload();
    if (!payload.url) {
      toast('먼저 ntfy 토픽 또는 URL을 입력해 주세요.', true);
      return;
    }
    try {
      await api('/api/notifications/test', { method: 'POST', body: { notifications: payload } });
      toast('테스트 알림을 보냈습니다! 기기를 확인해 보세요.');
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('notify-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/config', { method: 'PATCH', body: { notifications: readNotifyFormPayload() } });
      if (res?.config) state.config = { ...(state.config || {}), ...res.config };
      closeModals();
      toast('푸시 알림 설정을 저장했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('hub-config-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const publicBaseUrl = ($('setup-public-base-url')?.value || '').trim();
    try {
      const res = await api('/api/config', { method: 'PATCH', body: { publicBaseUrl } });
      if (res?.config) state.config = { ...(state.config || {}), ...res.config };
      await refreshRemoteSetupInfo();
      toast(publicBaseUrl ? `Public Base URL 저장됨: ${publicBaseUrl}` : 'Public Base URL을 초기화했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('add-node-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const id = String(fd.get('id') || '').trim().toLowerCase();
    const label = String(fd.get('label') || '').trim();
    const short = String(fd.get('short') || '').trim();
    const os = String(fd.get('os') || 'linux').trim();
    const host = String(fd.get('host') || '').trim();
    const port = Number(fd.get('port') || 4871);
    const defaultCwd = String(fd.get('defaultCwd') || '').trim();
    const tags = String(fd.get('tags') || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const meta = parseNodeMetaText(String(fd.get('meta') || ''));

    try {
      const res = await api('/api/nodes', {
        method: 'POST',
        body: {
          id,
          label: label || id,
          short: short || undefined,
          os,
          host,
          port,
          defaultCwd: defaultCwd || undefined,
          enabled: Boolean(host),
          tags,
          meta,
        },
      });
      if (res?.node) {
        const idx = state.nodes.findIndex((x) => x.id === res.node.id);
        if (idx >= 0) state.nodes[idx] = res.node;
        else state.nodes.push(res.node);
        syncNodeSelectOptions();
        renderRail();
        renderChannelSidebar();
        renderMemberSidebar();
        renderRemoteNodeCards();
      }
      form.reset();
      const portInput = $('add-node-port');
      if (portInput) portInput.value = '4871';
      const details = $('add-node-details');
      if (details) details.open = false;
      toast(`원격 노드 "${id}"를 추가했습니다.`);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('modal-backdrop').addEventListener('click', closeModals);
  $('drawer-scrim').addEventListener('click', closeDrawers);
  document.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModals));

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key === '.') {
      e.preventDefault();
      toggleZenMode();
      return;
    }
    if (
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !state.readerMsgId &&
      !$('switcher').open &&
      panel.hidden
    ) {
      e.preventDefault();
      navigateThread(e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (e.key === 'Escape') {
      if (isLightboxOpen()) {
        closeLightbox();
        return;
      }
      closeModals();
      if (state.modelPopoverOpen) {
        state.modelPopoverOpen = false;
        renderModelPopover();
      }
      if (state.readingPopoverOpen) {
        state.readingPopoverOpen = false;
        renderReadingPopover();
      }
      if (state.templatesPopoverOpen) {
        state.templatesPopoverOpen = false;
        renderTemplatesPopover();
      }
    }
  });

  // Reading Preferences Popover + Controls + Zen + Reader Modal Tools
  $('btn-reading-prefs').addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
    if (state.modelPopoverOpen) {
      state.modelPopoverOpen = false;
      renderModelPopover();
    }
    state.readingPopoverOpen = !state.readingPopoverOpen;
    renderReadingPopover();
  });
  $('reading-popover').addEventListener('click', (e) => e.stopPropagation());
  $('btn-zen-mode').addEventListener('click', () => toggleZenMode());

  document.querySelectorAll('[data-read-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      localStorage.readTheme = btn.dataset.readTheme;
      applyReadingPreferences();
      toast(`읽기 테마 → ${READ_THEME_LABELS[btn.dataset.readTheme] || btn.dataset.readTheme}`);
    });
  });
  document.querySelectorAll('[data-read-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      localStorage.readSize = btn.dataset.readSize;
      state.readerFontPx = READ_SIZE_PX[btn.dataset.readSize];
      applyReadingPreferences();
    });
  });
  document.querySelectorAll('[data-read-width]').forEach((btn) => {
    btn.addEventListener('click', () => {
      localStorage.readWidth = btn.dataset.readWidth;
      applyReadingPreferences();
    });
  });
  $('toggle-read-fx').addEventListener('change', (e) => {
    localStorage.readFx = String(e.target.checked);
    applyReadingPreferences();
  });
  $('toggle-code-lines').addEventListener('change', (e) => {
    localStorage.readCodeLines = String(e.target.checked);
    state.codeLineOverrides.clear();
    state.channelDomCache.clear();
    applyReadingPreferences();
  });
  $('toggle-group-acts').addEventListener('change', (e) => {
    localStorage.readGroupActivities = String(e.target.checked);
    state.channelDomCache.clear();
    applyReadingPreferences();
    renderMessages({ forceScrollBottom: false });
  });
  $('btn-reading-reset').addEventListener('click', () => {
    localStorage.readTheme = 'warm';
    localStorage.readSize = 'md';
    localStorage.readWidth = 'comfort';
    localStorage.readFx = 'true';
    localStorage.readCodeLines = 'false';
    localStorage.readGroupActivities = 'true';
    state.codeLineOverrides.clear();
    state.channelDomCache.clear();
    state.readerFontPx = READ_SIZE_PX.md;
    applyReadingPreferences();
    renderMessages({ forceScrollBottom: false });
    toast('읽기 설정을 추천 기본값으로 되돌렸습니다.');
  });

  $('btn-nav-prev').addEventListener('click', () => navigateThread(-1));
  $('btn-nav-next').addEventListener('click', () => navigateThread(1));

  $('btn-reader-dec').addEventListener('click', () => applyReaderFontSize((state.readerFontPx ?? 15) - 1));
  $('btn-reader-inc').addEventListener('click', () => applyReaderFontSize((state.readerFontPx ?? 15) + 1));
  $('btn-reader-toc').addEventListener('click', () => {
    const pane = $('reader-toc-pane');
    if (window.innerWidth <= 760) {
      state.readerTocVisible = !state.readerTocVisible;
      pane.classList.toggle('mobile-collapsed', !state.readerTocVisible);
    } else {
      const hidden = pane.classList.toggle('hidden');
      $('reader-shell').classList.toggle('has-toc', !hidden);
    }
  });
  $('btn-reader-copy').addEventListener('click', () => {
    const msg = historyList().find((m) => m.id === state.readerMsgId);
    if (!msg) return;
    copyText(msg.content || '').then((ok) => {
      if (!ok) return;
      flashCopiedButton($('btn-reader-copy'), '복사');
      toast('마크다운 원문을 복사했습니다.');
    });
  });
  $('reader-scroll').addEventListener('scroll', updateReaderTocActive);

  // Full-screen Image Lightbox listeners
  $('btn-lightbox-close').addEventListener('click', closeLightbox);
  $('btn-lightbox-copy').addEventListener('click', () => {
    if (!activeLightboxRawTarget) return;
    copyText(activeLightboxRawTarget).then((ok) => {
      if (!ok) return;
      flashCopiedButton($('btn-lightbox-copy'), '경로 복사');
      toast('경로/URL을 복사했습니다.');
    });
  });
  $('lightbox-overlay').addEventListener('click', (e) => {
    if (e.target === $('lightbox-overlay')) closeLightbox();
  });
  $('lightbox-stage').addEventListener('click', (e) => {
    if (e.target === $('lightbox-stage')) closeLightbox();
  });
  $('lightbox-img').addEventListener('click', (e) => {
    e.stopPropagation();
    $('lightbox-stage').classList.toggle('is-zoomed');
  });

  // Model Picker Popover toggle + outside click dismiss
  $('btn-model-picker').addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
    if (state.readingPopoverOpen) {
      state.readingPopoverOpen = false;
      renderReadingPopover();
    }
    state.modelPopoverOpen = !state.modelPopoverOpen;
    renderModelPopover();
  });
  $('btn-ins-edit-models').addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
    state.modelPopoverOpen = true;
    renderModelPopover();
  });
  $('model-popover').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    if (state.modelPopoverOpen) {
      state.modelPopoverOpen = false;
      renderModelPopover();
    }
    if (state.readingPopoverOpen) {
      state.readingPopoverOpen = false;
      renderReadingPopover();
    }
    if (state.templatesPopoverOpen) {
      state.templatesPopoverOpen = false;
      renderTemplatesPopover();
    }
  });

  // Prompt Templates Popover
  $('btn-templates-pop')?.addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
    if (state.modelPopoverOpen) {
      state.modelPopoverOpen = false;
      renderModelPopover();
    }
    if (state.readingPopoverOpen) {
      state.readingPopoverOpen = false;
      renderReadingPopover();
    }
    state.templatesPopoverOpen = !state.templatesPopoverOpen;
    if (!state.templatesPopoverOpen) closeTemplateEditor();
    renderTemplatesPopover();
  });
  $('templates-popover')?.addEventListener('click', (e) => e.stopPropagation());
  $('btn-tpl-close')?.addEventListener('click', () => {
    state.templatesPopoverOpen = false;
    closeTemplateEditor();
    renderTemplatesPopover();
  });
  document.querySelectorAll('[data-tpl-scope]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.templatesScope = tab.dataset.tplScope === 'global' ? 'global' : 'channel';
      renderTemplatesPopover();
    });
  });
  $('btn-tpl-new')?.addEventListener('click', () => {
    openTemplateEditor({ scope: state.templatesScope });
  });
  $('btn-tpl-save-current')?.addEventListener('click', () => {
    const cur = $('composer-input')?.value.trim() || '';
    if (!cur) {
      toast('입력창에 저장할 내용이 없습니다. 먼저 입력하거나 + 새 템플릿을 누르세요.');
      openTemplateEditor({ scope: state.templatesScope });
      return;
    }
    const autoTitle = cur.split(/\r?\n/)[0].slice(0, 36);
    openTemplateEditor({ title: autoTitle, body: cur, scope: state.templatesScope });
  });
  $('btn-tpl-cancel')?.addEventListener('click', () => closeTemplateEditor());
  $('btn-tpl-save')?.addEventListener('click', () => {
    const title = $('tpl-edit-title')?.value.trim() || '';
    const body = $('tpl-edit-body')?.value.trim() || '';
    const scope = $('tpl-edit-scope')?.value === 'global' ? 'global' : 'channel';
    const editId = $('tpl-edit-id')?.value.trim() || '';
    if (!title || !body) {
      toast('템플릿 제목과 내용을 모두 입력해 주세요.', true);
      return;
    }
    const ch = getActiveChannel();
    const list = loadPromptTemplates();
    const record = {
      id: editId || `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title: title.slice(0, 60),
      body,
      scope,
      channelId: scope === 'channel' ? ch?.id || null : null,
      updatedAt: Date.now(),
    };
    const next = editId ? list.map((x) => (x.id === editId ? record : x)) : [record, ...list];
    savePromptTemplates(next);
    state.templatesScope = scope;
    closeTemplateEditor();
    renderTemplatesPopover();
    toast(editId ? '템플릿을 수정했습니다.' : '새 템플릿을 저장했습니다.');
  });

  // Popover provider tabs, presets & custom model add
  document.querySelectorAll('[data-provider-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.providerTab = tab.dataset.providerTab;
      renderModelPopover();
    });
  });

  document.querySelectorAll('[data-mcp-client]').forEach((tab) => {
    tab.addEventListener('click', () => {
      activeMcpClientTab = tab.dataset.mcpClient || 'claudeDesktop';
      renderMcpSnippetTab();
    });
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ch = getActiveChannel();
      if (!ch) return;
      setChannelModels(ch, resolvePresetModels(ch.nodeId, btn.dataset.preset, ch));
    });
  });

  const addCustomModel = () => {
    const ch = getActiveChannel();
    const val = $('popover-custom-model').value.trim();
    if (!ch || !val) return;
    $('popover-custom-model').value = '';
    setChannelModels(ch, [...getChannelModels(ch), val]);
  };
  $('btn-add-custom-model').addEventListener('click', addCustomModel);
  $('popover-custom-model').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCustomModel();
    }
  });

  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = $(btn.dataset.copyTarget)?.textContent || '';
      copyText(text, '클립보드에 복사했습니다.');
    });
  });

  $('ins-thread-id').addEventListener('click', () => {
    const v = $('ins-thread-id').dataset.copyVal;
    if (v) copyText(v, 'Thread ID를 복사했습니다.');
  });

  $('btn-toggle-members').addEventListener('click', () => {
    if (state.zenMode && window.innerWidth > 760) {
      state.zenMode = false;
      localStorage.zenMode = 'false';
      state.membersVisible = true;
      if (window.innerWidth > 1080) localStorage.membersVisible = 'true';
      applyReadingPreferences();
    } else {
      state.membersVisible = !state.membersVisible;
      if (window.innerWidth > 1080) {
        localStorage.membersVisible = String(state.membersVisible);
      }
    }
    $('app').classList.toggle('members-collapsed', !state.membersVisible);
    $('btn-toggle-members').classList.toggle('active', state.membersVisible);
    updateDrawerScrim();
    renderMemberSidebar();
    scheduleProgressUpdate();
  });

  $('btn-mobile-channels').addEventListener('click', () => {
    $('app').classList.toggle('mobile-drawer-open');
    updateDrawerScrim();
  });

  const msgScrollEl = $('message-scroll');
  const endTouchScroll = () => {
    state.userTouchScrolling = false;
    state.touchStartY = null;
    if (performance.now() >= state.userScrollUnlockUntil && isNearBottom(msgScrollEl, 16)) {
      state.stickToBottom = true;
    }
    updateJumpBottomButton();
  };
  msgScrollEl.addEventListener(
    'touchstart',
    (e) => {
      state.userTouchScrolling = true;
      state.touchStartY = e.touches?.[0]?.clientY ?? null;
    },
    { passive: true }
  );
  msgScrollEl.addEventListener(
    'touchmove',
    (e) => {
      const curY = e.touches?.[0]?.clientY;
      if (state.touchStartY != null && curY != null && curY - state.touchStartY > 4) {
        // Finger moving down = scrolling page up to read earlier content -> pin immediately
        unlockBottomFollow({ graceMs: 700 });
      }
    },
    { passive: true }
  );
  msgScrollEl.addEventListener('touchend', endTouchScroll, { passive: true });
  msgScrollEl.addEventListener('touchcancel', endTouchScroll, { passive: true });
  msgScrollEl.addEventListener(
    'wheel',
    (e) => {
      if (e.deltaY < 0) {
        unlockBottomFollow({ graceMs: 500 });
      }
    },
    { passive: true }
  );
  msgScrollEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.offsetX >= msgScrollEl.clientWidth - 20) {
      state.userScrollbarDragging = true;
      unlockBottomFollow({ graceMs: 500 });
    }
  });
  const endScrollbarDrag = () => {
    if (!state.userScrollbarDragging) return;
    state.userScrollbarDragging = false;
    if (performance.now() >= state.userScrollUnlockUntil && isNearBottom(msgScrollEl, 16)) {
      state.stickToBottom = true;
    }
    updateJumpBottomButton();
  };
  window.addEventListener('pointerup', endScrollbarDrag);
  window.addEventListener('pointercancel', endScrollbarDrag);
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
    if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') {
      unlockBottomFollow({ graceMs: 450 });
    }
  });
  msgScrollEl.addEventListener(
    'scroll',
    () => {
      const curTop = msgScrollEl.scrollTop;
      const curHeight = msgScrollEl.scrollHeight;
      const distFromBottom = curHeight - curTop - msgScrollEl.clientHeight;
      const now = performance.now();
      const isProgrammatic = now < state.programmaticScrollUntil;

      // Auto-scroll only ever moves downward, so ANY upward scrollTop movement is always the user!
      if (curTop < state.lastScrollTop - 1) {
        unlockBottomFollow({ graceMs: 450 });
      } else if (
        !isProgrammatic &&
        !state.userTouchScrolling &&
        !state.userScrollbarDragging &&
        now >= state.userScrollUnlockUntil &&
        curTop >= state.lastScrollTop &&
        distFromBottom <= 16
      ) {
        state.stickToBottom = true;
        $('btn-jump-bottom')?.classList.add('hidden');
      } else if (!state.stickToBottom) {
        updateJumpBottomButton();
      }
      state.lastScrollTop = curTop;
      state.lastScrollHeight = curHeight;
      scheduleProgressUpdate();
    },
    { passive: true }
  );

  if (typeof ResizeObserver !== 'undefined') {
    const listResizeObserver = new ResizeObserver(() => {
      if (
        state.stickToBottom &&
        !state.userTouchScrolling &&
        !state.userScrollbarDragging &&
        performance.now() >= state.userScrollUnlockUntil
      ) {
        scrollChatToBottom(msgScrollEl);
      } else if (!state.stickToBottom) {
        updateJumpBottomButton();
      }
    });
    listResizeObserver.observe($('message-list'));
  }

  $('btn-jump-bottom').addEventListener('click', () => {
    scrollChatToBottom($('message-scroll'), { force: true });
  });
  $('btn-load-older').addEventListener('click', loadOlderMessages);

  const exportPop = $('export-popover');
  $('btn-export-md').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!exportPop) {
      const ch = getActiveChannel();
      if (ch) window.open(`/api/channels/${encodeURIComponent(ch.id)}/export`, '_blank');
      return;
    }
    exportPop.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (exportPop && !exportPop.classList.contains('hidden') && !e.target.closest('.export-anchor')) {
      exportPop.classList.add('hidden');
    }
  });
  document.querySelectorAll('[data-export-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ch = getActiveChannel();
      exportPop?.classList.add('hidden');
      if (!ch) return;
      const fmt = btn.dataset.exportFmt;
      if (fmt === 'json') {
        window.open(`/api/channels/${encodeURIComponent(ch.id)}/export?format=json&download=1`, '_blank');
      } else if (fmt === 'json-pins') {
        window.open(`/api/channels/${encodeURIComponent(ch.id)}/export?format=json&pinnedOnly=1&download=1`, '_blank');
      } else {
        window.open(`/api/channels/${encodeURIComponent(ch.id)}/export?format=md`, '_blank');
      }
    });
  });

  // Share / QR Invite Modal
  const populateShareBasePresets = () => {
    const presetSel = $('share-base-preset');
    const urlInput = $('share-base-url');
    if (!presetSel || !urlInput) return;
    const options = [];
    const pub = String(state.config?.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (pub) options.push({ label: `Public Base URL (${pub})`, value: pub });
    const tsIp = String(state.config?.tailscaleIp || '').trim();
    const port = state.config?.port || location.port || '4870';
    if (tsIp && tsIp !== '127.0.0.1') {
      const tsUrl = `http://${tsIp}:${port}`;
      if (!options.some((o) => o.value === tsUrl)) {
        options.push({ label: `Tailscale (${tsUrl})`, value: tsUrl });
      }
    }
    const origin = location.origin.replace(/\/+$/, '');
    if (!options.some((o) => o.value === origin)) {
      options.push({ label: `현재 주소 (${origin})`, value: origin });
    }
    presetSel.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if (options.length) {
      presetSel.value = options[0].value;
      urlInput.value = options[0].value;
    }
  };

  const renderShareInviteList = async () => {
    const listEl = $('share-invite-list');
    if (!listEl) return;
    listEl.innerHTML = '<div class="codex-import-empty">불러오는 중...</div>';
    try {
      const baseUrl = $('share-base-url')?.value.trim() || '';
      const qs = new URLSearchParams();
      if (baseUrl) qs.set('baseUrl', baseUrl);
      const res = await api(`/api/invites${qs.toString() ? `?${qs.toString()}` : ''}`);
      const invites = res?.invites || [];
      if (!invites.length) {
        listEl.innerHTML = '<div class="codex-import-empty">생성된 활성 초대가 없습니다.</div>';
        return;
      }
      listEl.innerHTML = invites
        .map((inv) => {
          const scopeTag = inv.scope === 'hub' ? '전체 허브' : `#${inv.channelName || inv.channelSlug || 'channel'}`;
          const roleTag = inv.role === 'viewer' ? 'Viewer' : inv.role === 'admin' ? 'Admin' : 'Member';
          const expStr = inv.expiresAt ? new Date(inv.expiresAt).toLocaleString('ko-KR', { hour12: false }) : '무제한';
          const usesStr = inv.maxUses ? `${inv.useCount}/${inv.maxUses}회` : `${inv.useCount}회`;
          return `
            <div class="share-invite-row" data-invite-id="${esc(inv.id)}">
              <div class="share-invite-info">
                <div class="share-invite-badges">
                  <span class="badge-chip">${esc(scopeTag)}</span>
                  <span class="badge-chip">${esc(roleTag)}</span>
                  <span class="share-invite-meta">사용 ${esc(usesStr)} · 만료 ${esc(expStr)}</span>
                </div>
                <div class="share-invite-url">${esc(inv.joinUrl)}</div>
              </div>
              <div class="share-invite-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-invite-show-qr="${esc(inv.id)}">QR</button>
                <button type="button" class="btn btn-secondary btn-sm" data-invite-copy="${esc(inv.joinUrl)}">복사</button>
                <button type="button" class="btn btn-ghost-danger btn-sm" data-invite-revoke="${esc(inv.id)}">취소</button>
              </div>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('[data-invite-copy]').forEach((b) => {
        b.addEventListener('click', () => copyText(b.dataset.inviteCopy, '초대 링크를 복사했습니다.'));
      });
      listEl.querySelectorAll('[data-invite-show-qr]').forEach((b) => {
        b.addEventListener('click', () => {
          const inv = invites.find((x) => x.id === b.dataset.inviteShowQr);
          if (!inv) return;
          $('share-qr-svg').innerHTML = inv.qrSvg || '';
          $('share-join-url').textContent = inv.joinUrl || '';
          $('share-qr-result')?.classList.remove('hidden');
        });
      });
      listEl.querySelectorAll('[data-invite-revoke]').forEach((b) => {
        b.addEventListener('click', async () => {
          const id = b.dataset.inviteRevoke;
          if (!id) return;
          try {
            await api(`/api/invites/${encodeURIComponent(id)}`, { method: 'DELETE' });
            toast('초대를 취소하고 연결된 세션을 종료했습니다.');
            renderShareInviteList();
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
    } catch (err) {
      listEl.innerHTML = `<div class="codex-import-empty">불러오기 실패: ${esc(err.message)}</div>`;
    }
  };

  const openShareModal = () => {
    const ch = getActiveChannel();
    if ($('share-modal-sub')) {
      $('share-modal-sub').textContent = ch
        ? `#${ch.name} 채널 또는 허브 초대 링크와 오프라인 QR 코드를 생성합니다.`
        : '허브 초대 링크와 오프라인 QR 코드를 생성합니다.';
    }
    populateShareBasePresets();
    $('share-qr-result')?.classList.add('hidden');
    openModal('modal-share');
    renderShareInviteList();
  };

  $('btn-share-qr')?.addEventListener('click', openShareModal);
  $('share-base-preset')?.addEventListener('change', (e) => {
    if ($('share-base-url')) $('share-base-url').value = e.target.value;
  });
  $('btn-share-refresh')?.addEventListener('click', renderShareInviteList);
  $('btn-share-copy')?.addEventListener('click', () => {
    const text = $('share-join-url')?.textContent || '';
    if (text) copyText(text, '초대 링크를 복사했습니다.');
  });
  $('share-invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ch = getActiveChannel();
    const scope = $('share-scope')?.value === 'hub' ? 'hub' : 'channel';
    const role = $('share-role')?.value || 'member';
    const baseUrl = $('share-base-url')?.value.trim() || '';
    const defaultAuthorName = $('share-default-name')?.value.trim() || '';
    const expiryHours = Number($('share-expiry')?.value || 0);
    const maxUsesRaw = $('share-max-uses')?.value.trim();
    const maxUses = maxUsesRaw ? Number(maxUsesRaw) : null;
    try {
      const endpoint =
        scope === 'channel' && ch ? `/api/channels/${encodeURIComponent(ch.id)}/invites` : '/api/invites';
      const res = await api(endpoint, {
        method: 'POST',
        body: {
          scope,
          channelId: scope === 'channel' ? ch?.id : null,
          role,
          defaultAuthorName,
          expiresInHours: expiryHours > 0 ? expiryHours : null,
          maxUses: maxUses && maxUses > 0 ? maxUses : null,
          baseUrl: baseUrl || undefined,
        },
      });
      if ($('share-qr-svg')) $('share-qr-svg').innerHTML = res.qrSvg || '';
      if ($('share-join-url')) $('share-join-url').textContent = res.joinUrl || '';
      $('share-qr-result')?.classList.remove('hidden');
      toast('초대 링크와 QR 코드를 생성했습니다.');
      renderShareInviteList();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-usage')?.addEventListener('click', () => openUsageModal({ force: false }));
  $('btn-sidebar-usage-open')?.addEventListener('click', () => openUsageModal({ force: false }));
  $('btn-sidebar-usage-refresh')?.addEventListener('click', (e) => {
    e.stopPropagation();
    fetchUsage({ force: true, range: state.usageRange });
  });
  $('btn-usage-refresh')?.addEventListener('click', () => {
    fetchUsage({ force: true, range: state.usageRange });
  });
  document.querySelectorAll('[data-usage-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextRange = btn.dataset.usageRange || 'today';
      if (nextRange === state.usageRange && state.usage?.range === nextRange) return;
      state.usageRange = nextRange;
      renderUsageModal();
      fetchUsage({ force: false, range: nextRange });
    });
  });

  $('btn-handoff')?.addEventListener('click', () => openHandoffModal(getActiveChannel()));

  document.querySelectorAll('[data-handoff-dest]').forEach((btn) => {
    btn.addEventListener('click', () => setHandoffDestMode(btn.dataset.handoffDest));
  });
  $('handoff-node')?.addEventListener('change', (e) => {
    const nodeId = e.target.value;
    const n = getNode(nodeId);
    const src = state.channels.find((c) => c.id === handoffSourceChannelId);
    $('handoff-cwd').value = nodeId === src?.nodeId ? src?.cwd || n?.defaultCwd || '' : n?.defaultCwd || '';
    populateHandoffModels(nodeId, nodeId === src?.nodeId ? src?.model : null);
  });
  $('handoff-autostart')?.addEventListener('change', updateHandoffSubmitLabel);
  $('handoff-summary')?.addEventListener('input', updateHandoffSubmitLabel);

  $('btn-handoff-preview')?.addEventListener('click', async () => {
    if (!handoffSourceChannelId) return;
    const btn = $('btn-handoff-preview');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '압축 생성 중...';
    try {
      const mode = $('handoff-mode').value || 'ai';
      const instructions = $('handoff-instructions').value.trim();
      const res = await api(`/api/channels/${encodeURIComponent(handoffSourceChannelId)}/handoff/compress`, {
        method: 'POST',
        body: { mode, instructions },
      });
      $('handoff-summary').value = res.summary || '';
      handoffLastStats = res.stats || null;
      const pill = $('handoff-stats-pill');
      const st = res.stats || {};
      const rawKb = ((st.rawChars || 0) / 1024).toFixed(1);
      const sumKb = ((st.summaryChars || 0) / 1024).toFixed(1);
      pill.textContent = `${st.messageCount || 0}건 · ${rawKb}KB → ${sumKb}KB (${st.compressionPct || 0}% 압축 · ${res.modeUsed === 'local' ? '로컬' : 'AI'})`;
      pill.classList.remove('hidden');
      updateHandoffSubmitLabel();
      toast(res.fallbackReason || `컨텍스트 압축 미리보기 완료 (${st.compressionPct || 0}% 절감)`);
    } catch (err) {
      toast(`압축 실패: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  $('handoff-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!handoffSourceChannelId) return;
    const isNew = handoffDestMode === 'new';
    if (!isNew && !$('handoff-target-channel').value) {
      toast('인계받을 기존 채널이 없습니다. 새 채널로 인계해 주세요.', true);
      return;
    }
    const submitBtn = $('btn-handoff-submit');
    const origLabel = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = '압축 · 인계 중...';
    try {
      const autoGoalSel = $('handoff-autogoal').value;
      const body = {
        createNew: isNew,
        targetChannel: isNew ? null : $('handoff-target-channel').value,
        newName: isNew ? $('handoff-new-name').value.trim() || undefined : undefined,
        nodeId: isNew ? $('handoff-node').value : undefined,
        model: isNew ? $('handoff-model').value || undefined : undefined,
        cwd: isNew ? $('handoff-cwd').value.trim() || undefined : undefined,
        effort: isNew ? $('handoff-effort').value : undefined,
        autoGoal: isNew ? (autoGoalSel === 'inherit' ? undefined : autoGoalSel === 'on') : undefined,
        mode: $('handoff-mode').value || 'ai',
        summary: $('handoff-summary').value.trim() || undefined,
        stats: handoffLastStats || undefined,
        instructions: $('handoff-instructions').value.trim(),
        autoStart: Boolean($('handoff-autostart').checked),
        wait: false,
      };
      const res = await api(`/api/channels/${encodeURIComponent(handoffSourceChannelId)}/handoff`, {
        method: 'POST',
        body,
      });
      closeModals();
      if (res?.targetChannel?.id) {
        upsertChannelLocal(res.targetChannel);
        await selectChannel(res.targetChannel.id);
      }
      const pct = res?.stats?.compressionPct ?? 0;
      toast(
        res?.started
          ? `🚀 #${res.targetChannel?.name} 로 ${pct}% 압축 인계 후 바로 실행을 시작했습니다.`
          : `📦 #${res.targetChannel?.name} 로 ${pct}% 압축 인계 완료 (다음 턴 자동 주입)`
      );
    } catch (err) {
      toast(`핸드오프 실패: ${err.message}`, true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origLabel;
    }
  });

  $('mode-codex').addEventListener('click', () => {
    state.composerMode = 'codex';
    renderComposerState(getActiveChannel());
  });
  $('mode-steer')?.addEventListener('click', () => {
    if (!getActiveChannel()?.running) return;
    state.composerMode = 'steer';
    renderComposerState(getActiveChannel());
    $('composer-input').focus();
  });
  $('mode-note').addEventListener('click', () => {
    state.composerMode = 'note';
    renderComposerState(getActiveChannel());
  });
  $('btn-auto-goal')?.addEventListener('click', () => {
    const ch = getActiveChannel();
    if (!ch) return;
    setChannelAutoGoal(ch, !ch.autoGoal);
  });
  $('btn-group-sync')?.addEventListener('click', () => {
    const ch = getActiveChannel();
    if (!ch) return;
    setChannelGroupSync(ch, ch.groupSync === false);
  });
  $('btn-hdr-auto-goal')?.addEventListener('click', () => {
    const ch = getActiveChannel();
    if (!ch) return;
    setChannelAutoGoal(ch, !ch.autoGoal);
  });
  $('steer-target-select').addEventListener('change', (e) => {
    state.steerTargetModel = e.target.value;
  });

  const textarea = $('composer-input');
  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 180)}px`;
    syncMentionQuickBarActiveState();
  });
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('composer-form').requestSubmit();
    }
  });

  $('composer-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ch = getActiveChannel();
    if (!ch) return;
    const original = textarea.value;
    if (runCommand(original.trim())) return;
    if (files.some((f) => f.status === 'uploading')) {
      toast('파일 업로드가 완료될 때까지 잠시만 기다려 주세요.', true);
      return;
    }
    if (files.some((f) => f.status === 'error')) {
      toast('업로드에 실패한 첨부 파일을 먼저 제거해 주세요.', true);
      return;
    }
    const text = [original.trim(), ...files.map((f) => f.block)].filter(Boolean).join('\n\n');
    if (!text) return;
    const replyToId = reply?.id;
    const models = $('only')?.checked ? [reply.model] : targets(original);
    const saved = { reply, files: [...files], only: $('only')?.checked };
    state.stickToBottom = true;
    state.userScrollUnlockUntil = 0;
    clearDraft({ keepObjectUrls: true });
    hidePanel();
    try {
      if (state.composerMode === 'note') {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/send`, {
          method: 'POST',
          body: { authorKind: 'owner', authorName: 'Owner', message: text, replyToId, noteOnly: true },
        });
      } else if (ch.running && state.composerMode === 'steer') {
        const parsedSteer = parseSteerTarget(state.steerTargetModel);
        await api(`/api/channels/${encodeURIComponent(ch.id)}/steer`, {
          method: 'POST',
          body: {
            authorKind: 'owner',
            authorName: 'Owner',
            model: parsedSteer.model,
            nodeId: parsedSteer.nodeId,
            message: text,
          },
        });
        toast(
          parsedSteer.nodeId || parsedSteer.model
            ? `${parsedSteer.nodeId ? `@${nodeIdentityInfo(parsedSteer.nodeId).hostname}` : `@${parsedSteer.model}`} 에 실시간 개입 지시를 보냈습니다.`
            : '실행 중인 모델에 실시간 개입 지시를 보냈습니다.'
        );
      } else if (ch.running) {
        const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/queue`, {
          method: 'POST',
          body: {
            authorKind: 'owner',
            authorName: 'Owner',
            message: text,
            replyToId,
            models,
            ephemeralModels: models.length > 0,
          },
        });
        if (res.queued) {
          toast(`대기열 #${res.position || res.queueCount || 1}번에 추가했습니다.`);
        } else {
          toast('현재 턴이 방금 끝나 바로 실행을 시작했습니다.');
        }
      } else {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/send`, {
          method: 'POST',
          body: {
            authorKind: 'owner',
            authorName: 'Owner',
            message: text,
            replyToId,
            models,
            ephemeralModels: models.length > 0,
            queueIfBusy: true,
            wait: false,
          },
        });
      }
      revokeAttachmentObjectUrls(saved.files);
    } catch (err) {
      if (ch.id === state.activeChannelId && !textarea.value && !reply && !files.length) {
        textarea.value = original;
        files = saved.files;
        renderFiles();
        setReply(saved.reply);
        if ($('only')) $('only').checked = saved.only;
      } else {
        revokeAttachmentObjectUrls(saved.files);
      }
      toast(err.message, true);
    }
  });

  $('hdr-effort').addEventListener('change', async (e) => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'PATCH', body: { effort: e.target.value } });
      toast(`Effort → ${e.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-hdr-fast')?.addEventListener('click', () => {
    const ch = getActiveChannel();
    if (!ch) return;
    setChannelFastMode(ch, !isChannelFast(ch));
  });

  $('hdr-sandbox').addEventListener('change', async (e) => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'PATCH', body: { sandbox: e.target.value } });
      const labels = { 'read-only': '읽기 전용', 'workspace-write': '작업폴더 쓰기', 'danger-full-access': '전체 권한' };
      toast(`샌드박스 → ${labels[e.target.value] || e.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-stop-turn').addEventListener('click', async () => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}/interrupt`, {
        method: 'POST',
        body: { authorKind: 'owner', authorName: 'Owner' },
      });
      toast('실행 중인 턴/루프 중단을 요청했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-reset-thread').addEventListener('click', async () => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}/reset-thread`, { method: 'POST', body: {} });
      toast('Codex 스레드를 초기화했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  const buildOrchestratorPayloadFromInspector = () => {
    const nodeId = $('ins-orch-node')?.value || '';
    if (!nodeId) return null;
    const model = $('ins-orch-model')?.value || state.config?.defaults?.model || 'gpt-6.3-astra';
    const effort = $('ins-orch-effort')?.value || null;
    const autoDispatch = Boolean($('ins-orch-auto-dispatch')?.checked);
    const maxDispatchRounds = autoDispatch ? Number($('ins-orch-max-rounds')?.value || 1) : 1;
    const label = $('ins-orch-label')?.value.trim() || '';
    const instructions = $('ins-orch-instructions')?.value.trim() || '';
    return { nodeId, model, effort, autoDispatch, maxDispatchRounds, label, instructions };
  };

  const populateInviteNodeFields = (nodeId) => {
    const n = getNode(nodeId);
    const modelSel = $('invite-node-model');
    const effortSel = $('invite-node-effort');
    const cwdInput = $('invite-node-cwd');
    const ch = getActiveChannel();
    const existingPart = (ch?.participants || []).find((p) => p.nodeId === nodeId);
    if (cwdInput) cwdInput.value = existingPart?.cwd || n?.defaultCwd || '';
    if (effortSel) effortSel.value = existingPart?.effort || '';
    if (modelSel) {
      const catalog = getCatalogForNode(nodeId);
      const items = catalog.length
        ? catalog
        : [{ id: state.config?.defaults?.model || 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' }];
      const hasExisting = existingPart?.model && items.some((m) => m.id === existingPart.model);
      const allItems = hasExisting
        ? items
        : existingPart?.model
          ? [{ id: existingPart.model, displayName: existingPart.model }, ...items]
          : items;
      modelSel.innerHTML = allItems
        .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)} (${esc(m.id)})</option>`)
        .join('');
      const preferred =
        existingPart?.model ||
        allItems.find((m) => m.provider !== 'antigravity' && m.isDefault)?.id ||
        allItems[0]?.id ||
        '';
      if (preferred) modelSel.value = preferred;
    }
  };

  const openInviteNodeModal = (editNodeId = null) => {
    const ch = getActiveChannel();
    if (!ch) return;
    syncNodeSelectOptions();
    const isEdit = Boolean(editNodeId);
    state.inviteEditNodeId = isEdit ? editNodeId : null;
    const titleEl = $('invite-node-title');
    const submitBtn = $('btn-invite-node-submit');
    if (titleEl) titleEl.textContent = isEdit ? '✎ 참여 PC 설정 편집' : '🖥️ PC 세션 초대';
    if (submitBtn) submitBtn.textContent = isEdit ? '설정 저장' : '이 방에 초대';
    const sel = $('invite-node-select');
    if (sel) {
      if (isEdit) {
        sel.value = editNodeId;
        sel.disabled = true;
      } else {
        sel.disabled = false;
        const partIds = new Set((ch.participants || []).map((p) => p.nodeId));
        const nextPick =
          state.nodes.find((n) => n.enabled !== false && !partIds.has(n.id))?.id ||
          state.nodes[0]?.id ||
          '';
        if (nextPick) sel.value = nextPick;
      }
      populateInviteNodeFields(sel.value);
    }
    openModal('modal-invite-node');
  };
  window.__acOpenEditParticipant = (nodeId) => openInviteNodeModal(nodeId);

  $('btn-invite-node')?.addEventListener('click', () => openInviteNodeModal(null));
  $('btn-sidebar-invite-node')?.addEventListener('click', () => openInviteNodeModal(null));
  $('invite-node-select')?.addEventListener('change', (e) => populateInviteNodeFields(e.target.value));
  $('invite-node-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ch = getActiveChannel();
    if (!ch) return;
    const nodeId = state.inviteEditNodeId || $('invite-node-select')?.value;
    const model = $('invite-node-model')?.value || null;
    const effort = $('invite-node-effort')?.value || null;
    const cwd = $('invite-node-cwd')?.value.trim() || null;
    const wasEdit = Boolean(state.inviteEditNodeId);
    if (!nodeId) return;
    try {
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/participants`, {
        method: 'POST',
        body: { nodeId, model, effort, cwd },
      });
      if (res?.channel) {
        upsertChannelLocal(res.channel);
        renderMemberSidebar();
        renderHeaderAndInspector();
      }
      state.inviteEditNodeId = null;
      if ($('invite-node-select')) $('invite-node-select').disabled = false;
      closeModals();
      toast(
        wasEdit
          ? `${nodeIdentityInfo(nodeId).hostname} 참여 설정을 저장했습니다.`
          : `${nodeIdentityInfo(nodeId).hostname} 세션을 이 방에 초대했습니다.`
      );
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.querySelectorAll('[data-sidebar-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setSidebarTab(btn.dataset.sidebarTab));
  });
  $('btn-jump-orch-settings')?.addEventListener('click', () => {
    setSidebarTab('settings');
    $('ins-orch-node')?.focus();
  });
  $('hdr-orch-pill')?.addEventListener('click', () => {
    if (state.me?.isAdmin === false) return;
    setSidebarTab('settings');
    $('ins-orch-node')?.focus();
  });
  $('hdr-trigger-pill')?.addEventListener('click', () => {
    if (state.me?.isAdmin === false) return;
    setSidebarTab('settings');
  });
  $('btn-ins-edit-models-quick')?.addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
    if (state.readingPopoverOpen) {
      state.readingPopoverOpen = false;
      renderReadingPopover();
    }
    if (state.templatesPopoverOpen) {
      state.templatesPopoverOpen = false;
      renderTemplatesPopover();
    }
    state.modelPopoverOpen = !state.modelPopoverOpen;
    renderModelPopover();
  });
  document.querySelectorAll('[data-trigger-btn]').forEach((btn) => {
    btn.addEventListener('click', () => syncInspectorModeUi(btn.dataset.triggerBtn));
  });
  $('ins-node')?.addEventListener('change', (e) => {
    const targetNode = getNode(e.target.value);
    const ch = getActiveChannel();
    if (targetNode?.defaultCwd && ch && $('ins-cwd')) {
      const prevNode = getNode(ch.nodeId);
      const curCwd = $('ins-cwd').value.trim();
      if (!curCwd || curCwd === prevNode?.defaultCwd) {
        $('ins-cwd').value = targetNode.defaultCwd;
      }
    }
  });

  $('ins-orch-node')?.addEventListener('change', (e) => {
    const nodeId = e.target.value;
    const ch = getActiveChannel();
    const preferred = ch?.orchestrator?.nodeId === nodeId ? ch.orchestrator.model : null;
    populateOrchestratorModels(nodeId, preferred);
  });
  $('ins-orch-auto-dispatch')?.addEventListener('change', (e) => {
    if ($('ins-orch-max-rounds')) $('ins-orch-max-rounds').disabled = !e.target.checked;
  });

  $('btn-ins-orch-save')?.addEventListener('click', async () => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      const orchestrator = buildOrchestratorPayloadFromInspector();
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PATCH',
        body: { orchestrator },
      });
      if (res?.channel) {
        upsertChannelLocal(res.channel);
        renderChannelSidebar();
        renderHeaderAndInspector();
      }
      toast(orchestrator ? `🧭 설계자를 ${orchestrator.nodeId} / ${orchestrator.model}로 지정했습니다.` : '설계자 지정을 해제했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-ins-orch-clear')?.addEventListener('click', async () => {
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PATCH',
        body: { orchestrator: null },
      });
      if (res?.channel) {
        upsertChannelLocal(res.channel);
        renderChannelSidebar();
        renderHeaderAndInspector();
      }
      toast('설계자 지정을 해제했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('inspector-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ch = getActiveChannel();
    if (!ch) return;
    try {
      const nextTriggerMode = $('ins-trigger-mode')?.value === 'mention' ? 'mention' : 'always';
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
        method: 'PATCH',
        body: {
          nodeId: $('ins-node').value,
          cwd: $('ins-cwd').value.trim(),
          effort: $('ins-effort').value,
          serviceTier: $('ins-fast')?.value || 'default',
          autoGoal: $('ins-auto-goal')?.value === 'on',
          groupSync: $('ins-group-sync')?.value !== 'off',
          triggerMode: nextTriggerMode,
          orchestrator: nextTriggerMode === 'mention' ? buildOrchestratorPayloadFromInspector() : null,
          approvalPolicy: $('ins-approval').value,
          topic: $('ins-topic').value.trim(),
        },
      });
      if (res?.channel) {
        upsertChannelLocal(res.channel);
        renderChannelSidebar();
        renderHeaderAndInspector();
      }
      toast('채널 설정을 저장했습니다.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btn-delete-channel').addEventListener('click', async () => {
    const ch = getActiveChannel();
    if (!ch) return;
    if (!confirm(`#${ch.name} 채널과 대화 기록을 삭제할까요?`)) return;
    try {
      await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'DELETE' });
      toast(`#${ch.name} 채널을 삭제했습니다.`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('new-ch-node').addEventListener('change', (e) => {
    const n = getNode(e.target.value);
    if (n?.defaultCwd) $('new-ch-cwd').placeholder = n.defaultCwd;
    populateNewChannelModels(e.target.value);
  });

  $('new-channel-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('new-ch-name').value.trim();
    if (!name) return;
    const selectedModels = [...document.querySelectorAll('input[name="newChModel"]:checked')].map((i) => i.value);
    if (selectedModels.length === 0) {
      toast('최소 1개 이상의 모델을 선택하세요.', true);
      return;
    }
    try {
      const { channel } = await api('/api/channels', {
        method: 'POST',
        body: {
          name,
          nodeId: $('new-ch-node').value,
          cwd: $('new-ch-cwd').value.trim() || undefined,
          models: selectedModels,
          effort: $('new-ch-effort').value,
          serviceTier: $('new-ch-fast')?.value || 'default',
          sandbox: $('new-ch-sandbox').value,
          approvalPolicy: $('new-ch-approval').value,
        },
      });
      $('new-ch-name').value = '';
      $('new-ch-cwd').value = '';
      closeModals();
      await selectChannel(channel.id);
      toast(`#${channel.name} 채널을 생성했습니다.`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 1080) {
      $('app').classList.remove('mobile-drawer-open');
      state.membersVisible = localStorage.membersVisible == null || localStorage.membersVisible === 'true';
    } else {
      state.membersVisible = false;
    }
    $('app').classList.toggle('members-collapsed', !state.membersVisible);
    $('btn-toggle-members').classList.toggle('active', state.membersVisible);
    applyReadingPreferences();
    updateDrawerScrim();
  });
}

const input = $('composer-input'),
  panel = $('floating'),
  firstNew = new Map(),
  pageTitle = document.title;
let reply = null,
  files = [],
  backgroundCount = 0;
const person =
  '<svg viewBox="0 0 24 24" width="68%" fill="currentColor"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0Z"/></svg>';
$('owner-icon').innerHTML = person;
const backgrounds = {
  orchestrator: '#25143b',
  codex: '#10a37f',
  opus: '#c85a32',
  sonnet: '#ea580c',
  haiku: '#b45309',
  lite: '#0f2a2a',
  flash: '#102833',
  pro: '#132040',
  o3: '#7c3aed',
  o4: '#6d28d9',
  mini: '#0d9488',
  gpt: '#0891b2',
};
const SPECIFIC_TIERS = ['orchestrator', 'codex', 'opus', 'sonnet', 'haiku', 'lite', 'flash', 'pro', 'o3', 'o4', 'mini'];
const GENERIC_VENDOR_TOKENS = new Set(['gpt', 'gemini', 'claude', 'agy']);
function tier(id) {
  const tokens = String(id || '')
    .toLowerCase()
    .replace(/^agy:/, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const specific = SPECIFIC_TIERS.find((t) => tokens.includes(t));
  if (specific) return specific;
  const distinctAlpha = tokens.filter((p) => /[a-z]/.test(p) && !GENERIC_VENDOR_TOKENS.has(p));
  if (distinctAlpha.length > 0) return distinctAlpha.at(-1);
  if (tokens.includes('gpt')) return 'gpt';
  return tokens.filter((p) => /[a-z]/.test(p)).at(-1) || 'custom';
}
function modelAvatar(id, size = '') {
  const b = modelBrand(id);
  return `<div class="avatar ${size}" style="background:${backgrounds[tier(id)] || modelColor(id)};box-shadow:0 0 0 2px ${modelColor(id)}"><img class="avatar-logo" src="${b.avatarIcon}" alt="${esc(b.alt)}"></div>`;
}
function badge(id) {
  return `<small class="tier" style="--accent:${modelColor(id)}" title="${esc(id)}">${modelBrand(id).alt.split(' ')[0]} · ${(tier(id) || 'custom').replace('orchestrator', 'orch').toUpperCase()}</small>`;
}
function osIcon(nodeOrId) {
  const os = resolveNodeOs(nodeOrId);
  const cls = nodeClass(nodeOrId);
  if (os === 'macos') {
    return `<svg class="os os-mac ${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M13 3.5c.73-.83 1.94-1.46 2.94-1.5.13 1.17-.34 2.35-1.04 3.19-.69.85-1.83 1.51-2.95 1.42-.15-1.15.41-2.35 1.05-3.11z"/></svg>`;
  }
  if (os === 'windows') {
    return `<svg class="os os-win ${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 3h8.5v8.5H3zm9.5 0H21v8.5h-8.5zM3 12.5h8.5V21H3zm9.5 0H21V21h-8.5z"/></svg>`;
  }
  return `<svg class="os os-linux ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 17l6-6-6-6M12 19h8"/></svg>`;
}
function renderModels() {
  const ch = getActiveChannel(),
    models = ch ? getChannelModels(ch) : [];
  const nextTitle = `이 채널의 AI 모델 (${models.length})`;
  if ($('ai-title').textContent !== nextTitle) $('ai-title').textContent = nextTitle;
  const aiListEl = $('ai-list');
  const nextHtml = models
    .map((id) => {
      const busy = ch.activeTurns?.some((t) => t.model === id);
      return `<button class="member-row" data-model-profile="${esc(id)}">${modelAvatar(id, 'avatar-sm')}<span class="member-info"><div class="member-name">${esc(modelDisplayLabel(id))}</div>${badge(id)}<div class="member-sub">${busy ? '⚡ 응답 중...' : '대기 중'}</div></span></button>`;
    })
    .join('');
  if (aiListEl.dataset.lastHtml !== nextHtml) {
    aiListEl.dataset.lastHtml = nextHtml;
    aiListEl.innerHTML = nextHtml;
  }
}
function historyList() {
  return state.messagesByChannel.get(state.activeChannelId) || [];
}
function showProfile(anchor, m) {
  const ch = getActiveChannel(),
    id = isResponderKind(m.authorKind) ? m.model : null;
  const info = avatarMeta(m);

  const catalog = getCatalogForNode(ch?.nodeId).find((r) => r.id === id);
  const efforts = catalog?.supportedReasoningEfforts?.map((e) => e.reasoningEffort || e).join(', ');
  const name = id || m.authorName;
  const actions = [];
  if (id) actions.push(['@멘션하기', () => insert('@' + id + ' ')]);
  if (id && ch)
    actions.push(
      ['이 모델만 단독 선택', () => setChannelModels(ch, [id])],
      ['스레드 초기화', () => resetThread(ch, id)]
    );
  const roleBadge = id ? badge(id) : `<span class="role-tag ${info.tagCls}">${esc(info.tag)}</span>`;
  menu(
    anchor,
    actions,
    `<div class="profile" style="--accent:${info.accentColor || 'var(--blurple)'}">${info.avatarHtml}<div class="profile-head-row"><strong>${esc(id ? modelDisplayLabel(id, ch?.nodeId) : name)}</strong> ${roleBadge}</div>
${id ? `<p class="profile-meta-lines"><code>${esc(id)}</code><br>${esc(modelBrand(id).alt)} · ${isAgyModel(id) ? 'Antigravity' : 'OpenAI'}<br>Effort · ${esc(efforts || '기본')}</p>` : ''}
<p id="profile-stats"></p></div>`
  );
  if (ch) profileStats(ch.id, id, m.authorKind, $('profile-stats')).catch((err) => toast(err.message, true));
}
async function profileStats(channelId, id, kind, slot) {
  const collected = [];
  let page = historyList(),
    more = state.hasMoreByChannel.get(channelId);
  const summarize = () => {
    const ordered = [...collected].sort((a, b) => (a.seq || 0) - (b.seq || 0));
    let tokens = 0;
    let prevCum = null;
    let prevThreadId = null;
    for (const r of ordered) {
      const tu = r.tokenUsage;
      if (!tu) continue;
      const isAgy = r.authorKind === 'agy' || isAgyModel(r.model);
      const cum = tu.total ? normalizeUiTokenBucket(tu.total, { isAgy }) : null;
      const curThreadId = tu.threadId || null;
      if (tu.turn) {
        tokens += normalizeUiTokenBucket(tu.turn, { isAgy })?.totalTokens || 0;
        if (cum) {
          prevCum = cum;
          prevThreadId = curThreadId;
        }
      } else if (cum) {
        const sameThread = !prevCum || !curThreadId || !prevThreadId || curThreadId === prevThreadId;
        const delta = sameThread ? diffUiTokenBuckets(cum, prevCum) : cum;
        tokens += delta?.totalTokens || 0;
        prevCum = cum;
        prevThreadId = curThreadId;
      } else if (tu.last) {
        tokens += normalizeUiTokenBucket(tu.last, { isAgy })?.totalTokens || 0;
      }
    }
    return { count: ordered.length, tokens };
  };
  while (slot.isConnected && !panel.hidden && channelId === state.activeChannelId) {
    for (const r of page) {
      if (id ? r.model !== id : r.authorKind !== kind) continue;
      collected.push(r);
    }
    const { count, tokens } = summarize();
    slot.textContent =
      '현재 채널 · 메시지 ' + count + '개 · ' + fmtTokensCompact(tokens) + ' 토큰' + (more ? ' (집계 중)' : '');
    if (!more || !page.length) return;
    const result = await api(
      '/api/channels/' + encodeURIComponent(channelId) + '/messages?limit=300&beforeSeq=' + page[0].seq
    );
    page = result.messages;
    more = page.length === 300;
  }
}
function reference(m) {
  const r = m.replyTo;
  return r
    ? `<button class="reference" data-jump="${esc(r.id)}">${avatarMeta(r).avatarHtml}<b>${esc(r.authorName)}</b> ${esc(r.snippet)}</button>`
    : m.replyToId
      ? '<small>삭제된 메시지</small>'
      : '';
}
function social(m) {
  return (
    (m.pinned ? '<small class="pin-label">📌 고정됨</small>' : '') +
    Object.entries(m.reactions || {})
      .map(
        ([emoji, actors]) =>
          `<button class="reaction ${actors.includes('owner') ? 'mine' : ''}" data-emoji="${esc(emoji)}">${esc(emoji)} ${actors.length}</button>`
      )
      .join('')
  );
}
function setReply(m) {
  reply = m;
  $('reply').innerHTML = m
    ? `<span>↩ ${esc(m.authorName)}에게 답장 중 · “${esc(m.content.slice(0, 85))}”</span>${isResponderKind(m.authorKind) && m.model ? '<label><input id="only" type="checkbox"> 이 모델에게만 답장</label>' : ''}<button type="button">×</button>`
    : '';
  if (m) {
    $('reply').querySelector('button').onclick = () => setReply(null);
    input.focus();
  }
}
let previewAttachId = null;

function fmtFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function attachExtClass(ext) {
  const e = String(ext || '').toLowerCase();
  if (/^(js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|swift|c|cpp|h|sh|bash|zsh|sql|html|css)$/.test(e)) return 'ext-code';
  if (/^(json|jsonl|yaml|yml|toml|xml|ini|env)$/.test(e)) return 'ext-json';
  if (/^(md|markdown|txt|log|csv|tsv)$/.test(e)) return 'ext-md';
  if (/^(zip|tar|gz|tgz|7z|rar|bz2|xz)$/.test(e)) return 'ext-archive';
  if (/^(apk|aab|ipa|so|dex|jar|exe|dmg|pkg|deb|bin|pdf|db|sqlite|sqlite3|mp4|mov|mp3|wav)$/.test(e)) return 'ext-bin';
  return '';
}

function revokeAttachmentObjectUrls(list) {
  for (const item of list || []) {
    if (item?.objectUrl) {
      try {
        URL.revokeObjectURL(item.objectUrl);
      } catch {
        // ignore
      }
    }
  }
}

function clearDraft({ keepObjectUrls = false } = {}) {
  input.value = '';
  input.style.height = 'auto';
  setReply(null);
  if (!keepObjectUrls) revokeAttachmentObjectUrls(files);
  files = [];
  renderFiles();
}

function syncComposerAttachmentCue() {
  const list = typeof files !== 'undefined' ? files : [];
  const count = list.length;
  const uploadingCount = list.filter((f) => f.status === 'uploading').length;
  const box = $('composer-box');
  const attachBtn = $('attach');
  const badgeEl = $('attach-count-badge');
  const sendBtn = $('btn-send');
  const inputEl = $('composer-input');

  box?.classList.toggle('has-attachments', count > 0);
  attachBtn?.classList.toggle('has-files', count > 0);
  if (badgeEl) {
    badgeEl.textContent = String(count);
    badgeEl.classList.toggle('hidden', count === 0);
  }
  if (sendBtn) {
    const base = sendBtn.dataset.baseLabel || sendBtn.textContent.replace(/\s*\(📎\s*\d+\)$/, '') || '전송';
    if (!sendBtn.dataset.baseLabel) sendBtn.dataset.baseLabel = base;
    if (uploadingCount > 0) {
      sendBtn.textContent = '업로드 중...';
      sendBtn.disabled = true;
    } else {
      sendBtn.disabled = false;
      sendBtn.textContent = count > 0 ? `${base} (📎 ${count})` : base;
    }
  }
  if (inputEl) {
    const basePh = inputEl.dataset.basePlaceholder || inputEl.placeholder;
    if (!inputEl.dataset.basePlaceholder) inputEl.dataset.basePlaceholder = basePh;
    inputEl.placeholder =
      count > 0
        ? `첨부 ${count}건과 함께 보낼 메시지 입력 (비워도 첨부만 바로 전송 가능)...`
        : basePh;
  }
}

function openTextAttachmentPreview(item) {
  if (!item) return;
  previewAttachId = item.id;
  $('attach-preview-title').textContent = `📄 ${item.name}`;
  $('attach-preview-meta').textContent = `${fmtFileSize(item.size)} · ${item.lines}줄 · ${item.ext}`;
  $('attach-preview-code').textContent = item.rawText || '';
  openModal('modal-attach-preview');
}

function removeAttachmentById(id) {
  const idx = files.findIndex((f) => f.id === id);
  if (idx < 0) return;
  const [removed] = files.splice(idx, 1);
  revokeAttachmentObjectUrls([removed]);
  renderFiles();
  toast(`첨부 제거됨: ${removed.name}`);
}

function renderFiles() {
  const tray = $('files');
  if (!tray) return;
  syncComposerAttachmentCue();

  if (!files.length) {
    tray.classList.add('hidden');
    tray.innerHTML = '';
    return;
  }

  tray.classList.remove('hidden');
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
  const uploadingCount = files.filter((f) => f.status === 'uploading').length;
  const errCount = files.filter((f) => f.status === 'error').length;
  const statusHint =
    uploadingCount > 0
      ? `파일 ${uploadingCount}건 업로드 중...`
      : errCount > 0
        ? `실패 ${errCount}건 — 제거 후 전송하세요`
        : '전송 시 메시지에 함께 포함됩니다';

  const cardsHtml = files
    .map((f) => {
      if (f.kind === 'image') {
        const thumbSrc = f.objectUrl || f.previewUrl || '';
        const nodeShort = getNode(f.nodeId)?.short || String(f.nodeId || 'MAC').toUpperCase();
        const stateCls = f.status === 'uploading' ? 'uploading' : f.status === 'error' ? 'error' : 'ready';
        const stateLabel = f.status === 'uploading' ? '업로드 중' : f.status === 'error' ? '실패' : `✓ ${nodeShort}`;
        const metaText = f.status === 'error'
          ? f.error || '업로드 실패'
          : [fmtFileSize(f.size), f.dims].filter(Boolean).join(' · ');
        return `
          <div class="attach-card is-image ${f.status === 'uploading' ? 'is-uploading' : ''} ${f.status === 'error' ? 'is-error' : ''}" data-attach-id="${esc(f.id)}">
            <button type="button" class="attach-card-main" data-attach-preview="${esc(f.id)}" title="${esc(f.name)} — 클릭하여 크게 보기">
              <span class="attach-thumb-wrap">
                ${thumbSrc ? `<img class="attach-thumb" src="${esc(thumbSrc)}" alt="${esc(f.name)}" data-attach-thumb="${esc(f.id)}" />` : '<span>🖼</span>'}
              </span>
              <span class="attach-info">
                <span class="attach-name">${esc(f.name)}</span>
                <span class="attach-meta-row">
                  <span class="attach-state-pill ${stateCls}">${esc(stateLabel)}</span>
                  <span>${esc(metaText)}</span>
                </span>
              </span>
            </button>
            <button type="button" class="attach-remove-btn" data-attach-remove="${esc(f.id)}" title="첨부 제거" aria-label="${esc(f.name)} 첨부 제거">&times;</button>
          </div>
        `;
      }

      if (f.kind === 'file') {
        const nodeShort = getNode(f.nodeId)?.short || String(f.nodeId || 'MAC').toUpperCase();
        const stateCls = f.status === 'uploading' ? 'uploading' : f.status === 'error' ? 'error' : 'ready';
        const stateLabel = f.status === 'uploading' ? '업로드 중' : f.status === 'error' ? '실패' : `✓ ${nodeShort}`;
        const metaText = f.status === 'error' ? f.error || '업로드 실패' : fmtFileSize(f.size);
        return `
          <div class="attach-card is-file ${f.status === 'uploading' ? 'is-uploading' : ''} ${f.status === 'error' ? 'is-error' : ''}" data-attach-id="${esc(f.id)}">
            <button type="button" class="attach-card-main" data-attach-preview="${esc(f.id)}" title="${esc(f.remotePath || f.name)} — 클릭하여 다운로드">
              <span class="attach-ext-badge ${attachExtClass(f.langExt)}">${esc((f.ext || 'FILE').slice(0, 5))}</span>
              <span class="attach-info">
                <span class="attach-name">${esc(f.name)}</span>
                <span class="attach-meta-row">
                  <span class="attach-state-pill ${stateCls}">${esc(stateLabel)}</span>
                  <span>${esc(metaText)}</span>
                </span>
                <span class="attach-snippet">${esc(f.status === 'ready' ? '노드에 업로드됨 · 전송 시 AI에 전달' : f.status === 'error' ? '제거 후 다시 시도하세요' : '대상 노드로 전송 중...')}</span>
              </span>
            </button>
            <button type="button" class="attach-remove-btn" data-attach-remove="${esc(f.id)}" title="첨부 제거" aria-label="${esc(f.name)} 첨부 제거">&times;</button>
          </div>
        `;
      }

      return `
        <div class="attach-card is-text" data-attach-id="${esc(f.id)}">
          <button type="button" class="attach-card-main" data-attach-preview="${esc(f.id)}" title="${esc(f.name)} — 클릭하여 내용 미리보기">
            <span class="attach-ext-badge ${attachExtClass(f.langExt)}">${esc((f.ext || 'TXT').slice(0, 5))}</span>
            <span class="attach-info">
              <span class="attach-name">${esc(f.name)}</span>
              <span class="attach-meta-row">
                <span class="attach-state-pill ready">✓ 첨부됨</span>
                <span>${esc(fmtFileSize(f.size))} · ${f.lines}줄</span>
              </span>
              ${f.snippet ? `<span class="attach-snippet">${esc(f.snippet)}</span>` : ''}
            </span>
          </button>
          <button type="button" class="attach-remove-btn" data-attach-remove="${esc(f.id)}" title="첨부 제거" aria-label="${esc(f.name)} 첨부 제거">&times;</button>
        </div>
      `;
    })
    .join('');

  tray.innerHTML = `
    <div class="attach-tray-head">
      <div class="attach-tray-title">
        <span class="attach-tray-pill">📎 첨부 파일 ${files.length}건</span>
        <span class="attach-tray-size">총 ${esc(fmtFileSize(totalBytes))}</span>
        <span class="attach-tray-hint">${esc(statusHint)}</span>
      </div>
      <button type="button" class="attach-clear-btn" id="btn-attach-clear-all">전체 제거</button>
    </div>
    <div class="attach-cards">${cardsHtml}</div>
  `;

  $('btn-attach-clear-all')?.addEventListener('click', () => {
    revokeAttachmentObjectUrls(files);
    files = [];
    renderFiles();
    toast('첨부 파일을 모두 제거했습니다.');
  });

  tray.querySelectorAll('[data-attach-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeAttachmentById(btn.dataset.attachRemove);
    });
  });

  tray.querySelectorAll('[data-attach-preview]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = files.find((f) => f.id === btn.dataset.attachPreview);
      if (!item) return;
      if (item.kind === 'image') {
        const src = item.previewUrl || item.objectUrl;
        if (!src) return;
        const nodeShort = getNode(item.nodeId)?.short || String(item.nodeId || 'MAC').toUpperCase();
        openLightbox({
          src,
          downloadUrl: item.previewUrl ? `${item.previewUrl}&download=1` : src,
          caption: item.name,
          rawTarget: item.remotePath || item.name,
          nodeLabel: nodeShort,
          nodePillClass: nodeClass(item.nodeId),
        });
      } else if (item.kind === 'file') {
        if (item.downloadUrl) {
          const a = document.createElement('a');
          a.href = item.downloadUrl;
          a.download = item.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        } else {
          toast('파일 업로드가 완료된 뒤 다운로드할 수 있습니다.');
        }
      } else {
        openTextAttachmentPreview(item);
      }
    });
  });

  tray.querySelectorAll('img[data-attach-thumb]').forEach((img) => {
    img.onload = () => {
      const item = files.find((f) => f.id === img.dataset.attachThumb);
      if (item && img.naturalWidth && img.naturalHeight && !item.dims) {
        item.dims = `${img.naturalWidth}×${img.naturalHeight}`;
        const metaRow = img.closest('.attach-card')?.querySelector('.attach-meta-row span:last-child');
        if (metaRow && item.status !== 'error') {
          metaRow.textContent = `${fmtFileSize(item.size)} · ${item.dims}`;
        }
      }
    };
  });
}

function isSupportedImageFile(file) {
  if (/^image\/(png|jpeg|jpg|webp|gif|bmp|avif)$/i.test(file.type || '')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
}

function isLikelyBinaryFile(file) {
  const t = String(file.type || '').toLowerCase();
  if (/^(audio|video|image|font)\//.test(t)) return true;
  if (
    t &&
    !/^text\//.test(t) &&
    !/json|xml|javascript|ecmascript|typescript|x-sh|x-shellscript|yaml|csv|markdown/.test(t) &&
    t !== 'application/octet-stream'
  ) {
    return true;
  }
  return /\.(apk|aab|ipa|zip|tar|gz|tgz|7z|rar|bz2|xz|pdf|docx?|xlsx?|pptx?|so|dex|jar|class|o|a|dll|exe|dmg|pkg|deb|rpm|bin|db|sqlite3?|wasm|mp3|mp4|wav|mov|avi|mkv|webm|ttf|otf|woff2?|ico|psd|ai)$/i.test(
    file.name || ''
  );
}

async function uploadNodeFileAttachment(file, item, expectedChannelId) {
  const chId = expectedChannelId || state.activeChannelId;
  if (!chId) return;
  try {
    const res = await fetch(`/api/channels/${encodeURIComponent(chId)}/uploads?name=${encodeURIComponent(item.name)}`, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
      },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok || !data?.path) {
      throw new Error(data?.error || `파일 업로드 실패 (${res.status})`);
    }
    if (expectedChannelId !== state.activeChannelId || !files.some((f) => f.id === item.id)) {
      return;
    }
    item.status = 'ready';
    item.remotePath = data.path;
    item.downloadUrl = data.downloadUrl || `/api/channels/${encodeURIComponent(chId)}/files?path=${encodeURIComponent(data.savedName || data.path)}`;
    if (item.kind === 'image' && data.isImage) {
      item.previewUrl = data.previewUrl || `/api/channels/${encodeURIComponent(chId)}/media?path=${encodeURIComponent(data.savedName || data.path)}`;
      item.block = `![${item.name}](<${item.previewUrl}>)`;
      renderFiles();
      toast(`🖼 ${item.name} 이미지 첨부됨 (${fmtFileSize(item.size)} · HUB)`);
    } else if (data.isVideo && data.previewUrl) {
      item.previewUrl = data.previewUrl;
      item.block = `> 🎬 **동영상**: [${item.name}](<${data.previewUrl}>) (${fmtFileSize(item.size)})`;
      renderFiles();
      toast(`🎬 ${item.name} 동영상 첨부됨 (${fmtFileSize(item.size)} · HUB)`);
    } else {
      if (item.kind === 'image') {
        revokeAttachmentObjectUrls([item]);
        item.objectUrl = null;
        item.kind = 'file';
      }
      item.block = `> 📎 **첨부 파일**: [${item.name}](<${item.downloadUrl}>) (${fmtFileSize(item.size)})`;
      renderFiles();
      toast(`📦 ${item.name} 파일 첨부됨 (${fmtFileSize(item.size)} · HUB)`);
    }
  } catch (err) {
    if (expectedChannelId !== state.activeChannelId || !files.some((f) => f.id === item.id)) {
      return;
    }
    item.status = 'error';
    item.error = err?.message || '업로드 실패';
    renderFiles();
    toast(`파일 첨부 실패: ${item.error}`, true);
  }
}

async function attach(list) {
  const ch = getActiveChannel();
  const chId = state.activeChannelId;
  if (!ch || !chId) return;

  const MAX_ANY_FILE_BYTES = 256 * 1024 * 1024;

  for (const f of Array.from(list || [])) {
    if (f.size === 0) {
      toast(`${f.name || '빈 파일'}: 0바이트 파일은 첨부할 수 없습니다.`, true);
      continue;
    }
    if (f.size > MAX_ANY_FILE_BYTES) {
      toast(`${f.name}: 파일 크기가 256 MB 제한을 초과했습니다.`, true);
      continue;
    }

    const rawExt = f.name?.match(/\.([a-z0-9]+)$/i)?.[1] || '';

    // 1. Raster images (<= 20 MB): instant thumbnail + Codex Vision upload
    if (isSupportedImageFile(f) && f.size <= 20 * 1024 * 1024) {
      const currentImages = files.filter((x) => x.kind === 'image').length;
      if (currentImages >= 6) {
        toast('이미지는 한 번에 최대 6장까지 첨부할 수 있습니다.', true);
        continue;
      }
      const ext = (rawExt || f.type?.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const fallbackName =
        f.name && f.name.trim()
          ? f.name
          : `screenshot-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.${ext}`;
      const item = {
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'image',
        name: fallbackName,
        ext: ext.toUpperCase(),
        langExt: ext.toLowerCase(),
        size: f.size,
        mime: f.type || `image/${ext}`,
        nodeId: ch.nodeId || 'mac',
        objectUrl: URL.createObjectURL(f),
        previewUrl: null,
        downloadUrl: null,
        remotePath: null,
        dims: '',
        status: 'uploading',
        error: '',
        block: '',
      };
      files.push(item);
      renderFiles();
      uploadNodeFileAttachment(f, item, chId);
      continue;
    }

    // 2. Small UTF-8 text/code files (<= 512 KB total inline): keep instant inline preview + syntax highlight
    const textBytesUsed = files.filter((v) => v.kind === 'text').reduce((n, v) => n + v.size, 0);
    if (!isLikelyBinaryFile(f) && f.size + textBytesUsed <= 512 * 1024) {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer());
        if (chId !== state.activeChannelId) return;
        if (!text.includes('\0')) {
          const fence = '`'.repeat(
            Array.from(text.matchAll(/`+/g)).reduce((n, m) => Math.max(n, m[0].length + 1), 3)
          );
          const ext = rawExt || 'text';
          const lines = text ? text.split(/\r?\n/).length : 0;
          const snippet =
            text
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean)
              ?.slice(0, 72) || '';
          const item = {
            id: `txt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            kind: 'text',
            name: f.name,
            ext: ext.toUpperCase(),
            langExt: ext.toLowerCase(),
            size: f.size,
            lines,
            snippet,
            rawText: text,
            status: 'ready',
            block: `> 📎 **첨부 파일**: \`${f.name}\` (${fmtFileSize(f.size)} · ${lines}줄)\n\n${fence}${ext}\n${text}\n${fence}`,
          };
          files.push(item);
          renderFiles();
          toast(`📎 ${f.name} 첨부됨 (${fmtFileSize(f.size)} · ${lines}줄)`);
          continue;
        }
      } catch {
        // Non-UTF-8 binary file — fall through to universal node upload!
      }
    }

    // 3. Any other file (APK, ZIP, PDF, media, binary, large logs >512 KB, up to 256 MB): stream-upload to target node!
    const currentUploaded = files.filter((x) => x.kind === 'file' || x.kind === 'image').length;
    if (currentUploaded >= 10) {
      toast('업로드 파일은 한 번에 최대 10개까지 첨부할 수 있습니다.', true);
      continue;
    }
    const ext = rawExt || 'FILE';
    const fileName = f.name && f.name.trim() ? f.name : `file-${Date.now()}`;
    const item = {
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'file',
      name: fileName,
      ext: ext.toUpperCase(),
      langExt: ext.toLowerCase(),
      size: f.size,
      mime: f.type || 'application/octet-stream',
      nodeId: ch.nodeId || 'mac',
      objectUrl: null,
      previewUrl: null,
      downloadUrl: null,
      remotePath: null,
      status: 'uploading',
      error: '',
      block: '',
    };
    files.push(item);
    renderFiles();
    uploadNodeFileAttachment(f, item, chId);
  }
}

$('btn-attach-preview-remove')?.addEventListener('click', () => {
  if (previewAttachId) {
    removeAttachmentById(previewAttachId);
    previewAttachId = null;
  }
  closeModals();
});

$('attach').onclick = () => $('upload').click();
$('upload').onchange = (e) => {
  attach(e.target.files);
  e.target.value = '';
};

let fileDragDepth = 0;
function isFileDragEvent(e) {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
}
function hideDropzoneOverlay() {
  fileDragDepth = 0;
  $('dropzone-overlay')?.classList.add('hidden');
}

document.addEventListener('dragenter', (e) => {
  if (!isFileDragEvent(e)) return;
  e.preventDefault();
  fileDragDepth++;
  $('dropzone-overlay')?.classList.remove('hidden');
});
document.addEventListener('dragover', (e) => {
  if (!isFileDragEvent(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', (e) => {
  if (!isFileDragEvent(e)) return;
  fileDragDepth = Math.max(0, fileDragDepth - 1);
  if (fileDragDepth === 0) $('dropzone-overlay')?.classList.add('hidden');
});
document.addEventListener('drop', (e) => {
  if (!isFileDragEvent(e)) return;
  e.preventDefault();
  hideDropzoneOverlay();
  attach(e.dataTransfer.files);
});
window.addEventListener('blur', hideDropzoneOverlay);

input.onpaste = (e) => {
  const dtFiles = e.clipboardData?.files?.length
    ? Array.from(e.clipboardData.files)
    : Array.from(e.clipboardData?.items || [])
        .filter((it) => it.kind === 'file')
        .map((it) => it.getAsFile())
        .filter(Boolean);
  if (dtFiles.length) {
    e.preventDefault();
    attach(dtFiles);
  }
};
async function jump(id) {
  const ch = state.activeChannelId;
  if (state.messageSearch) {
    $('msg-search-input').value = state.messageSearch = '';
    renderMessages();
  }
  while (!historyList().some((m) => m.id === id) && state.hasMoreByChannel.get(ch)) {
    const top = historyList()[0];
    await loadOlderMessages();
    if (ch !== state.activeChannelId) return;
    if (top === historyList()[0]) break;
  }
  const row = document.querySelector('[data-msg-id="' + CSS.escape(id) + '"]');
  if (!row) return toast('원본 메시지를 찾을 수 없습니다.', true);
  unlockBottomFollow({ graceMs: 600 });
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  flashJumpTarget(row);
}
let panelVersion = 0,
  choices = [],
  index = 0;
function hidePanel() {
  panel.hidden = true;
  panelVersion++;
  panel.dataset.mode = '';
  choices = [];
}
function place(anchor, mode) {
  panel.hidden = false;
  panel.dataset.mode = mode;
  const r =
    anchor && typeof anchor.getBoundingClientRect === 'function'
      ? anchor.getBoundingClientRect()
      : {
          left: Number(anchor?.x ?? anchor?.left ?? 16),
          top: Number(anchor?.y ?? anchor?.top ?? 16),
          bottom: Number(anchor?.y ?? anchor?.bottom ?? 16),
        };
  panel.style.left = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, r.left)) + 'px';
  panel.style.top =
    Math.max(
      8,
      Math.min(innerHeight - panel.offsetHeight - 8, mode === 'suggest' ? r.top - panel.offsetHeight - 8 : r.bottom + 5)
    ) + 'px';
}
function safely(fn) {
  Promise.resolve()
    .then(fn)
    .catch((e) => toast(e.message, true));
}
function menu(anchor, items, header = '', mode = 'menu') {
  if (state.modelPopoverOpen) {
    state.modelPopoverOpen = false;
    renderModelPopover();
  }
  if (state.readingPopoverOpen) {
    state.readingPopoverOpen = false;
    renderReadingPopover();
  }
  hidePanel();
  choices = items;
  index = 0;
  panel.innerHTML = header;
  draw(panel, items);
  place(anchor, mode);
}
function draw(container, items) {
  items.forEach(([label, fn, icon = '', rawHtml = false], i) => {
    const b = document.createElement('button');
    b.className = rawHtml ? 'option cmd-option' : 'option';
    b.innerHTML = icon + (rawHtml ? label : '<span>' + esc(label) + '</span>');
    b.onclick = (e) => {
      e.stopPropagation();
      hidePanel();
      $('switcher').close();
      safely(fn);
    };
    container.append(b);
  });
  selectOption(container, 0);
}
function selectOption(container, i) {
  const buttons = container.querySelectorAll('.option');
  buttons[index]?.classList.remove('selected');
  index = (i + buttons.length) % buttons.length || 0;
  buttons[index]?.classList.add('selected');
  buttons[index]?.scrollIntoView({ block: 'nearest' });
}
async function pins(forceRefresh = false) {
  const ch = getActiveChannel();
  if (!ch) return;
  if (!forceRefresh && panel.dataset.mode === 'pins' && !panel.hidden) {
    hidePanel();
    return;
  }
  if (panel.dataset.mode !== 'pins') hidePanel();
  const version = ++panelVersion;
  const { pins: pinnedList } = await api('/api/channels/' + encodeURIComponent(ch.id) + '/pins');
  if (version !== panelVersion || ch.id !== state.activeChannelId) return;
  const emptyHtml = pinnedList.length
    ? ''
    : '<p class="panel-empty">아직 고정된 메시지가 없습니다. 메시지 위 📌 버튼으로 고정할 수 있습니다.</p>';
  menu(
    $('pins'),
    pinnedList.map((m) => [m.authorName + ' · ' + m.content.slice(0, 100), () => jump(m.id)]),
    '<h3>📌 고정된 메시지 (' + pinnedList.length + ')</h3>' + emptyHtml,
    'pins'
  );
}
function refreshPins() {
  if (panel.dataset.mode === 'pins' && !panel.hidden) safely(() => pins(true));
}
$('pins').onclick = () => safely(() => pins(false));
function resetThread(ch, model = null) {
  if (ch && confirm((model || ch.name) + ' 스레드를 초기화합니까?'))
    return api('/api/channels/' + encodeURIComponent(ch.id) + '/reset-thread', { method: 'POST', body: { model } });
}
function isLocalBrowserHost() {
  return ['127.0.0.1', 'localhost', '::1'].includes(String(location.hostname || '').toLowerCase());
}

function toAbsoluteHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl.trim(), location.origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

async function openInExternalBrowser(rawUrl, { forceHost = false } = {}) {
  const absUrl = toAbsoluteHttpUrl(rawUrl);
  if (!absUrl) {
    toast('열 수 없는 URL 형식입니다.', true);
    return;
  }
  if (forceHost || isLocalBrowserHost()) {
    try {
      await api('/api/open-external', { method: 'POST', body: { url: absUrl } });
      toast(forceHost && !isLocalBrowserHost() ? 'Mac 기본 브라우저에서 열었습니다.' : '외부 브라우저에서 열었습니다.');
      return;
    } catch (err) {
      if (forceHost) {
        toast(`외부 브라우저 실행 실패: ${err.message}`, true);
        return;
      }
      // Fallback to new tab if host opener fails
    }
  }
  window.open(absUrl, '_blank', 'noopener,noreferrer');
}

function triggerDirectDownload(rawUrl, fileName = '') {
  const absUrl = toAbsoluteHttpUrl(rawUrl);
  if (!absUrl) return;
  const a = document.createElement('a');
  a.href = absUrl;
  if (fileName) a.download = fileName;
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function extractContextLinkTarget(target) {
  if (!target?.closest) return null;
  // 1. Explicit anchor link (external markdown links, download buttons, lightbox open link)
  const anchor = target.closest('a[href]');
  if (anchor && anchor.closest('#message-list, #modal-reader, #lightbox-overlay')) {
    const absUrl = toAbsoluteHttpUrl(anchor.getAttribute('href'));
    if (absUrl) {
      const card = anchor.closest('[data-file-card]');
      const copyPath = card?.querySelector('[data-copy-path]')?.dataset?.copyPath || null;
      const isDownloadLink = anchor.hasAttribute('download') || anchor.classList.contains('file-link-dl') || anchor.classList.contains('md-file-dl-btn');
      return {
        kind: isDownloadLink ? 'file' : 'url',
        url: absUrl,
        downloadUrl: isDownloadLink ? absUrl : null,
        fileName: anchor.getAttribute('download') || '',
        copyPath,
      };
    }
  }

  // 2. Local image card / image link chip
  const imgTrigger = target.closest('[data-lightbox-src]');
  if (imgTrigger) {
    const absUrl = toAbsoluteHttpUrl(imgTrigger.dataset.lightboxSrc);
    const dlUrl = toAbsoluteHttpUrl(imgTrigger.dataset.lightboxDownload || imgTrigger.dataset.lightboxSrc);
    if (absUrl) {
      return {
        kind: 'media',
        url: absUrl,
        downloadUrl: dlUrl,
        fileName: imgTrigger.dataset.lightboxCaption || '',
        copyPath: imgTrigger.dataset.lightboxRaw || null,
      };
    }
  }

  // 3. Local file link chip or file gallery card
  const fileChip = target.closest('.file-link-chip[data-copy-path]');
  if (fileChip) {
    const siblingDl = fileChip.parentElement?.querySelector('.file-link-dl');
    const dlUrl = toAbsoluteHttpUrl(siblingDl?.getAttribute('href'));
    if (dlUrl) {
      return {
        kind: 'file',
        url: dlUrl,
        downloadUrl: dlUrl,
        fileName: siblingDl?.getAttribute('download') || '',
        copyPath: fileChip.dataset.copyPath || null,
      };
    }
  }
  const fileCard = target.closest('[data-file-card][data-file-url]');
  if (fileCard) {
    const dlUrl = toAbsoluteHttpUrl(fileCard.dataset.fileUrl);
    if (dlUrl) {
      return {
        kind: 'file',
        url: dlUrl,
        downloadUrl: dlUrl,
        fileName: fileCard.querySelector('.md-file-card-name')?.textContent?.trim() || '',
        copyPath: fileCard.querySelector('[data-copy-path]')?.dataset?.copyPath || null,
      };
    }
  }

  // 4. Inline <code> containing a direct http(s) URL (e.g., `https://...`)
  const codeEl = target.closest('.msg-content code, #reader-body code');
  if (codeEl && !codeEl.closest('pre')) {
    const text = (codeEl.textContent || '').trim();
    if (/^https?:\/\/[^\s<>]+$/i.test(text)) {
      const absUrl = toAbsoluteHttpUrl(text);
      if (absUrl) {
        return { kind: 'url', url: absUrl, downloadUrl: null, fileName: '', copyPath: null };
      }
    }
  }
  return null;
}

function formatLinkMenuHeader(url, copyPath = null) {
  let label = copyPath || url;
  if (!copyPath) {
    try {
      const u = new URL(url);
      label = u.host + (u.pathname !== '/' ? u.pathname : '') + (u.search ? u.search : '');
    } catch {
      label = url;
    }
  }
  const short = label.length > 48 ? label.slice(0, 45) + '…' : label;
  return `<div class="ctx-link-header" title="${esc(copyPath || url)}">${esc(short)}</div>`;
}

document.addEventListener('contextmenu', (e) => {
  // Hold Shift + Right-Click to always access the browser's native menu
  if (e.shiftKey) return;

  const linkInfo = extractContextLinkTarget(e.target);
  if (linkInfo) {
    e.preventDefault();
    const isLocal = isLocalBrowserHost();
    const items = [];
    if (isLocal) {
      items.push(['🌐 외부 브라우저로 열기', () => openInExternalBrowser(linkInfo.url)]);
      items.push(['↗ 새 탭에서 열기', () => window.open(linkInfo.url, '_blank', 'noopener,noreferrer')]);
    } else {
      items.push(['🌐 외부 브라우저(새 탭)로 열기', () => window.open(linkInfo.url, '_blank', 'noopener,noreferrer')]);
      const hubLocalNode = state.nodes.find((n) => n.transport === 'stdio');
      if (hubLocalNode?.os === 'macos') {
        items.push(['💻 Mac 기본 브라우저로 보내기', () => openInExternalBrowser(linkInfo.url, { forceHost: true })]);
      }
    }
    if (linkInfo.downloadUrl && linkInfo.kind !== 'url') {
      items.push(['⬇ 파일 다운로드', () => triggerDirectDownload(linkInfo.downloadUrl, linkInfo.fileName)]);
    }
    if (linkInfo.copyPath) {
      items.push([
        '📋 경로 복사',
        () => copyText(linkInfo.copyPath, '경로를 복사했습니다.'),
      ]);
    }
    items.push([
      '📋 링크 주소 복사',
      () => copyText(linkInfo.url, '링크 주소를 복사했습니다.'),
    ]);
    menu({ x: e.clientX, y: e.clientY }, items, formatLinkMenuHeader(linkInfo.url, linkInfo.copyPath), 'link-menu');
    return;
  }

  const el = e.target.closest('[data-channel-id]');
  if (!el) return;
  e.preventDefault();
  const ch = state.channels.find((c) => c.id === el.dataset.channelId);
  if (!ch) return;
  const path = '/api/channels/' + encodeURIComponent(ch.id);
  menu({ x: e.clientX, y: e.clientY }, [
    [
      '이름 변경',
      () => {
        const name = prompt('새 채널 이름', ch.name)?.trim();
        if (name) return api(path, { method: 'PATCH', body: { name } });
      },
    ],
    ['📦 컨텍스트 압축 핸드오프', () => openHandoffModal(ch)],
    ['스레드 초기화', () => resetThread(ch)],
    ['Markdown 내보내기', () => window.open(path + '/export', '_blank')],
    [
      '채널 삭제',
      () => {
        if (confirm(ch.name + ' 채널을 삭제합니까?')) return api(path, { method: 'DELETE' });
      },
    ],
  ]);
});
document.addEventListener('click', (e) => {
  const el = e.target;
  if (!panel.contains(el) && !el.closest('#pins,#quick,#switcher')) hidePanel();
  const spoiler = el.closest('.spoiler');
  if (spoiler) {
    const revealed = spoiler.classList.toggle('revealed');
    if (spoiler.dataset.spoilerKey) {
      if (revealed) state.revealedSpoilers.add(spoiler.dataset.spoilerKey);
      else state.revealedSpoilers.delete(spoiler.dataset.spoilerKey);
    }
  }
  const ref = el.closest('[data-jump]');
  if (ref) return safely(() => jump(ref.dataset.jump));
  const member = el.closest('[data-kind].member-row,[data-model-profile]');
  if (member) {
    const model = member.dataset.modelProfile;
    return showProfile(member, {
      model,
      authorKind: member.dataset.kind || (isAgyModel(model) ? 'agy' : 'codex'),
      authorName: member
        .querySelector('.member-name')
        .textContent.trim()
        .replace(/(MCP|YOU)$/, '')
        .trim(),
    });
  }
  const row = el.closest('[data-msg-id]');
  if (!row) return;
  const m = historyList().find((v) => v.id === row.dataset.msgId);
  if (!m) return;
  if (el.closest('.avatar,.msg-author')) return showProfile(el, m);
  const a = el.closest('[data-action]')?.dataset.action,
    emoji = el.closest('[data-emoji]')?.dataset.emoji;
  if (!a && !emoji) return;
  if (a === '답장') return setReply(m);
  const url = '/api/messages/' + encodeURIComponent(m.id);
  if (a === '삭제') {
    if (confirm('메시지를 삭제합니까?')) safely(() => api(url, { method: 'DELETE' }));
    return;
  }
  safely(() =>
    api(url + (a === '📌' ? '/pin' : '/react'), { method: 'POST', body: { actorId: 'owner', emoji: emoji || a } })
  );
});

function modelIds() {
  const ch = getActiveChannel();
  return [
    ...new Set([
      ...getChannelModels(ch),
      ...getCatalogForNode(ch?.nodeId).map((m) => m.id),
      ...historyList()
        .map((m) => m.model)
        .filter(Boolean),
    ]),
  ];
}
function targets(text) {
  const ids = modelIds(),
    result = new Set();
  const plain = text.replace(/(`{3,})[\s\S]*?\1|`[^`\n]*`|^>.*$/gm, '');
  for (const [, name] of plain.matchAll(/(?:^|\s)@([\w:.-]+)/g)) {
    const key = name.replace(/\.$/, '').toLowerCase();
    if (key === 'all') {
      const activeCh = getActiveChannel();
      if (activeCh?.triggerMode === 'mention' || (activeCh?.participants || []).length > 0) return [];
      return getChannelModels(activeCh);
    }
    const id =
      ids.find((v) => v.toLowerCase() === key) || ids.find((v) => v.replace(/^agy:/, '').toLowerCase() === key);
    if (id) result.add(id);
  }
  return [...result];
}
function insert(text, start = input.selectionStart, end = input.selectionEnd) {
  input.setRangeText(text, start, end, 'end');
  input.focus();
  input.dispatchEvent(new Event('input'));
}
function preferences() {
  const compact = localStorage.messageDensity === 'compact',
    muted = localStorage.soundMuted === 'true';
  document.body.classList.toggle('compact', compact);
  $('density').title = compact ? '메시지 밀도: 컴팩트 (클릭하여 여유로)' : '메시지 밀도: 여유 (클릭하여 컴팩트로)';
  $('density').classList.toggle('active', compact);
  $('density').innerHTML = compact
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 10h16M4 14h16M4 18h16"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
  $('sound').innerHTML = muted
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
  $('sound').classList.toggle('muted-btn', muted);
  $('sound').title = muted ? '알림음 꺼짐 (클릭하여 켜기)' : '알림음 켜짐 (클릭하여 끄기)';
}
$('density').onclick = () => {
  localStorage.messageDensity = localStorage.messageDensity === 'compact' ? 'cozy' : 'compact';
  preferences();
};
$('sound').onclick = () => setSound(localStorage.soundMuted === 'true');
preferences();

function setSound(enabled) {
  localStorage.soundMuted = String(!enabled);
  preferences();
  if (enabled) {
    enableAudio();
    chime('completed', { force: true });
  }
  toast(enabled ? '알림음을 켰습니다.' : '알림음을 껐습니다.');
}

let audio;
let lastChimeAt = -Infinity;
function getAudio() {
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (Context && (!audio || audio.state === 'closed')) audio = new Context();
    return audio;
  } catch {
    return null;
  }
}

function enableAudio() {
  if (localStorage.soundMuted === 'true') return;
  const ctx = getAudio();
  if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
}
document.addEventListener('pointerdown', enableAudio);
document.addEventListener('keydown', enableAudio);

function chime(kind = 'completed', { force = false } = {}) {
  if (!force && localStorage.soundMuted === 'true') return;
  const ctx = getAudio();
  if (!ctx) {
    if (force) toast('이 브라우저에서 알림음을 재생할 수 없습니다.', true);
    return;
  }
  const play = () => {
    // Several completions may be waiting for the same user gesture to resume audio.
    const now = performance.now();
    if (!force && (localStorage.soundMuted === 'true' || now - lastChimeAt < 400)) return;
    lastChimeAt = now;
    const failed = kind === 'failed';
    const notes = failed ? [440, 330] : [659.25, 830.61, 987.77];
    const start = ctx.currentTime;
    notes.forEach((hz, i) => {
      const at = start + i * 0.115;
      const end = at + (failed ? 0.4 : 0.62);
      for (const [type, frequency, peak] of [
        ['sine', hz, failed ? 0.13 : 0.16],
        ['triangle', hz * 2, 0.02],
      ]) {
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = type;
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(peak, at + 0.016);
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
        oscillator.connect(gain).connect(ctx.destination);
        oscillator.start(at);
        oscillator.stop(end);
      }
    });
  };
  if (ctx.state === 'suspended') ctx.resume().then(play).catch(() => {});
  else play();
}
document.onvisibilitychange = () => {
  if (!document.hidden) {
    backgroundCount = 0;
    document.title = pageTitle;
    if (!state.wsConnected) {
      connectWs();
    } else if (state.activeChannelId) {
      const ch = getActiveChannel();
      const hasStreaming = (state.messagesByChannel.get(state.activeChannelId) || []).some((m) => m.status === 'streaming');
      if (ch?.running || hasStreaming) refreshActiveChannel({ preserveScroll: true });
    }
  }
};
function pickModels() {
  state.modelPopoverOpen = true;
  renderModelPopover();
}
const SANDBOX_LABELS = { 'read-only': '읽기 전용', 'workspace-write': '작업폴더 쓰기', 'danger-full-access': '전체 권한' };
const APPROVAL_LABELS = { 'on-request': '필요 시 승인 요청', never: '자동 승인 (묻지 않음)', untrusted: '미신뢰 명령만 승인' };

async function loadSkillsForChannel(ch = getActiveChannel(), force = false) {
  if (!ch) return [];
  const key = `${ch.nodeId}:${ch.cwd || ''}`;
  if (!force && state.skillsByKey.has(key)) return state.skillsByKey.get(key);
  try {
    const { skills } = await api(`/api/skills?node=${encodeURIComponent(ch.nodeId)}&cwd=${encodeURIComponent(ch.cwd || '')}`);
    state.skillsByKey.set(key, skills || []);
    return skills || [];
  } catch {
    return [];
  }
}

function getCachedSkills(ch = getActiveChannel()) {
  if (!ch) return [];
  return state.skillsByKey.get(`${ch.nodeId}:${ch.cwd || ''}`) || [];
}

function fillComposerPrefix(prefix) {
  const lead = String(input.value || '').match(/^(?:@[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}\s+)+/u)?.[0] || '';
  const next = `${lead}${prefix}`;
  input.value = next;
  input.focus();
  input.setSelectionRange(next.length, next.length);
  input.dispatchEvent(new Event('input'));
}

function fmtCmdOption(cat, catCls, name, argsHint, desc) {
  const html = `<div class="cmd-opt-main"><div class="cmd-opt-top"><span>${esc(name)}</span>${argsHint ? `<span class="cmd-opt-args">${esc(argsHint)}</span>` : ''}</div><div class="cmd-opt-desc">${esc(desc)}</div></div>`;
  const badge = `<span class="cmd-cat ${catCls}">${cat}</span>`;
  return { html, badge };
}

function soundCommand(arg) {
  switch (arg.toLowerCase()) {
    case 'on': return setSound(true);
    case 'off': return setSound(false);
    case 'test': return chime('completed', { force: true });
    default:
      menu($('composer-box'), [
        ['알림음 켜기 (on)', () => setSound(true)],
        ['알림음 끄기 (off)', () => setSound(false)],
        ['알림음 미리듣기 (test)', () => soundCommand('test')],
      ]);
  }
}

async function notifyCommand(arg) {
  const action = arg.toLowerCase();
  if (action === 'off') {
    localStorage.osNotifyMuted = 'true';
    return toast('OS 알림을 껐습니다.');
  }
  if (action !== 'on' && action !== 'test') {
    return menu($('composer-box'), [
      ['브라우저 OS 알림 켜기 (on)', () => notifyCommand('on')],
      ['브라우저 OS 알림 끄기 (off)', () => notifyCommand('off')],
      ['완료 카드와 OS 알림 테스트 (test)', () => notifyCommand('test')],
    ]);
  }

  const ch = getActiveChannel();
  const sample = turnNotice({
    channelId: ch?.id,
    nodeId: ch?.nodeId,
    model: getChannelModels(ch)[0],
    status: 'completed',
    durationMs: 3200,
    content: 'AgentCord 테스트 알림입니다. 작업이 끝나면 여기에 응답 미리보기가 표시됩니다.',
  });
  if (action === 'test') showTurnCard(sample);
  if (!('Notification' in window)) return toast('이 환경에서는 브라우저 OS 알림을 사용할 수 없습니다.', true);
  let permission = Notification.permission;
  if (action === 'on' && permission === 'default') permission = await Notification.requestPermission();
  if (permission === 'denied') {
    return toast('OS 알림이 차단되었습니다. 브라우저 사이트 설정에서 알림을 허용하세요.', true);
  }
  if (permission !== 'granted') return toast('OS 알림을 사용하려면 /notify on으로 권한을 허용하세요.');
  if (action === 'on') {
    localStorage.osNotifyMuted = 'false';
    toast('백그라운드 OS 알림을 켰습니다.');
  }
  showOsNotification(sample, true);
}

const slashSpecs = [
  // A. Execution modes & workflows (handled by HubEngine)
  { name: 'plan', cat: 'MODE', args: '<요청>', desc: '읽기 전용 설계·계획 수립 (파일 수정 금지)', promptMode: true },
  { name: 'goal', cat: 'MODE', args: '[라운드] [--verify "cmd"] [--critic 모델] [--no-critic] <목표 | stop | status>', desc: '15라운드 자율 달성 + 체크리스트·검증명령·독립 Critic 게이트', promptMode: true },
  { name: 'relay', cat: 'MODE', args: '[턴수] <주제>', desc: '2개+ 모델 자동 티키타카 핑퐁 대화 (기본 4턴)', promptMode: true },
  { name: 'boost', cat: 'MODE', args: '<요청>', desc: '이번 턴만 최고 effort로 심층 분석·검증', promptMode: true },
  { name: 'review', cat: 'MODE', args: '[브랜치 | 커밋 | 지시]', desc: '읽기 전용 코드 리뷰 (기본: 미커밋 변경분)', promptMode: true, allowEmpty: true },
  { name: 'grill-me', cat: 'MODE', args: '<주제>', desc: '구현 전 쟁점·트레이드오프 날카로운 질문 인터뷰', promptMode: true },
  { name: 'debug', cat: 'MODE', args: '<증상/에러>', desc: '근거 수집 → 가설 → 최소 수정 RCA 디버깅', promptMode: true },
  { name: 'teamwork', cat: 'MODE', args: '<작업>', desc: '채널 모델들에 설계/보안/UX 역할 분담 병렬 실행', promptMode: true },
  { name: 'tldr', cat: 'MODE', args: '[초점]', desc: '현재 채널 대화 핵심 요약 · 체크리스트 (/summarize)', promptMode: true, allowEmpty: true, aliases: ['summarize'] },
  // C. Skills
  { name: 'skill', cat: 'SKILL', args: '<스킬명> [요청]', desc: '설치된 SKILL.md 지침 주입 실행 ($스킬명 단축 가능)', promptMode: true },
  // B. Native thread controls
  {
    name: 'import',
    cat: 'THREAD',
    args: '[threadId]',
    desc: '기존 Codex 세션 목록 열기 또는 threadId로 바로 불러오기 (/resume)',
    aliases: ['resume'],
    run: async (arg) => {
      const tid = String(arg || '').trim();
      if (!tid) {
        openImportCodexModal();
        return;
      }
      const activeCh = getActiveChannel();
      const nodeId = activeCh?.nodeId || state.nodes.find((n) => n.enabled && n.codexStatus === 'online')?.id || null;
      toast(`📥 Codex 세션(${tid.slice(0, 12)}…) 불러오는 중...`);
      try {
        const res = await api('/api/codex-threads/import', {
          method: 'POST',
          body: { nodeId, threadId: tid, createNew: true, includeHistory: true },
        });
        if (res?.channel?.id) {
          upsertChannelLocal(res.channel);
          await selectChannel(res.channel.id);
          toast(`📥 #${res.channel.name} 로 기존 Codex 세션(${res.importedTurns || 0}턴)을 불러왔습니다.`);
        }
      } catch (err) {
        toast(`세션 불러오기 실패: ${err.message}`, true);
      }
    },
  },
  {
    name: 'compact',
    cat: 'THREAD',
    args: '',
    desc: '대화 맥락을 유지하며 컨텍스트 요약 압축',
    run: async () => {
      const ch = getActiveChannel();
      if (!ch) return;
      toast('컨텍스트 압축을 요청 중입니다...');
      await api(`/api/channels/${encodeURIComponent(ch.id)}/compact`, { method: 'POST', body: {} });
    },
  },
  {
    name: 'handoff',
    cat: 'THREAD',
    args: '[#대상채널 | --new 새채널] [--node win] [--model 모델] [--local] [--autogoal] [--run] [지시]',
    desc: '현재 채널 컨텍스트를 압축해 다른 세션/새 채널로 인계 (인자 없으면 모달 열기)',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      if (!arg.trim()) {
        openHandoffModal(ch);
        return;
      }
      toast('📦 컨텍스트 압축 핸드오프 실행 중...');
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/send`, {
        method: 'POST',
        body: { authorKind: 'owner', authorName: 'Owner', message: `/handoff ${arg.trim()}`, wait: false },
      });
      if (res?.targetChannel?.id) {
        upsertChannelLocal(res.targetChannel);
        await selectChannel(res.targetChannel.id);
        const pct = res?.stats?.compressionPct ?? 0;
        toast(
          res.started
            ? `🚀 #${res.targetChannel.name} 로 ${pct}% 압축 인계 후 바로 실행을 시작했습니다.`
            : `📦 #${res.targetChannel.name} 로 ${pct}% 압축 인계 완료`
        );
      }
    },
  },
  {
    name: 'fork',
    cat: 'THREAD',
    args: '[새 채널명]',
    desc: '현재 채널과 Codex 스레드를 새 채널로 분기',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const { channel } = await api(`/api/channels/${encodeURIComponent(ch.id)}/fork`, {
        method: 'POST',
        body: { name: arg || undefined },
      });
      await selectChannel(channel.id);
      toast(`#${channel.name} 채널로 분기했습니다.`);
    },
  },
  {
    name: 'undo',
    cat: 'THREAD',
    args: '',
    desc: '직전 Codex 턴 이전 상태로 스레드 되돌리기',
    run: async () => {
      const ch = getActiveChannel();
      if (!ch) return;
      if (!confirm('직전 Codex 턴 이전 상태로 스레드를 되돌릴까요?')) return;
      await api(`/api/channels/${encodeURIComponent(ch.id)}/undo`, { method: 'POST', body: {} });
      toast('직전 Codex 턴으로 되돌렸습니다.');
    },
  },
  {
    name: 'checkpoint',
    cat: 'THREAD',
    args: '',
    desc: '현재 채널 진행·중단 상태와 누적 활동 체크포인트 기록',
    run: async () => {
      const ch = getActiveChannel();
      if (!ch) return;
      const cp = await api(`/api/channels/${encodeURIComponent(ch.id)}/checkpoint`);
      await api(`/api/channels/${encodeURIComponent(ch.id)}/send`, {
        method: 'POST',
        body: { authorKind: 'system', authorName: 'System', message: cp.markdown, noteOnly: true },
      });
      toast('채널 체크포인트를 기록했습니다.');
    },
  },
  { name: 'clear', cat: 'THREAD', args: '', desc: '스레드 초기화 (새 컨텍스트 시작)', run: () => resetThread(getActiveChannel()) },
  { name: 'stop', cat: 'THREAD', args: '', desc: '실행 중인 턴 · GOAL · RELAY 즉시 중단', run: () => $('btn-stop-turn').click() },
  {
    name: 'queue',
    cat: 'THREAD',
    args: '[메시지 | clear | pause | resume]',
    desc: '채팅 대기열 추가 · 일시정지 · 재개 · 비우기',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const trimmed = arg.trim();
      const lower = trimmed.toLowerCase();
      if (lower === 'clear') {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue`, { method: 'DELETE' });
        return toast('대기열을 모두 비웠습니다.');
      }
      if (lower === 'pause') {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/pause`, { method: 'POST', body: { paused: true } });
        return toast('대기열 자동 실행을 일시정지했습니다.');
      }
      if (lower === 'resume' || lower === 'run') {
        await api(`/api/channels/${encodeURIComponent(ch.id)}/queue/pause`, { method: 'POST', body: { paused: false } });
        return toast('대기열 실행을 재개했습니다.');
      }
      if (trimmed) {
        const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/queue`, {
          method: 'POST',
          body: { authorKind: 'owner', authorName: 'Owner', message: trimmed },
        });
        return toast(res.queued ? `대기열 #${res.position || 1}번에 추가했습니다.` : '바로 실행을 시작했습니다.');
      }
      const cnt = ch.queueCount || 0;
      const paused = Boolean(ch.queuePaused);
      menu($('composer-box'), [
        ['대기열에 새 메시지 추가 (/queue ...)', () => fillComposerPrefix('/queue ')],
        ...(cnt > 0
          ? [
              [
                paused ? `▶ 대기열 재개 (${cnt}건)` : `⏸ 대기열 일시정지 (${cnt}건)`,
                () =>
                  api(`/api/channels/${encodeURIComponent(ch.id)}/queue/pause`, {
                    method: 'POST',
                    body: { paused: !paused },
                  }).then(() => toast(paused ? '대기열을 재개했습니다.' : '대기열을 일시정지했습니다.')),
              ],
              [
                `대기열 전체 비우기 (${cnt}건)`,
                () =>
                  api(`/api/channels/${encodeURIComponent(ch.id)}/queue`, { method: 'DELETE' }).then(() =>
                    toast('대기열을 비웠습니다.')
                  ),
              ],
            ]
          : []),
      ]);
    },
  },
  // Channel controls
  {
    name: 'usage',
    cat: 'CHAN',
    args: '[refresh]',
    desc: 'Codex · Gemini · Claude 계정 잔여 쿼터 및 로컬 토큰 사용량 보기',
    aliases: ['quota'],
    run: async (arg) => {
      const force = ['refresh', 'reload', '1', 'now'].includes(arg.trim().toLowerCase());
      openUsageModal({ force });
    },
  },
  { name: 'model', cat: 'CHAN', args: '', desc: '채널 모델 선택 팝오버 열기', run: pickModels },
  {
    name: 'groupsync',
    cat: 'CHAN',
    args: '[on|off]',
    desc: '단톡방처럼 멀티 모델 간 타 모델 직전 발언 자동 공유 켜기/끄기',
    aliases: ['sync', 'group'],
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const val = arg.trim().toLowerCase();
      if (['on', 'true', '1'].includes(val)) return setChannelGroupSync(ch, true);
      if (['off', 'false', '0'].includes(val)) return setChannelGroupSync(ch, false);
      if (val === 'toggle') return setChannelGroupSync(ch, ch.groupSync === false);
      const cur = ch.groupSync !== false;
      menu($('composer-box'), [
        [`💬 단톡 공유 켜기 (on${cur ? ' · 현재 활성' : ''})`, () => setChannelGroupSync(ch, true)],
        [`독립 비교 모드로 끄기 (off${!cur ? ' · 현재 활성' : ''})`, () => setChannelGroupSync(ch, false)],
      ]);
    },
  },
  {
    name: 'autogoal',
    cat: 'CHAN',
    args: '[on|off]',
    desc: '이 채널의 오토 GOAL 모드 켜기/끄기 (일반 메시지도 자율 완료·독립 검증)',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const val = arg.trim().toLowerCase();
      if (['on', 'true', '1'].includes(val)) return setChannelAutoGoal(ch, true);
      if (['off', 'false', '0'].includes(val)) return setChannelAutoGoal(ch, false);
      if (val === 'toggle') return setChannelAutoGoal(ch, !ch.autoGoal);
      menu($('composer-box'), [
        [`🎯 오토 GOAL 켜기 (on${ch.autoGoal ? ' · 현재 활성' : ''})`, () => setChannelAutoGoal(ch, true)],
        [`오토 GOAL 끄기 (off${!ch.autoGoal ? ' · 현재 활성' : ''})`, () => setChannelAutoGoal(ch, false)],
      ]);
    },
  },
  {
    name: 'fast',
    cat: 'CHAN',
    args: '[on|off]',
    desc: 'Codex Fast 모드 켜기/끄기 (1.5–2x 속도 · 사용량 증가)',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const val = arg.trim().toLowerCase();
      if (['on', 'fast', 'priority', 'true', '1'].includes(val)) return setChannelFastMode(ch, true);
      if (['off', 'default', 'standard', 'false', '0'].includes(val)) return setChannelFastMode(ch, false);
      if (val === 'toggle') return setChannelFastMode(ch, !isChannelFast(ch));
      menu($('composer-box'), [
        [`⏩ Fast 모드 켜기 (on${isChannelFast(ch) ? ' · 현재 활성' : ''})`, () => setChannelFastMode(ch, true)],
        [`표준 속도로 전환 (off${!isChannelFast(ch) ? ' · 현재 활성' : ''})`, () => setChannelFastMode(ch, false)],
      ]);
    },
  },
  {
    name: 'effort',
    cat: 'CHAN',
    args: '[low|medium|high|...]',
    desc: '추론 강도 변경',
    run: (arg) => {
      const val = arg.trim().toLowerCase();
      const opts = Array.from($('hdr-effort').options);
      if (val && opts.some((o) => o.value === val)) {
        $('hdr-effort').value = val;
        $('hdr-effort').dispatchEvent(new Event('change'));
        return;
      }
      menu(
        $('composer-box'),
        opts.map((o) => [
          o.value,
          () => {
            $('hdr-effort').value = o.value;
            $('hdr-effort').dispatchEvent(new Event('change'));
          },
        ])
      );
    },
  },
  {
    name: 'sandbox',
    cat: 'CHAN',
    args: '[read-only|workspace-write|danger-full-access]',
    desc: '샌드박스 권한 변경',
    run: (arg) => {
      const val = arg.trim().toLowerCase();
      const opts = Object.entries(SANDBOX_LABELS);
      if (val && SANDBOX_LABELS[val]) {
        $('hdr-sandbox').value = val;
        $('hdr-sandbox').dispatchEvent(new Event('change'));
        return;
      }
      menu(
        $('composer-box'),
        opts.map(([k, label]) => [
          `${label} (${k})`,
          () => {
            $('hdr-sandbox').value = k;
            $('hdr-sandbox').dispatchEvent(new Event('change'));
          },
        ])
      );
    },
  },
  {
    name: 'approval',
    cat: 'CHAN',
    args: '[on-request|never|untrusted]',
    desc: '승인 정책 변경',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const val = arg.trim().toLowerCase();
      const apply = async (k) => {
        await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'PATCH', body: { approvalPolicy: k } });
        toast(`승인 정책 → ${APPROVAL_LABELS[k] || k}`);
      };
      if (val && APPROVAL_LABELS[val]) return apply(val);
      menu(
        $('composer-box'),
        Object.entries(APPROVAL_LABELS).map(([k, label]) => [`${label} (${k})`, () => apply(k)])
      );
    },
  },
  {
    name: 'cwd',
    cat: 'CHAN',
    args: '<경로>',
    desc: '채널 작업 디렉터리(CWD) 변경',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const next = arg.trim() || prompt('새 작업 디렉터리 경로', ch.cwd)?.trim();
      if (!next) return;
      await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'PATCH', body: { cwd: next } });
      loadSkillsForChannel({ ...ch, cwd: next }, true);
      toast(`작업 경로 → ${next}`);
    },
  },
  {
    name: 'node',
    cat: 'CHAN',
    args: '[node-id]',
    desc: '채널 실행 노드 전환',
    run: async (arg) => {
      const ch = getActiveChannel();
      if (!ch) return;
      const val = arg.trim().toLowerCase();
      const apply = async (id) => {
        await api(`/api/channels/${encodeURIComponent(ch.id)}`, { method: 'PATCH', body: { nodeId: id } });
        toast(`노드 → ${id.toUpperCase()}`);
      };
      if (val && state.nodes.some((n) => n.id === val)) return apply(val);
      menu(
        $('composer-box'),
        state.nodes.map((n) => [`${n.short} · ${shortNodeTitle(n)}`, () => apply(n.id), osIcon(n)])
      );
    },
  },
  {
    name: 'compare',
    cat: 'CHAN',
    args: '',
    desc: '병렬 비교 프리셋 선택',
    run: () =>
      menu(
        $('composer-box'),
        Array.from(document.querySelectorAll('[data-preset]:not([data-preset="default"])'), (b) => [
          b.textContent.trim(),
          () => b.click(),
        ])
      ),
  },
  { name: 'pins', cat: 'CHAN', args: '', desc: '고정된 메시지 목록', run: () => pins(false) },
  { name: 'export', cat: 'CHAN', args: '', desc: 'Markdown 내보내기', run: () => $('btn-export-md').click() },
  { name: 'density', cat: 'CHAN', args: '', desc: '메시지 밀도(여유/컴팩트) 전환', run: () => $('density').click() },
  {
    name: 'read',
    cat: 'CHAN',
    args: '',
    desc: '읽기 환경 설정 (테마 · 글자 크기 · 읽기 폭 · 효과)',
    run: () => {
      state.readingPopoverOpen = true;
      renderReadingPopover();
    },
  },
  { name: 'zen', cat: 'CHAN', args: '', desc: '집중 읽기 모드 전환 (⌘.)', run: () => toggleZenMode() },
  {
    name: 'theme',
    cat: 'CHAN',
    args: '[warm|classic|midnight]',
    desc: '눈 편한 다크 읽기 테마 전환',
    run: (arg) => {
      const val = arg.trim().toLowerCase();
      const apply = (k) => {
        localStorage.readTheme = k;
        applyReadingPreferences();
        toast(`읽기 테마 → ${READ_THEME_LABELS[k]}`);
      };
      if (val && READ_THEME_LABELS[val]) return apply(val);
      menu(
        $('composer-box'),
        Object.entries(READ_THEME_LABELS).map(([k, label]) => [`${label} (${k})`, () => apply(k)])
      );
    },
  },
  { name: 'notify', cat: 'CHAN', args: '[on|off|test]', desc: '백그라운드 OS 알림 설정 · 완료 카드 테스트', run: notifyCommand },
  { name: 'sound', cat: 'CHAN', args: '[on|off|test]', desc: '작업 완료 알림음 설정 · 미리듣기', run: soundCommand },
];

const commandRows = slashSpecs.map((s) => [
  `/${s.name} · ${s.desc}`,
  () => (s.promptMode ? fillComposerPrefix(`/${s.name} `) : safely(() => s.run(''))),
]);

function runCommand(text) {
  const stripped = String(text || '')
    .trim()
    .replace(/^(?:@[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}\s+)+/u, '');
  const m = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(stripped);
  if (!m) return false;
  const key = m[1].toLowerCase();
  const arg = (m[2] || '').trim();
  const spec = slashSpecs.find((s) => s.name === key || s.aliases?.includes(key));
  if (!spec) return false;

  // Handle /goal stop|status or /relay stop immediately even while channel is running
  if (
    ((spec.name === 'goal' && /^(?:stop|status)$/i.test(arg)) ||
      (spec.name === 'relay' && /^stop$/i.test(arg)))
  ) {
    const sub = arg.toLowerCase();
    input.value = '';
    input.style.height = 'auto';
    hidePanel();
    const ch = getActiveChannel();
    if (ch) {
      safely(() =>
        api(`/api/channels/${encodeURIComponent(ch.id)}/send`, {
          method: 'POST',
          body: { authorKind: 'owner', authorName: 'Owner', message: `/${spec.name} ${sub}`, wait: false },
        }).then((r) => toast(r.content || (sub === 'status' ? '상태를 확인했습니다.' : '중단했습니다.')))
      );
    }
    return true;
  }

  // Prompt-mode commands pass straight through to POST /api/channels/:id/send
  if (spec.promptMode) {
    if (!arg && !spec.allowEmpty) {
      fillComposerPrefix(`/${spec.name} `);
      toast(`/${spec.name} ${spec.args} 형식으로 내용을 입력하세요.`);
      return true;
    }
    return false;
  }

  input.value = '';
  input.style.height = 'auto';
  hidePanel();
  safely(() => spec.run(arg));
  return true;
}

function buildSkillSuggestItems(query, replaceStart, replaceEnd, insertPrefix) {
  const ch = getActiveChannel();
  const skills = getCachedSkills(ch);
  if (skills.length === 0 && ch && !state.skillsByKey.has(`${ch.nodeId}:${ch.cwd || ''}`)) {
    loadSkillsForChannel(ch).then(() => suggest());
  }
  const q = query.toLowerCase();
  return skills
    .filter((s) => s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q))
    .slice(0, 18)
    .map((s) => {
      const { html, badge } = fmtCmdOption(s.scope.toUpperCase(), 'cat-skill', `${insertPrefix}${s.name}`, '', s.description || 'SKILL.md');
      return [html, () => insert(`${insertPrefix}${s.name} `, replaceStart, replaceEnd), badge, true];
    });
}

function suggest() {
  const pos = input.selectionStart,
    part = input.value.slice(0, pos);
  const mention = part.match(/(?:^|\s)(@[\p{L}\p{N}_:.-]*)$/u)?.[1];
  const dollarSkill = part.match(/^(\$[a-zA-Z0-9._-]*)$/)?.[1];
  const slashSkill = part.match(/(?:^|\s)\/skill\s+([a-zA-Z0-9._-]*)$/i);
  const slashCmd = part.match(/^(?:(?:@[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}\s+)*)\/([a-z-]*)$/iu);
  let items = [];
  if (mention && !part.split('\n').at(-1).startsWith('>') && (part.match(/`/g) || []).length % 2 === 0) {
    const q = mention.slice(1).toLowerCase();
    const ch = getActiveChannel();
    const invitedIds = new Set((ch?.participants || []).map((p) => p.nodeId));
    const enabledNodes = state.nodes.filter((n) => n.enabled !== false);
    const orderedNodes = [
      ...enabledNodes.filter((n) => invitedIds.has(n.id)),
      ...enabledNodes.filter((n) => !invitedIds.has(n.id)),
    ];
    const nodeItems = orderedNodes
      .filter((n) => {
        const info = nodeIdentityInfo(n);
        return (
          info.hostname.toLowerCase().includes(q) ||
          n.id.toLowerCase().includes(q) ||
          info.short.toLowerCase().includes(q)
        );
      })
      .map((n) => {
        const info = nodeIdentityInfo(n);
        const tag = info.hostname;
        const suffix = invitedIds.has(n.id) ? ' · 이 방 참여' : '';
        return [
          `@${tag} (@${n.id}${suffix})`,
          () => insert('@' + tag + ' ', pos - mention.length, pos),
          osIcon(n),
        ];
      });
    const specialItems = [];
    if (ch?.orchestrator?.model) {
      const oHandle = getOrchestratorMentionHandle(ch);
      const oLabel = String(ch.orchestrator.label || '설계자').toLowerCase();
      if ('orchestrator'.includes(q) || '설계자'.includes(q) || oLabel.includes(q) || oHandle.toLowerCase().includes(q)) {
        specialItems.push([
          `@${oHandle} (🧭 ${ch.orchestrator.label || '설계자'}${ch.orchestrator.effort ? ` · ${ch.orchestrator.effort}` : ''})`,
          () => insert(`@${oHandle} `, pos - mention.length, pos),
          '🧭',
        ]);
      }
    }
    if ('all'.includes(q)) {
      const allDesc = invitedIds.size > 0 ? `@all (초대된 PC ${invitedIds.size}대 전체)` : '@all (전체 PC)';
      specialItems.push([allDesc, () => insert('@all ', pos - mention.length, pos), '⚡']);
    }
    const modelItems = modelIds()
      .filter((id) => id.toLowerCase().includes(q))
      .map((id) => [
        '@' + id,
        () => insert('@' + id + ' ', pos - mention.length, pos),
        modelAvatar(id, 'avatar-xs'),
      ]);
    items = [...nodeItems, ...specialItems, ...modelItems];
  } else if (slashSkill) {
    items = buildSkillSuggestItems(slashSkill[1], 0, pos, '/skill ');
  } else if (dollarSkill) {
    items = buildSkillSuggestItems(dollarSkill.slice(1), 0, pos, '$');
  } else if (slashCmd) {
    const q = slashCmd[1].toLowerCase();
    items = slashSpecs
      .filter(
        (s) =>
          s.name.includes(q) ||
          s.aliases?.some((a) => a.includes(q)) ||
          s.desc.toLowerCase().includes(q)
      )
      .map((s) => {
        const catCls = `cat-${s.cat.toLowerCase()}`;
        const { html, badge } = fmtCmdOption(s.cat, catCls, `/${s.name}`, s.args, s.desc);
        const onPick = () => {
          if (s.promptMode) fillComposerPrefix(`/${s.name} `);
          else if (s.args && ['fork', 'cwd'].includes(s.name)) fillComposerPrefix(`/${s.name} `);
          else runCommand(`/${s.name}`);
        };
        return [html, onPick, badge, true];
      });
  }
  if (items.length) menu($('composer-box'), items, '', 'suggest');
  else hidePanel();
}
input.addEventListener('input', suggest);
function fuzzy(label, q) {
  let at = -1;
  for (const c of q.toLowerCase().trim()) {
    at = label.toLowerCase().indexOf(c, at + 1);
    if (at < 0) return false;
  }
  return true;
}
function search() {
  const rows = [
    ...state.channels.map((c) => [
      '# ' + c.name + ' · ' + c.nodeId,
      () => {
        state.activeNodeFilter = 'all';
        $('channel-filter').value = state.channelFilter = '';
        closeDrawers();
        return selectChannel(c.id);
      },
    ]),
    ...state.nodes.map((n) => [
      n.short + ' · ' + n.label,
      () => {
        state.activeNodeFilter = n.id;
        renderAll();
        if (innerWidth <= 760) $('btn-mobile-channels').click();
      },
      osIcon(n),
    ]),
    ['📥 기존 Codex 세션 불러오기', openImportCodexModal],
    ['새 채널', openNewChannelModal],
    ...commandRows,
  ];
  choices = rows.filter(([label]) => fuzzy(label, $('query').value));
  index = 0;
  $('results').replaceChildren();
  draw($('results'), choices);
  if (!choices.length) $('results').textContent = '검색 결과 없음';
}
$('query').oninput = search;
$('switcher').addEventListener('click', (e) => {
  if (e.target === $('switcher')) $('switcher').close();
});
$('quick').onclick = () => {
  hidePanel();
  if ($('switcher').open) {
    $('switcher').close();
    return;
  }
  $('query').value = '';
  $('switcher').showModal();
  search();
  $('query').focus();
};
document.addEventListener(
  'keydown',
  (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('quick').click();
      return;
    }
    const modal = $('switcher').open;
    if (e.key === 'Escape') {
      hidePanel();
      $('switcher').close();
      return;
    }
    if (
      (modal || !panel.hidden) &&
      choices.length &&
      ['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(e.key) &&
      !e.shiftKey
    ) {
      e.stopImmediatePropagation();
      e.preventDefault();
      const root = modal ? $('results') : panel;
      if (e.key.startsWith('Arrow')) selectOption(root, index + (e.key === 'ArrowDown' ? 1 : -1));
      else root.querySelector('.selected')?.click();
    } else if (e.target === input && !input.value && e.key === 'ArrowUp' && historyList().length) {
      e.preventDefault();
      setReply(historyList().at(-1));
    }
  },
  true
);
document.querySelector('.node-rail').addEventListener('mouseover', (e) => {
  const b = e.target.closest('.rail-item');
  if (!b) return;
  const tip = $('tip');
  b.dataset.tip ||= b.title;
  b.removeAttribute('title');
  tip.textContent = b.dataset.tip;
  tip.hidden = !tip.textContent;
  tip.style.top = b.getBoundingClientRect().top + 'px';
});
document.querySelector('.node-rail').onmouseout = () => ($('tip').hidden = true);
applyReadingPreferences();
bindEvents();
connectWs();
startUsageFreshnessLoop();
