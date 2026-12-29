import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  AntigravityNodeClient,
  canonicalAgyModelId,
  isAgyModelId,
  resolveAgyModelSlug,
} from './antigravity-client.mjs';
import { CodexNodeClient, normalizeCodexRateLimits } from './codex-client.mjs';
import {
  buildCheckpointCallout,
  buildDeterministicHandoffSummary,
  buildGoalContinuationPrompt,
  buildGoalCriticPrompt,
  buildGroupContextDelta,
  buildHandoffCompressionPrompt,
  buildHandoffTranscript,
  buildHistoryCarryover,
  buildModePrompt,
  buildPendingHandoffPromptPrefix,
  buildSkillPrompt,
  captureGitDiffSnippet,
  classifyTurnError,
  DEFAULT_GOAL_MAX_ROUNDS,
  detectEarlyDeferral,
  discoverSkills,
  extractChecklistStatus,
  formatHandoffCardMarkdown,
  GOAL_BLOCKED_MARKER,
  GOAL_COMPLETE_MARKER,
  hasStandaloneMarker,
  MAX_GOAL_ROUNDS,
  maxEffortForModel,
  MODE_BADGES,
  normalizeMode,
  parseGoalArgs,
  parseGoalCriticVerdict,
  parseHandoffArgs,
  parseLeadingInvocation,
  parseRelayArgs,
  parseReviewTarget,
  RELAY_DONE_MARKER,
} from './commands.mjs';
import {
  DEFAULT_AGY_MODEL,
  DEFAULT_CODEX_MODEL,
  normalizeNodeMeta,
  normalizeNodeOs,
  normalizeNodeTags,
  normalizePublicBaseUrl,
  sanitizeConfigForClient,
  saveConfig,
  validateNodeId,
} from './config.mjs';
import { normalizeNotificationsConfig, sendNotification } from './notifier.mjs';
import {
  computeTokenDelta,
  normalizeModels,
  normalizeOrchestrator,
  normalizeServiceTier,
  normalizeTokenBucket,
  normalizeTriggerMode,
} from './store.mjs';

function normalizeAuthor(authorKind, authorName, authorId = null) {
  const kind = String(authorKind || 'owner').trim().toLowerCase();
  if (kind === 'claude') return { authorId: authorId || 'claude', authorKind: 'claude', authorName: authorName || 'Claude' };
  if (kind === 'antigravity' || kind === 'anti') {
    return { authorId: authorId || 'antigravity', authorKind: 'antigravity', authorName: authorName || 'Antigravity' };
  }
  if (kind === 'codex-mcp' || kind === 'codex') {
    return { authorId: authorId || 'codex-mcp', authorKind: 'codex-mcp', authorName: authorName || 'Codex' };
  }
  if (kind === 'system') return { authorId: 'system', authorKind: 'system', authorName: authorName || 'System' };
  if (kind === 'member' || kind === 'guest' || kind === 'viewer' || (authorId && authorId !== 'owner')) {
    const cleanName = String(authorName || 'Member').trim().slice(0, 48) || 'Member';
    const cleanId =
      authorId && String(authorId).trim()
        ? String(authorId).trim().slice(0, 64)
        : `member-${cleanName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'guest'}`;
    return {
      authorId: cleanId,
      authorKind: kind === 'viewer' ? 'viewer' : 'member',
      authorName: cleanName,
    };
  }
  return { authorId: 'owner', authorKind: 'owner', authorName: authorName || 'Owner' };
}

const MD_LINK_EXTRACT_RE = /(!?)\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g;

function extractMessageAttachments(content) {
  const raw = String(content || '');
  const out = [];
  const seen = new Set();
  for (const m of raw.matchAll(MD_LINK_EXTRACT_RE)) {
    const isImage = m[1] === '!';
    const label = String(m[2] || '').trim();
    const url = String(m[3] || m[4] || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      kind: isImage ? 'image' : /\.(mp4|mov|webm)(?:[?#]|$)/i.test(url) ? 'video' : 'link',
      label,
      url,
    });
  }
  return out;
}

function normalizeModelId(modelId) {
  const clean = String(modelId || '').trim();
  if (!clean) return DEFAULT_CODEX_MODEL;
  return isAgyModelId(clean) ? canonicalAgyModelId(clean) : clean;
}

function normalizeTargetModels(models, fallbackModel = DEFAULT_CODEX_MODEL) {
  const list = normalizeModels(models, fallbackModel);
  const deduped = [];
  const seen = new Set();
  for (const m of list) {
    const id = normalizeModelId(m);
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }
  return deduped;
}

function sandboxModeToPolicy(mode, cwd) {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false };
  return {
    type: 'workspaceWrite',
    writableRoots: cwd ? [cwd] : [],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function normalizeFileChangeKind(kind) {
  if (typeof kind === 'string') return kind.trim() || 'edit';
  if (kind && typeof kind === 'object') {
    const t = kind.type || kind.kind || kind.action;
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return 'edit';
}

function normalizeFileChanges(changes) {
  if (!Array.isArray(changes)) return [];
  return changes
    .filter((c) => c && typeof c === 'object')
    .map((c) => {
      const movePath =
        c.movePath ||
        c.move_path ||
        (c.kind && typeof c.kind === 'object' ? c.kind.move_path || c.kind.movePath : null) ||
        null;
      const out = {
        kind: normalizeFileChangeKind(c.kind),
        path: typeof c.path === 'string' ? c.path : '',
      };
      if (movePath) out.movePath = String(movePath);
      if (typeof c.diff === 'string' && c.diff) out.diff = c.diff.slice(0, 6000);
      return out;
    });
}

function summarizeActivity(activities) {
  const commands = [];
  const files = [];
  for (const act of activities || []) {
    if (act.kind === 'command') {
      commands.push({
        command: act.command,
        status: act.status,
        exitCode: act.exitCode ?? null,
        durationMs: act.durationMs ?? null,
      });
    } else if (act.kind === 'fileChange') {
      for (const ch of act.changes || []) {
        if (ch.path) files.push(ch.path);
      }
    }
  }
  return { commands, files: [...new Set(files)] };
}

function clampEffortForModel(requestedEffort, nodeModels, modelId) {
  const effort = requestedEffort || 'medium';
  const entry = (nodeModels || []).find((m) => m.id === modelId);
  const supported = (entry?.supportedReasoningEfforts || [])
    .map((e) => (typeof e === 'string' ? e : e?.reasoningEffort))
    .filter(Boolean);
  if (supported.length === 0 || supported.includes(effort)) return effort;
  const ladder = ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'];
  const idx = ladder.indexOf(effort);
  if (idx >= 0) {
    for (let i = idx + 1; i < ladder.length; i++) {
      if (supported.includes(ladder[i])) return ladder[i];
    }
  }
  return entry?.defaultReasoningEffort || supported[0] || 'medium';
}

function resolveCodexServiceTier(requestedTier, nodeModels, modelId) {
  const normalized = normalizeServiceTier(requestedTier);
  if (normalized !== 'fast') return 'default';
  const entry = (nodeModels || []).find((m) => m.id === modelId);
  const tiers = Array.isArray(entry?.serviceTiers) ? entry.serviceTiers : [];
  if (tiers.length > 0) {
    const fastTier =
      tiers.find((t) => String(t?.name || '').toLowerCase() === 'fast') ||
      tiers.find((t) => String(t?.id || '').toLowerCase() === 'priority') ||
      tiers.find((t) => String(t?.id || '').toLowerCase() === 'fast') ||
      tiers[0];
    if (fastTier?.id) return String(fastTier.id);
  }
  const legacy = Array.isArray(entry?.additionalSpeedTiers) ? entry.additionalSpeedTiers : [];
  if (legacy.length > 0 && legacy[0]) return String(legacy[0]);
  return 'priority';
}

function normalizeAgyUsage(usage, { threadId = null, baseline = null } = {}) {
  if (!usage || typeof usage !== 'object') return null;
  const rawTotal = {
    totalTokens: Number(usage.total_tokens || 0),
    inputTokens: Number(usage.input_tokens || 0),
    outputTokens: Number(usage.output_tokens || 0),
    thinkingTokens: Number(usage.thinking_tokens || 0),
    cacheReadTokens: Number(usage.cache_read_tokens || 0),
    cacheExclusive: true,
  };
  const normalizedCur = normalizeTokenBucket(rawTotal, { isAgy: true });
  const turn = computeTokenDelta(normalizedCur, baseline);
  return {
    threadId: threadId || null,
    total: rawTotal,
    turn,
  };
}

const UPLOADED_IMG_MD_RE = /!\[[^\]]*\]\((?:<([^>\n]+)>|([^)\s]+))\)/g;
const RASTER_IMG_PATH_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

export function buildCodexUserInput(text) {
  const raw = String(text || '');
  const items = [{ type: 'text', text: raw, text_elements: [] }];
  const seen = new Set();
  for (const m of raw.matchAll(UPLOADED_IMG_MD_RE)) {
    let target = String(m[1] || m[2] || '').trim();
    if (!target || /^https?:\/\//i.test(target)) continue;
    target = target.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
    const isManagedUpload =
      target.includes('/.agent-cord/uploads/') ||
      target.includes('\\.agent-cord\\uploads\\') ||
      target.includes('/.agent-cord\\uploads\\');
    if (!isManagedUpload || !RASTER_IMG_PATH_RE.test(target)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    items.push({ type: 'localImage', path: target });
    if (seen.size >= 6) break;
  }
  return items;
}

export class HubEngine extends EventEmitter {
  constructor({ config, store, logger = console, retryDelaysMs = [1500, 3500], configPath = undefined }) {
    super();
    this.config = config;
    this.configPath = configPath;
    this.store = store;
    this.log = logger;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : [1500, 3500];

    this.nodes = new Map(); // nodeId -> CodexNodeClient
    this.agyNodes = new Map(); // nodeId -> AntigravityNodeClient
    this.activeTurns = new Map(); // `${channelId}:${nodeId}:${model}` -> turnState
    this.retryingTurns = new Map(); // `${channelId}:${nodeId}:${model}` -> { channelId, nodeId, model, attempt, maxRetries }
    this.cancelledTurnKeys = new Set(); // `${channelId}:${nodeId}:${model}` explicitly stopped by user/channel delete
    this.threadToTurnKey = new Map(); // `${nodeId}:${threadId}` -> `${channelId}:${nodeId}:${model}`
    this.threadToMeta = new Map(); // `${nodeId}:${threadId}` -> { channelId, nodeId, model }
    this.loadedThreads = new Set(); // `${nodeId}:${threadId}`
    this.pendingApprovals = new Map(); // approvalId -> entry
    this.presence = new Map(); // clientId -> { id, kind, name, lastSeen }
    this.activeGoals = new Map(); // channelId -> { id, objective, model, round, maxRounds, stopped, startedAt }
    this.activeRelays = new Map(); // channelId -> { id, topic, models, round, maxRounds, stopped, startedAt }
    this.activeOrchestratorLoops = new Map(); // channelId -> { id, round, maxRounds, orchNodeId, orchModel, phase, pendingNodes: Set, results: [], stopped, startedAt }
    this.carryoverAfterSeq = new Map(); // channelId -> seq after explicit full reset
    this.pausedQueues = new Set(); // channelId -> auto-drain paused (e.g. after stop/error/restart)
    this.drainingChannels = new Set(); // channelId -> currently popping/starting queued turn
    this.drainTimers = new Map(); // channelId -> timeout handle
    this._lastCodexAutoRestartAt = new Map(); // nodeId -> ms timestamp throttle for missing code-mode host auto-heal
    this.usageCache = { fetchedAt: 0, providers: null };
    this._usageInFlight = null;
    this._usageInFlightStartedAt = 0;
    this._usageRefreshTimer = null;
    this._usageRefreshForce = false;
    this._usageRefreshDueAt = 0;
    this._stopped = false;

    this.store.recoverStaleStreamingMessages();
    for (const cid of this.store.listQueuedChannelIds()) {
      this.pausedQueues.add(cid);
    }
    this._initNodes();
    this._ensureDefaultChannel();
    this._presenceSweep = setInterval(() => this._prunePresence(), 15_000);
    this._presenceSweep.unref?.();
    this._scheduleUsageRefresh(3500);
  }

  _turnKey(channelId, model, nodeId = null) {
    return `${channelId}:${nodeId || ''}:${model}`;
  }

  _threadStoreKey(ch, targetModel, targetNodeId = null) {
    const execNodeId = targetNodeId || ch?.nodeId || '';
    if (!execNodeId || execNodeId === ch?.nodeId) return targetModel;
    return `${execNodeId}::${targetModel}`;
  }

  _parseThreadStoreKey(ch, key) {
    const idx = String(key || '').indexOf('::');
    if (idx > 0) {
      return { nodeId: key.slice(0, idx), model: key.slice(idx + 2) };
    }
    return { nodeId: ch.nodeId, model: key };
  }

  _getChannelActiveTurns(channelId, { includeEphemeral = false } = {}) {
    const out = [];
    for (const turn of this.activeTurns.values()) {
      if (turn.channelId !== channelId) continue;
      if (!includeEphemeral && turn.ephemeral) continue;
      out.push(turn);
    }
    return out;
  }

  _persistConfig() {
    if (this.configPath === null) return;
    if (typeof this.configPath === 'string' && this.configPath.trim()) {
      saveConfig(this.config, this.configPath);
      return;
    }
    saveConfig(this.config);
  }

  _buildNodeSummary(id) {
    const codex = this.nodes.get(id);
    const agy = this.agyNodes.get(id);
    if (!codex) return null;
    const cfg = this.config.nodes?.[id] || {};
    const base = codex.getSummary();
    const agySum = agy ? agy.getSummary() : { status: 'offline', version: null, lastError: null, models: [] };
    const activeCount = [...this.activeTurns.values()].filter((t) => t.nodeId === id && !t.ephemeral).length;

    const codexModels = (base.models || []).map((m) => ({
      provider: 'codex',
      family: 'gpt',
      ...m,
    }));
    const agyModels = (agySum.models || []).map((m) => ({
      provider: 'antigravity',
      ...m,
    }));

    // Node is considered online if EITHER Codex OR Antigravity CLI is online on it
    const combinedStatus =
      base.status === 'online' || agySum.status === 'online'
        ? 'online'
        : base.status === 'connecting'
          ? 'connecting'
          : base.status;

    return {
      ...base,
      os: cfg.os || base.os || normalizeNodeOs('', id),
      short: cfg.short || base.short || id.slice(0, 4).toUpperCase(),
      tags: Array.isArray(cfg.tags) ? cfg.tags : [],
      meta: cfg.meta && typeof cfg.meta === 'object' ? cfg.meta : {},
      status: combinedStatus,
      codexStatus: base.status,
      codexModelsCount: codexModels.length,
      agyStatus: agySum.status,
      agyVersion: agySum.version,
      agyLastError: agySum.lastError,
      agyModelsCount: agyModels.length,
      models: [...codexModels, ...agyModels],
      activeTurns: activeCount,
    };
  }

  _attachNode(id, nodeCfg) {
    const codexClient = new CodexNodeClient(nodeCfg, {
      authToken: this.config.authToken,
      hubPort: this.config.port,
      enableCrossNodeMcp: nodeCfg.transport === 'stdio',
      logger: this.log,
    });
    const remoteHubUrl =
      (this.config.publicBaseUrl && /^https?:\/\//i.test(this.config.publicBaseUrl)
        ? this.config.publicBaseUrl.replace(/\/+$/, '')
        : null) ||
      (this.config.tailscaleIp ? `http://${this.config.tailscaleIp}:${this.config.port || 4870}` : null);
    const agyClient = new AntigravityNodeClient(nodeCfg, {
      authToken: this.config.authToken,
      hubUrl: remoteHubUrl,
      logger: this.log,
    });

    codexClient.on('status', (summary) => {
      if (this.nodes.get(id) !== codexClient) return;
      if (summary.status !== 'online') {
        for (const key of [...this.loadedThreads]) {
          if (key.startsWith(`${id}:`)) this.loadedThreads.delete(key);
        }
        // Fail in-flight Codex turns cleanly as transient transport errors so waiters never hang
        if (summary.status === 'error' || summary.status === 'offline') {
          const errMsg = `Node connection lost (${summary.lastError || summary.status})`;
          const errInfo = classifyTurnError(errMsg);
          for (const turn of [...this.activeTurns.values()]) {
            if (turn.provider === 'codex' && turn.nodeId === id && !turn.settled) {
              this._finalizeTurn(turn, 'failed', errMsg, errInfo);
            }
          }
        }
      } else if (nodeCfg.transport === 'ws' && agyClient.status !== 'online') {
        // Remote node came online -> probe remote agy models automatically
        agyClient.refresh().catch(() => {});
      }
      if (summary.status === 'online' && (!this.usageCache.providers?.codex?.available || Date.now() - this.usageCache.fetchedAt > 15_000)) {
        this._scheduleUsageRefresh(1200, { force: true });
      }
      const nextSum = this._buildNodeSummary(id);
      if (nextSum) this._broadcast('node:status', nextSum);
    });
    codexClient.on('notification', (ev) => {
      if (this.nodes.get(id) !== codexClient) return;
      this._handleCodexNotification(ev);
    });
    codexClient.on('serverRequest', (req) => {
      if (this.nodes.get(id) !== codexClient) return;
      this._handleCodexServerRequest(req);
    });

    agyClient.on('status', (agySum) => {
      if (this.agyNodes.get(id) !== agyClient) return;
      if (agySum?.status === 'online') {
        const p = this.usageCache.providers;
        if (!p?.gemini?.available || !p?.claude?.available || Date.now() - this.usageCache.fetchedAt > 15_000) {
          this._scheduleUsageRefresh(1000, { force: true });
        }
      }
      const nextSum = this._buildNodeSummary(id);
      if (nextSum) this._broadcast('node:status', nextSum);
    });

    this.nodes.set(id, codexClient);
    this.agyNodes.set(id, agyClient);
    codexClient.start();
    agyClient.start();
    return { codexClient, agyClient };
  }

  _initNodes() {
    for (const [id, nodeCfg] of Object.entries(this.config.nodes || {})) {
      this._attachNode(id, nodeCfg);
    }
  }

  _localNodeId() {
    for (const [id, nodeCfg] of Object.entries(this.config.nodes || {})) {
      if (nodeCfg?.enabled && nodeCfg.transport === 'stdio') return id;
    }
    return Object.keys(this.config.nodes || {})[0] || 'mac';
  }

  _ensureDefaultChannel() {
    const existing = this.store.listChannels();
    if (existing.length === 0) {
      const localId = this._localNodeId();
      const localNode = this.config.nodes[localId];
      this.store.createChannel({
        name: 'general',
        slug: 'general',
        nodeId: localId,
        cwd: localNode?.defaultCwd || process.cwd(),
        models: [this.config.defaults.model],
        effort: this.config.defaults.effort,
        serviceTier: this.config.defaults.serviceTier || 'default',
        sandbox: this.config.defaults.sandbox,
        approvalPolicy: this.config.defaults.approvalPolicy,
        topic: 'Claude / Antigravity ↔ Codex · Gemini 멀티 모델 실시간 협업 채널',
      });
    }
  }

  stop() {
    this._stopped = true;
    clearInterval(this._presenceSweep);
    if (this._usageRefreshTimer) {
      clearTimeout(this._usageRefreshTimer);
      this._usageRefreshTimer = null;
    }
    for (const timer of this.drainTimers.values()) clearTimeout(timer);
    this.drainTimers.clear();
    for (const g of this.activeGoals.values()) {
      g.stopped = true;
      try {
        g.cancelCritic?.();
      } catch {
        // ignore
      }
    }
    for (const r of this.activeRelays.values()) r.stopped = true;
    this.activeGoals.clear();
    this.activeRelays.clear();
    for (const node of this.nodes.values()) node.stop();
    for (const agy of this.agyNodes.values()) agy.stop();
  }

  _broadcast(type, data) {
    this.emit('event', { type, data, ts: Date.now() });
  }

  touchPresence({ clientId, kind, name }) {
    const id = clientId || kind || 'unknown';
    const entry = {
      id,
      kind: kind || id,
      name: name || (kind === 'claude' ? 'Claude Desktop' : kind === 'antigravity' ? 'Antigravity' : id),
      lastSeen: Date.now(),
    };
    this.presence.set(id, entry);
    this._broadcast('presence:update', this.listPresence());
    return entry;
  }

  _prunePresence() {
    const cutoff = Date.now() - 90_000;
    let changed = false;
    for (const [id, entry] of this.presence.entries()) {
      if (entry.lastSeen < cutoff) {
        this.presence.delete(id);
        changed = true;
      }
    }
    if (changed) this._broadcast('presence:update', this.listPresence());
  }

  listPresence() {
    return [...this.presence.values()];
  }

  listNodes() {
    return [...this.nodes.keys()].map((id) => this._buildNodeSummary(id));
  }

  getModelCatalog(nodeId = null) {
    if (nodeId && this.nodes.has(nodeId)) {
      const summary = this._buildNodeSummary(nodeId);
      if (summary?.models?.length > 0) return summary.models;
    }
    const merged = [];
    const seen = new Set();
    for (const id of this.nodes.keys()) {
      const summary = this._buildNodeSummary(id);
      for (const m of summary?.models || []) {
        if (!m?.id || seen.has(m.id)) continue;
        seen.add(m.id);
        merged.push(m);
      }
    }
    if (merged.length > 0) return merged;
    return [
      { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', provider: 'codex', family: 'gpt', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6-sol', displayName: 'GPT-6-Sol', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna', provider: 'codex', family: 'gpt', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'gpt-reserve', displayName: 'GPT-Reserve', provider: 'codex', family: 'gpt', isDefault: false, hidden: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'agy:gemini-4-neon', displayName: 'Gemini Neon', provider: 'antigravity', family: 'gemini', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'agy:gemini-4-carbon', displayName: 'Gemini Carbon', provider: 'antigravity', family: 'gemini', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'agy:gemini-helium', displayName: 'Gemini Helium', provider: 'antigravity', family: 'gemini', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'agy:gemini-4-hydrogen', displayName: 'Gemini Hydrogen', provider: 'antigravity', family: 'gemini', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
      { id: 'agy:gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', provider: 'antigravity', family: 'orchestrator', isDefault: false, defaultReasoningEffort: null, supportedReasoningEfforts: [] },
      { id: 'agy:gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', provider: 'antigravity', family: 'orchestrator', isDefault: false, defaultReasoningEffort: null, supportedReasoningEfforts: [] },
      { id: 'agy:claude-opus-5-5', displayName: 'Claude Opus 5.5', provider: 'antigravity', family: 'claude', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: [] },
      { id: 'agy:claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'antigravity', family: 'claude', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
    ];
  }

  createNode(spec = {}) {
    if (!spec || typeof spec !== 'object') {
      throw new Error('Node specification object is required');
    }
    const id = validateNodeId(spec.id);
    if (this.nodes.has(id) || this.config.nodes?.[id]) {
      throw new Error(`Node "${id}" already exists`);
    }
    if (spec.transport !== undefined && spec.transport !== 'ws') {
      throw new Error(`Unsupported transport "${spec.transport}". Dynamic nodes must use "ws" transport.`);
    }
    const os = normalizeNodeOs(spec.os, id, { strict: Boolean(spec.os && String(spec.os).trim()) });
    const label = String(spec.label || id).trim() || id;
    const defaultShort = id.slice(0, 4).toUpperCase();
    const short = String(spec.short || defaultShort).trim().slice(0, 8).toUpperCase() || defaultShort;
    const host = String(spec.host ?? '').trim();
    const port =
      spec.port !== undefined && spec.port !== '' && spec.port !== null ? Number(spec.port) : 4871;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port "${spec.port}". Expected integer between 1 and 65535.`);
    }
    const defaultCwd =
      spec.defaultCwd !== undefined && String(spec.defaultCwd).trim() !== ''
        ? String(spec.defaultCwd).trim()
        : os === 'windows'
          ? 'C:\\Users\\Public'
          : os === 'macos'
            ? '~'
            : '/home';
    const enabled = spec.enabled !== undefined ? Boolean(spec.enabled) : Boolean(host);
    const tags = normalizeNodeTags(spec.tags);
    const meta = normalizeNodeMeta(spec.meta);

    const nodeCfg = {
      id,
      label,
      short,
      os,
      transport: 'ws',
      host,
      port,
      defaultCwd,
      enabled,
      tags,
      meta,
    };

    if (!this.config.nodes) this.config.nodes = {};
    this.config.nodes[id] = nodeCfg;
    this._persistConfig();
    this._attachNode(id, nodeCfg);

    const summary = this._buildNodeSummary(id);
    this._broadcast('node:added', summary);
    this._broadcast('node:status', summary);
    return summary;
  }

  deleteNode(nodeId) {
    const id = String(nodeId || '').trim();
    const codex = this.nodes.get(id);
    const nodeCfg = this.config.nodes?.[id];
    if (!codex || !nodeCfg) {
      throw new Error(`Unknown node "${nodeId}"`);
    }
    if (nodeCfg.transport === 'stdio') {
      throw new Error(`Cannot delete local stdio node "${id}"`);
    }
    const active = [...this.activeTurns.values()].filter((t) => t.nodeId === id);
    if (active.length > 0) {
      throw new Error(`Cannot delete node "${id}" while ${active.length} active turn(s) are running`);
    }

    const agy = this.agyNodes.get(id);
    this.nodes.delete(id);
    this.agyNodes.delete(id);
    codex.stop();
    agy?.stop();

    for (const key of [...this.loadedThreads]) {
      if (key.startsWith(`${id}:`)) this.loadedThreads.delete(key);
    }
    for (const key of [...this.threadToTurnKey.keys()]) {
      if (key.startsWith(`${id}:`)) this.threadToTurnKey.delete(key);
    }
    for (const key of [...this.threadToMeta.keys()]) {
      if (key.startsWith(`${id}:`)) this.threadToMeta.delete(key);
    }

    delete this.config.nodes[id];
    this._persistConfig();
    this._broadcast('node:removed', { id });
    return { ok: true, id };
  }

  updateNodeConfig(nodeId, patch = {}) {
    const codex = this.nodes.get(nodeId);
    const agy = this.agyNodes.get(nodeId);
    if (!codex || !this.config.nodes?.[nodeId]) throw new Error(`Unknown node "${nodeId}"`);
    const allowed = ['label', 'short', 'os', 'host', 'port', 'codexBin', 'agyBin', 'defaultCwd', 'enabled', 'tags', 'meta'];
    const filtered = {};
    for (const k of allowed) {
      if (patch[k] === undefined) continue;
      if (k === 'label') {
        const clean = String(patch.label).trim();
        if (clean) filtered.label = clean;
      } else if (k === 'short') {
        const clean = String(patch.short).trim().slice(0, 8).toUpperCase();
        if (clean) filtered.short = clean;
      } else if (k === 'os') {
        filtered.os = normalizeNodeOs(patch.os, nodeId, { strict: true });
      } else if (k === 'host') {
        filtered.host = String(patch.host ?? '').trim();
      } else if (k === 'port') {
        const port = Number(patch.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port "${patch.port}". Expected integer between 1 and 65535.`);
        }
        filtered.port = port;
      } else if (k === 'codexBin' || k === 'agyBin' || k === 'defaultCwd') {
        filtered[k] = String(patch[k] ?? '').trim();
      } else if (k === 'enabled') {
        filtered.enabled = Boolean(patch.enabled);
      } else if (k === 'tags') {
        filtered.tags = normalizeNodeTags(patch.tags);
      } else if (k === 'meta') {
        filtered.meta = normalizeNodeMeta(patch.meta);
      }
    }
    this.config.nodes[nodeId] = { ...this.config.nodes[nodeId], ...filtered };
    this._persistConfig();
    codex.updateConfig(filtered);
    agy?.updateConfig(filtered);
    return this._buildNodeSummary(nodeId);
  }

  updateHubConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('Config patch object is required');
    }
    if (patch.publicBaseUrl !== undefined) {
      this.config.publicBaseUrl = normalizePublicBaseUrl(patch.publicBaseUrl);
    }
    if (patch.notifications !== undefined) {
      this.config.notifications = normalizeNotificationsConfig(patch.notifications, this.config.notifications);
    }
    this._persistConfig();
    const sanitized = sanitizeConfigForClient(this.config);
    this._broadcast('config:update', sanitized);
    return sanitized;
  }

  _getHubBaseUrl() {
    const pub = typeof this.config.publicBaseUrl === 'string' ? this.config.publicBaseUrl.trim().replace(/\/+$/, '') : '';
    if (pub) return pub;
    const host = this.config.tailscaleIp || '127.0.0.1';
    return `http://${host}:${this.config.port || 4870}`;
  }

  async sendTestNotification(overrideCfg = null) {
    const cfg = overrideCfg
      ? normalizeNotificationsConfig(overrideCfg, this.config.notifications)
      : this.config.notifications;
    return await sendNotification(
      cfg,
      {
        event: 'test',
        title: 'AgentCord 알림 연결 완료',
        message: '모바일 푸시 알림이 정상 연결되었습니다. HANDOFF·완료·오류 발생 시 즉시 알려드립니다.',
        priority: 'high',
        tags: 'bell,white_check_mark',
      },
      { hubBaseUrl: this._getHubBaseUrl() }
    );
  }

  _notifyEvent(eventType, { channelId = '', channelName = '', title = '', message = '', priority = 'default', tags = 'bell' } = {}) {
    const nCfg = this.config.notifications;
    if (!nCfg?.enabled || !nCfg?.url) return;
    if (nCfg.events && nCfg.events[eventType] === false) return;
    const chLabel = channelName ? `#${channelName}` : 'AgentCord';
    sendNotification(
      nCfg,
      {
        event: eventType,
        channelId,
        channelName,
        title: title || `[${chLabel}] 알림`,
        message,
        priority,
        tags,
      },
      { hubBaseUrl: this._getHubBaseUrl() }
    ).catch((err) => {
      this.log?.warn?.(`[notifier] ${eventType} failed: ${err?.message || err}`);
    });
  }

  reconnectNode(nodeId) {
    const codex = this.nodes.get(nodeId);
    const agy = this.agyNodes.get(nodeId);
    if (!codex) throw new Error(`Unknown node "${nodeId}"`);
    codex.reconnect();
    agy?.refresh().catch(() => {});
    return this._buildNodeSummary(nodeId);
  }

  async restartNodeCodex(nodeId) {
    const codex = this.nodes.get(nodeId);
    if (!codex) throw new Error(`Unknown node "${nodeId}"`);
    const result = await codex.restartCodexAppServer();
    return { ...result, node: this._buildNodeSummary(nodeId) };
  }

  async updateRemoteNode(nodeId, { force = true } = {}) {
    const codex = this.nodes.get(nodeId);
    if (!codex) throw new Error(`Unknown node "${nodeId}"`);
    const result = await codex.pushSelfUpdate({ force });
    return { ...result, node: this._buildNodeSummary(nodeId) };
  }

  async refreshNodeModels(nodeId = null) {
    const targets = nodeId ? [nodeId] : [...this.nodes.keys()];
    for (const id of targets) {
      if (!this.nodes.has(id)) {
        if (nodeId) throw new Error(`Unknown node "${nodeId}"`);
        continue;
      }
    }
    await Promise.all(
      targets.map(async (id) => {
        const codex = this.nodes.get(id);
        const agy = this.agyNodes.get(id);
        await Promise.all([
          codex?.status === 'online' ? codex.refreshModels().catch(() => {}) : Promise.resolve(),
          agy?.config?.enabled ? agy.refresh().catch(() => {}) : Promise.resolve(),
        ]);
        const sum = this._buildNodeSummary(id);
        if (sum) this._broadcast('node:status', sum);
      })
    );
    return nodeId ? this._buildNodeSummary(nodeId) : this.listNodes();
  }

  getBootstrapState() {
    const channels = this.store.listChannels().map((ch) => this._enrichChannel(ch));
    const usage = this.usageCache.providers
      ? {
          fetchedAt: this.usageCache.fetchedAt,
          range: 'today',
          providers: this.usageCache.providers,
          local: this.store.getUsageStats({ range: 'today' }),
        }
      : null;
    return {
      config: sanitizeConfigForClient(this.config),
      nodes: this.listNodes(),
      channels,
      approvals: [...this.pendingApprovals.values()].map((a) => this._publicApproval(a)),
      presence: this.listPresence(),
      usage,
    };
  }

  _scheduleUsageRefresh(delayMs = 2000, { force = false } = {}) {
    if (this._stopped) return;
    const targetDue = Date.now() + Math.max(0, Number(delayMs) || 0);
    if (force) this._usageRefreshForce = true;
    if (this._usageRefreshTimer) {
      if (targetDue < this._usageRefreshDueAt - 100) {
        clearTimeout(this._usageRefreshTimer);
        this._usageRefreshTimer = null;
      } else {
        return;
      }
    }
    this._usageRefreshDueAt = targetDue;
    this._usageRefreshTimer = setTimeout(() => {
      const shouldForce = this._usageRefreshForce || Date.now() - this.usageCache.fetchedAt > 15_000;
      this._usageRefreshTimer = null;
      this._usageRefreshForce = false;
      this._usageRefreshDueAt = 0;
      if (this._stopped) return;
      this.getUsageSnapshot({ force: shouldForce, range: 'today' })
        .then((snap) => {
          if (!this._stopped) this._broadcast('usage:update', snap);
        })
        .catch(() => {});
    }, Math.max(0, targetDue - Date.now()));
    this._usageRefreshTimer.unref?.();
  }

  async _fetchAllProviderUsage() {
    const codexProbe = async () => {
      const candidates = [...this.nodes.values()].filter((c) => c?.config?.enabled && c.status === 'online');
      // Prefer nodes that actually returned models (logged-in accounts) before degraded/unauthenticated ones
      candidates.sort((a, b) => (b.models?.length || 0) - (a.models?.length || 0));
      let lastErr = null;
      for (const client of candidates) {
        try {
          const res = await client.getRateLimits();
          if (res && res.available) return res;
        } catch (err) {
          lastErr = err?.message || String(err);
        }
      }
      return {
        id: 'codex',
        label: 'Codex',
        brand: 'openai',
        available: false,
        sourceNode: null,
        planType: null,
        email: null,
        windows: [],
        resetCredits: 0,
        credits: null,
        error: lastErr || (candidates.length === 0 ? '온라인 Codex 노드가 없습니다.' : 'Codex 한도 정보를 조회할 수 없습니다.'),
      };
    };

    const agyProbe = async () => {
      const candidates = [...this.agyNodes.values()].filter((a) => a?.config?.enabled && a.status === 'online');
      // If none marked online yet, still check stdio or enabled remote nodes that might be reachable
      if (candidates.length === 0) {
        for (const a of this.agyNodes.values()) {
          if (a?.config?.enabled && a.models?.length > 0) candidates.push(a);
        }
      }
      let lastErr = null;
      for (const agy of candidates) {
        try {
          const parsed = await agy.getUsage();
          if (parsed && (parsed.gemini || parsed.claude)) {
            return { parsed, sourceNode: agy.id, error: null };
          }
        } catch (err) {
          lastErr = err?.message || String(err);
        }
      }
      return {
        parsed: null,
        sourceNode: null,
        error: lastErr || (candidates.length === 0 ? '온라인 Antigravity(agy) 노드가 없습니다.' : 'Antigravity 쿼터를 조회할 수 없습니다.'),
      };
    };

    const [codex, agyRes] = await Promise.all([codexProbe(), agyProbe()]);
    const gemini = agyRes.parsed?.gemini
      ? {
          id: 'gemini',
          label: 'Gemini',
          brand: 'gemini',
          available: true,
          sourceNode: agyRes.sourceNode,
          groupName: agyRes.parsed.gemini.groupName,
          description: agyRes.parsed.gemini.description || agyRes.parsed.description || null,
          windows: agyRes.parsed.gemini.windows || [],
          error: null,
        }
      : {
          id: 'gemini',
          label: 'Gemini',
          brand: 'gemini',
          available: false,
          sourceNode: agyRes.sourceNode,
          groupName: 'Gemini Models',
          description: null,
          windows: [],
          error: agyRes.error || 'Gemini 쿼터를 조회할 수 없습니다.',
        };

    const claude = agyRes.parsed?.claude
      ? {
          id: 'claude',
          label: 'Claude',
          brand: 'claude',
          available: true,
          sourceNode: agyRes.sourceNode,
          groupName: agyRes.parsed.claude.groupName,
          description: agyRes.parsed.claude.description || agyRes.parsed.description || null,
          windows: agyRes.parsed.claude.windows || [],
          error: null,
        }
      : {
          id: 'claude',
          label: 'Claude',
          brand: 'claude',
          available: false,
          sourceNode: agyRes.sourceNode,
          groupName: 'Claude and GPT models',
          description: null,
          windows: [],
          error: agyRes.error || 'Claude 쿼터를 조회할 수 없습니다.',
        };

    return { codex, gemini, claude };
  }

  async getUsageSnapshot({ force = false, range = 'today', tzOffsetMin = null } = {}) {
    const cleanRange = range === '7d' || range === 'all' ? range : 'today';
    const CACHE_TTL_MS = 45_000;
    const requestedAt = Date.now();
    const stale = !this.usageCache.providers || requestedAt - this.usageCache.fetchedAt > CACHE_TTL_MS;

    const runFreshFetch = () => {
      this._usageInFlightStartedAt = Date.now();
      const p = this._fetchAllProviderUsage()
        .then((providers) => {
          this.usageCache = { fetchedAt: Date.now(), providers };
          return providers;
        })
        .finally(() => {
          if (this._usageInFlight === p) {
            this._usageInFlight = null;
            this._usageInFlightStartedAt = 0;
          }
        });
      this._usageInFlight = p;
      return p;
    };

    if (force || stale) {
      if (this._usageInFlight) {
        const startedBeforeForce = force && this._usageInFlightStartedAt < requestedAt - 400;
        await this._usageInFlight;
        if (startedBeforeForce && this.usageCache.fetchedAt < requestedAt && !this._usageInFlight) {
          await runFreshFetch();
        }
      } else {
        await runFreshFetch();
      }
    }

    return {
      fetchedAt: this.usageCache.fetchedAt,
      range: cleanRange,
      providers: this.usageCache.providers,
      local: this.store.getUsageStats({ range: cleanRange, tzOffsetMin }),
    };
  }

  _resolveTurnTokenBaseline(channelId, model, threadId, { isAgy = false, isNewThread = false } = {}) {
    if (isNewThread || !threadId) return null;
    const latest = this.store.getLatestModelTokenUsage(channelId, model);
    if (!latest?.total) return null;
    if (latest.threadId && latest.threadId !== threadId) return null;
    return normalizeTokenBucket(latest.total, { isAgy });
  }

  _enrichChannel(ch) {
    if (!ch) return null;
    const turns = this._getChannelActiveTurns(ch.id);
    const activeTurns = turns.map((t) => ({
      nodeId: t.nodeId,
      model: t.model,
      provider: t.provider || 'codex',
      turnId: t.turnId,
      messageId: t.messageId,
      startedAt: t.startedAt,
      phase: t.phase,
    }));
    const goal = this.activeGoals.get(ch.id) || null;
    const relay = this.activeRelays.get(ch.id) || null;
    const orchLoop = this.activeOrchestratorLoops.get(ch.id) || null;
    const retrying = [...this.retryingTurns.values()].filter((r) => r.channelId === ch.id);
    const queuedMessages = this.store.listQueue(ch.id);
    if (queuedMessages.length === 0) this.pausedQueues.delete(ch.id);
    const pendingHandoffs = (ch.pendingHandoffs || []).map((h) => ({
      id: h.id,
      sourceChannelId: h.sourceChannelId || null,
      sourceSlug: h.sourceSlug || 'channel',
      sourceNodeId: h.sourceNodeId || null,
      createdAt: h.createdAt,
      deliveredModels: h.deliveredModels || [],
    }));
    return {
      ...ch,
      pendingHandoffs,
      pendingHandoffCount: pendingHandoffs.length,
      running:
        activeTurns.length > 0 ||
        retrying.length > 0 ||
        Boolean(goal) ||
        Boolean(relay) ||
        Boolean(orchLoop && !orchLoop.stopped),
      activeTurns,
      activeTurn: activeTurns[0] || null,
      retryingTurns: retrying,
      queuedMessages,
      queueCount: queuedMessages.length,
      queuePaused: queuedMessages.length > 0 && this.pausedQueues.has(ch.id),
      activeOrchestratorLoop:
        orchLoop && !orchLoop.stopped
          ? {
              id: orchLoop.id,
              round: orchLoop.round,
              maxRounds: orchLoop.maxRounds,
              phase: orchLoop.phase,
              pendingNodes: [...orchLoop.pendingNodes],
              startedAt: orchLoop.startedAt,
            }
          : null,
      activeGoal: goal
        ? {
            id: goal.id,
            objective: goal.objective,
            model: goal.model,
            criticModel: goal.criticModel || null,
            verifyCmd: goal.verifyCmd || null,
            phase: goal.phase || 'working',
            rejections: goal.rejections || 0,
            round: goal.round,
            maxRounds: goal.maxRounds,
            startedAt: goal.startedAt,
          }
        : null,
      activeRelay: relay
        ? { id: relay.id, topic: relay.topic, models: relay.models, round: relay.round, maxRounds: relay.maxRounds, startedAt: relay.startedAt }
        : null,
    };
  }

  _emitChannelTyping(channelId, nodeId) {
    const turns = this._getChannelActiveTurns(channelId);
    this._broadcast('typing', {
      channelId,
      nodeId,
      active: turns.length > 0,
      phase:
        turns.length === 0
          ? null
          : turns.length === 1
            ? `[${turns[0].model}] ${turns[0].phase}`
            : `${turns.length}개 모델 동시 실행 중 (${turns.map((t) => `${t.model}: ${t.phase}`).join(' · ')})`,
      activeModels: turns.map((t) => ({ model: t.model, provider: t.provider, phase: t.phase, turnId: t.turnId })),
    });
  }

  _validateOrchestrator(raw) {
    if (raw === null || raw === '' || raw === false) return null;
    if (raw === undefined) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('orchestrator must be an object or null');
    }
    const nodeId = String(raw.nodeId || raw.node || '').trim();
    if (!nodeId || !this.nodes.has(nodeId)) {
      throw new Error(`Unknown orchestrator node "${nodeId}"`);
    }
    const model = normalizeModelId(raw.model || this.config.defaults.model);
    const normalized = normalizeOrchestrator({
      nodeId,
      model,
      effort: raw.effort,
      label: raw.label,
      instructions: raw.instructions,
      autoRoute: raw.autoRoute,
      autoDispatch: raw.autoDispatch,
      maxDispatchRounds: raw.maxDispatchRounds,
    });
    if (!normalized) throw new Error('Invalid orchestrator configuration');
    return normalized;
  }

  createChannel(input = {}) {
    const nodeId = input.nodeId && this.nodes.has(input.nodeId) ? input.nodeId : this._localNodeId();
    const nodeCfg = this.config.nodes[nodeId];
    const selectedModels = normalizeTargetModels(
      input.models?.length ? input.models : input.model,
      this.config.defaults.model
    );
    const validatedOrch = input.orchestrator !== undefined ? this._validateOrchestrator(input.orchestrator) : null;
    const ch = this.store.createChannel({
      name: input.name || `${nodeId}-room`,
      slug: input.slug,
      nodeId,
      cwd: input.cwd || nodeCfg.defaultCwd,
      models: selectedModels,
      effort: input.effort || this.config.defaults.effort,
      serviceTier: normalizeServiceTier(
        input.serviceTier !== undefined ? input.serviceTier : input.fast,
        this.config.defaults.serviceTier || 'default'
      ),
      autoGoal: Boolean(input.autoGoal),
      groupSync: input.groupSync !== undefined ? Boolean(input.groupSync) : true,
      triggerMode: normalizeTriggerMode(input.triggerMode),
      orchestrator: validatedOrch,
      sandbox: input.sandbox || this.config.defaults.sandbox,
      approvalPolicy: input.approvalPolicy || this.config.defaults.approvalPolicy,
      topic: input.topic || '',
    });
    const enriched = this._enrichChannel(ch);
    this._broadcast('channel:upsert', enriched);
    return enriched;
  }

  updateChannel(idOrSlug, patch = {}) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const nextPatch = { ...patch };
    if (patch.models !== undefined) {
      nextPatch.models = normalizeTargetModels(patch.models, patch.model || ch.model);
    } else if (patch.model !== undefined) {
      nextPatch.model = normalizeModelId(patch.model);
    }
    if (patch.serviceTier !== undefined || patch.fast !== undefined) {
      nextPatch.serviceTier = normalizeServiceTier(
        patch.serviceTier !== undefined ? patch.serviceTier : patch.fast,
        ch.serviceTier
      );
      delete nextPatch.fast;
    }
    if (patch.triggerMode !== undefined) {
      nextPatch.triggerMode = normalizeTriggerMode(patch.triggerMode, ch.triggerMode);
    }
    if (patch.orchestrator !== undefined) {
      nextPatch.orchestrator = this._validateOrchestrator(patch.orchestrator);
      // Force thread/resume on next turn so updated orchestrator developerInstructions take effect cleanly
      const targetOrch = nextPatch.orchestrator || ch.orchestrator;
      if (targetOrch) {
        const tKey = this._threadStoreKey(ch, targetOrch.model, targetOrch.nodeId);
        const existingTid = ch.modelThreads?.[tKey];
        if (existingTid) this.loadedThreads.delete(`${targetOrch.nodeId}:${existingTid}`);
      }
    }
    if (patch.nodeId && patch.nodeId !== ch.nodeId) {
      if (!this.nodes.has(patch.nodeId)) throw new Error(`Unknown node: ${patch.nodeId}`);
      nextPatch.threadId = null;
      nextPatch.modelThreads = {};
      nextPatch.modelSeenSeq = {};
      if (!patch.cwd) nextPatch.cwd = this.config.nodes[patch.nodeId].defaultCwd;
    }
    const updated = this.store.updateChannel(ch.id, nextPatch);
    const enriched = this._enrichChannel(updated);
    this._broadcast('channel:upsert', enriched);
    return enriched;
  }

  deleteChannel(idOrSlug) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) return false;
    if (this._getChannelActiveTurns(ch.id).length > 0) {
      this.interruptTurn({ channelId: ch.id, authorKind: 'system', authorName: 'System' }).catch(() => {});
    }
    this.stopGoal(ch.id, { silent: true });
    this.stopRelay(ch.id, { silent: true });
    this.pausedQueues.delete(ch.id);
    this._clearDrainTimer(ch.id);
    for (const k of Object.keys(ch.modelThreads || {})) {
      const { nodeId: tidNode, model: tidModel } = this._parseThreadStoreKey(ch, k);
      if (isAgyModelId(tidModel)) {
        this.agyNodes.get(tidNode)?.killWorker(this._turnKey(ch.id, tidModel, tidNode));
      }
    }
    const ok = this.store.deleteChannel(ch.id);
    if (ok) this._broadcast('channel:delete', { id: ch.id });
    return ok;
  }

  _assertWorkerTargetAllowed({ workerNode = null, channel = null, node = null, action = 'send' }) {
    const srcNode = typeof workerNode === 'string' && workerNode.trim() ? workerNode.trim().toLowerCase() : null;
    if (!srcNode) return;
    const existing = channel ? this.store.getChannel(channel) : null;
    const requestedNode = typeof node === 'string' && node.trim() ? node.trim().toLowerCase() : null;

    if (action === 'send') {
      if (existing) {
        if (existing.nodeId === srcNode) {
          throw new Error(
            `AgentCord recursion guard: worker on node "${srcNode}" cannot send to or hijack existing "${srcNode}" channel "#${existing.slug}". Use a separate remote channel slug with a different node.`
          );
        }
        if (requestedNode && requestedNode === srcNode) {
          throw new Error(
            `AgentCord recursion guard: worker on node "${srcNode}" cannot switch channel "#${existing.slug}" onto own node "${srcNode}".`
          );
        }
        return;
      }
      if (!requestedNode || requestedNode === srcNode) {
        const otherIds = Object.values(this.config.nodes || {})
          .filter((n) => n.id !== srcNode)
          .map((n) => `"${n.id}"`);
        const availableHint = otherIds.length ? ` (available: ${otherIds.join(', ')})` : '';
        throw new Error(
          `AgentCord recursion guard: worker on node "${srcNode}" cannot delegate to its own node "${srcNode}". Specify a remote target node${availableHint}.`
        );
      }
      return;
    }

    if (!existing) {
      throw new Error(`Channel not found: ${channel}`);
    }
    if (existing.nodeId === srcNode) {
      throw new Error(
        `AgentCord recursion guard: worker on node "${srcNode}" cannot ${action} channel "#${existing.slug}" on its own node "${srcNode}".`
      );
    }
  }

  _buildDeveloperInstructions(ch, nodeCfg, { execNodeId = null, orchestratorRole = null } = {}) {
    const activeNodeId = execNodeId || ch.nodeId;
    const base =
      'You are collaborating in AgentCord with participants, Claude, Antigravity, and peer models. Keep responses clear, structured, and concrete with verified file paths and command outputs. When sharing screenshots or generated images from this machine or the web, embed them with Markdown image syntax ![caption](absolute_path_or_url) so they render inline in chat. When sharing downloadable files or build artifacts (APK, ZIP, logs, patches, reports, etc.), link them with Markdown [filename](absolute_path) so participants can download them directly.';

    if (orchestratorRole) {
      const otherNodes = Object.values(this.config.nodes || {}).filter((n) => n.enabled && n.id !== activeNodeId);
      const peerDesc = otherNodes
        .map((n) => {
          const details = [];
          if (n.os) details.push(`os=${n.os}`);
          if (n.defaultCwd) details.push(`defaultCwd=${n.defaultCwd}`);
          if (Array.isArray(n.tags) && n.tags.length > 0) details.push(`tags=[${n.tags.join(', ')}]`);
          const metaPairs = Object.entries(n.meta || {}).map(([k, v]) => `${k}=${v}`);
          if (metaPairs.length > 0) details.push(`meta={${metaPairs.join(', ')}}`);
          return `- "${n.id}" (${n.label}${details.length ? `; ${details.join('; ')}` : ''})`;
        })
        .join('\n');
      const roleTitle = orchestratorRole.label ? ` (${orchestratorRole.label})` : '';
      const peerBlock = peerDesc
        ? `Available worker nodes you can coordinate or delegate to via AgentCord MCP (cord_nodes, cord_send, cord_read) or direct @<nodeId> instructions:\n${peerDesc}`
        : 'No other enabled worker nodes are currently registered; coordinate directly within this channel.';
      const customBlock = orchestratorRole.instructions ? `\nCustom orchestrator instructions:\n${orchestratorRole.instructions}` : '';
      return (
        `${base} ` +
        `You are the designated Channel Orchestrator${roleTitle} for channel "#${ch.slug}", running on node "${activeNodeId}" (${nodeCfg?.label || activeNodeId}). ` +
        `Plan work clearly, break tasks into verifiable steps, and coordinate worker nodes cleanly without conflicting edits.\n` +
        `${peerBlock}${customBlock}`
      );
    }

    const remotePeers = Object.values(this.config.nodes || {}).filter((n) => n.enabled && n.id !== activeNodeId);
    if (nodeCfg?.transport === 'stdio' && remotePeers.length > 0) {
      const peerIds = remotePeers.map((n) => `"${n.id}"`).join('|');
      const peerDesc = remotePeers
        .map((n) => {
          const details = [];
          if (n.os) details.push(n.os);
          if (n.defaultCwd) details.push(`default cwd: ${n.defaultCwd}`);
          if (Array.isArray(n.tags) && n.tags.length > 0) details.push(`tags: ${n.tags.join(',')}`);
          return `"${n.id}" (${n.label}${details.length ? `; ${details.join('; ')}` : ''})`;
        })
        .join(', ');
      return (
        `${base} ` +
        `You are running on local node "${activeNodeId}". Available remote AgentCord nodes: ${peerDesc}. ` +
        `Whenever a task needs to run on a remote machine, NEVER use legacy agent-bridge, NEVER generate PowerShell/config repair scripts for agent-bridge, and NEVER send files via tailscale file to bootstrap another agent. ` +
        `Instead, directly use the built-in AgentCord MCP tools: call cord_nodes to inspect live nodes/models, call cord_send(channel="<separate-remote-slug>", node=${peerIds}, cwd="...", model="...", effort="...", message="...") to execute directly on that remote node, and call cord_read(channel="...", wait_for_reply=true, after_seq=..., timeout_sec=120) if a long remote turn returns running_timeout. Never call cord_send targeting your own node ("${activeNodeId}").`
      );
    }
    return (
      `${base} ` +
      `You are executing directly on node "${activeNodeId}" (${nodeCfg?.label || activeNodeId}). Perform commands and file edits directly on this machine; never use legacy agent-bridge.`
    );
  }

  inviteChannelNode(idOrSlug, { nodeId, model = null, cwd = null, effort = undefined } = {}) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const cleanNodeId = String(nodeId || '').trim();
    if (!cleanNodeId || !this.nodes.has(cleanNodeId) || !this.config.nodes?.[cleanNodeId]) {
      throw new Error(`Unknown node "${cleanNodeId}"`);
    }
    const nodeCfg = this.config.nodes[cleanNodeId];
    const catalog = this.getModelCatalog(cleanNodeId);
    const defaultNodeModel =
      catalog.find((m) => m.provider !== 'antigravity' && m.isDefault)?.id ||
      catalog.find((m) => m.provider !== 'antigravity')?.id ||
      catalog[0]?.id ||
      ch.model ||
      this.config.defaults.model;
    const resolvedModel = model && String(model).trim() ? normalizeModelId(model) : defaultNodeModel;
    const resolvedCwd = cwd && String(cwd).trim() ? String(cwd).trim() : nodeCfg.defaultCwd || ch.cwd;

    const existing = Array.isArray(ch.participants) ? ch.participants : [];
    const prevEntry = existing.find((p) => p.nodeId === cleanNodeId) || null;
    const alreadyIn = Boolean(prevEntry);
    const nextEntry = {
      nodeId: cleanNodeId,
      model: resolvedModel,
      cwd: resolvedCwd,
      addedAt: prevEntry?.addedAt || Date.now(),
    };
    const rawEffort = effort === undefined ? prevEntry?.effort : effort;
    if (rawEffort !== undefined && rawEffort !== null && String(rawEffort).trim()) {
      nextEntry.effort = String(rawEffort).trim().toLowerCase();
    }

    const nextParticipants = alreadyIn
      ? existing.map((p) => (p.nodeId === cleanNodeId ? nextEntry : p))
      : [...existing, nextEntry];
    const updated = this.store.updateChannel(ch.id, { participants: nextParticipants });
    const enriched = this._enrichChannel(updated);
    const hostDisplay = nodeCfg.meta?.hostname || nodeCfg.label || cleanNodeId;
    if (!alreadyIn) {
      this.postNote({
        channelId: ch.id,
        authorKind: 'system',
        authorName: 'System',
        message: `🖥️ **${hostDisplay}** (\`@${hostDisplay}\` / \`@${cleanNodeId}\`) PC 세션이 초대되었습니다 · 모델: \`${resolvedModel}\`${nextEntry.effort ? ` · Effort: \`${nextEntry.effort}\`` : ''} · 경로: \`${resolvedCwd}\``,
      });
    } else {
      this._broadcast('channel:upsert', enriched);
    }
    return this._enrichChannel(this.store.getChannel(ch.id));
  }

  removeChannelNode(idOrSlug, nodeId) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const cleanNodeId = String(nodeId || '').trim();
    const existing = Array.isArray(ch.participants) ? ch.participants : [];
    const had = existing.some((p) => p.nodeId === cleanNodeId);
    if (!had) return this._enrichChannel(ch);
    const nextParticipants = existing.filter((p) => p.nodeId !== cleanNodeId);
    this.store.updateChannel(ch.id, { participants: nextParticipants });
    const nodeCfg = this.config.nodes?.[cleanNodeId];
    const hostDisplay = nodeCfg?.meta?.hostname || nodeCfg?.label || cleanNodeId;
    this.postNote({
      channelId: ch.id,
      authorKind: 'system',
      authorName: 'System',
      message: `🚪 **${hostDisplay}** (\`@${cleanNodeId}\`) PC 세션이 이 방에서 나갔습니다.`,
    });
    return this._enrichChannel(this.store.getChannel(ch.id));
  }

  _findFallbackAgyNodeId(ch, preferredModel = null) {
    const participants = Array.isArray(ch?.participants) ? ch.participants : [];
    const normModel = preferredModel ? normalizeModelId(preferredModel) : null;
    if (normModel) {
      const exactPart = participants.find(
        (p) =>
          p.model === normModel &&
          this.config.nodes?.[p.nodeId]?.enabled &&
          this.agyNodes.get(p.nodeId)?.status === 'online'
      );
      if (exactPart) return exactPart.nodeId;
    }
    const anyOnlinePart = participants.find(
      (p) => this.config.nodes?.[p.nodeId]?.enabled && this.agyNodes.get(p.nodeId)?.status === 'online'
    );
    if (anyOnlinePart) return anyOnlinePart.nodeId;
    for (const [nid, agyClient] of this.agyNodes.entries()) {
      if (this.config.nodes?.[nid]?.enabled && agyClient?.status === 'online') return nid;
    }
    return null;
  }

  _resolveAgyTarget(preferredNodeId, model, ch) {
    const cleanModel = normalizeModelId(model);
    if (!isAgyModelId(cleanModel)) return { nodeId: preferredNodeId, cwd: null, effort: null };
    const preferredAgy = this.agyNodes.get(preferredNodeId);
    if (preferredAgy?.status === 'online') {
      return { nodeId: preferredNodeId, cwd: null, effort: null };
    }
    const fallbackNodeId = this._findFallbackAgyNodeId(ch, cleanModel);
    if (!fallbackNodeId) return { nodeId: preferredNodeId, cwd: null, effort: null };
    const part = (ch?.participants || []).find((p) => p.nodeId === fallbackNodeId);
    return {
      nodeId: fallbackNodeId,
      cwd: part?.cwd || null,
      effort: part?.effort || null,
    };
  }

  _parseMessageMentions(text, ch) {
    const raw = String(text || '');
    const enabledNodes = Object.values(this.config.nodes || {}).filter((n) => n.enabled);
    const aliasToNodeId = new Map();
    const registerAlias = (alias, id) => {
      const clean = String(alias || '').trim().toLowerCase();
      if (!clean || clean === 'all' || clean === 'orchestrator') return;
      if (!aliasToNodeId.has(clean)) aliasToNodeId.set(clean, id);
    };
    // Exact node IDs get highest priority
    for (const n of enabledNodes) registerAlias(n.id, n.id);
    // Then hostnames (meta.hostname / label) so @DESKTOP-HBOOGT1 works natively
    for (const n of enabledNodes) {
      if (n.meta?.hostname) registerAlias(n.meta.hostname, n.id);
      if (n.label && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(String(n.label).trim())) {
        registerAlias(n.label, n.id);
      }
      const paren = String(n.label || '').match(/\(([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\)\s*$/);
      if (paren?.[1]) registerAlias(paren[1], n.id);
    }
    // Then short codes (@HBOO, @O35K, @6NPK, @MAC)
    for (const n of enabledNodes) {
      if (n.short) registerAlias(n.short, n.id);
    }

    const knownModels = new Map();
    for (const m of ch?.models || []) {
      knownModels.set(String(m).toLowerCase(), m);
    }
    for (const p of ch?.participants || []) {
      if (p?.model) knownModels.set(String(p.model).toLowerCase(), p.model);
    }
    for (const entry of this.getModelCatalog(ch?.nodeId || null)) {
      if (entry?.id) knownModels.set(String(entry.id).toLowerCase(), entry.id);
    }
    const fallbackAgyNodeId = this._findFallbackAgyNodeId(ch);
    if (fallbackAgyNodeId && fallbackAgyNodeId !== ch?.nodeId) {
      for (const entry of this.getModelCatalog(fallbackAgyNodeId)) {
        if (entry?.id && isAgyModelId(entry.id)) {
          knownModels.set(String(entry.id).toLowerCase(), entry.id);
        }
      }
    }

    const mentionedNodeIds = [];
    const seenNodes = new Set();
    const mentionedModels = [];
    const seenModels = new Set();
    let hasAll = false;
    let hasOrchestrator = false;

    const orchLabel = String(ch?.orchestrator?.label || '').trim().toLowerCase();
    const re = /(?:^|[\s([{"'`])@([\p{L}\p{N}][\p{L}\p{N}._:-]{0,63})/gu;
    for (const m of raw.matchAll(re)) {
      const token = String(m[1] || '').replace(/[.,!?;:]+$/, '');
      const lower = token.toLowerCase();
      if (!lower) continue;
      if (lower === 'all') {
        hasAll = true;
        continue;
      }
      if (lower === 'orchestrator' || (orchLabel && lower === orchLabel)) {
        hasOrchestrator = true;
        continue;
      }
      if (aliasToNodeId.has(lower)) {
        const realId = aliasToNodeId.get(lower);
        if (!seenNodes.has(realId)) {
          seenNodes.add(realId);
          mentionedNodeIds.push(realId);
        }
        continue;
      }
      if (knownModels.has(lower)) {
        const realModel = knownModels.get(lower);
        if (!seenModels.has(realModel)) {
          seenModels.add(realModel);
          mentionedModels.push(realModel);
        }
      }
    }

    return {
      mentionedNodeIds,
      hasAll,
      hasOrchestrator,
      mentionedModels,
      hasAnyMention: hasAll || hasOrchestrator || mentionedNodeIds.length > 0 || mentionedModels.length > 0,
    };
  }

  resetChannelThread(idOrSlug, model = null, { workerNode = null, nodeId = null } = {}) {
    this._assertWorkerTargetAllowed({ workerNode, channel: idOrSlug, action: 'reset_thread' });
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);

    const target = model ? normalizeModelId(model) : null;
    const targetNode = nodeId ? String(nodeId).trim() : null;
    const threads = { ...(ch.modelThreads || {}) };
    const seenSeq = { ...(ch.modelSeenSeq || {}) };
    const allKeys = [...new Set([...Object.keys(threads), ...Object.keys(seenSeq)])];
    const toClear =
      target || targetNode
        ? allKeys.filter((k) => {
            const parsed = this._parseThreadStoreKey(ch, k);
            const nodeMatch = !targetNode || parsed.nodeId === targetNode;
            const modelMatch = !target || k === target || parsed.model === target;
            return nodeMatch && modelMatch;
          })
        : allKeys;

    for (const k of toClear) {
      const { nodeId: tidNode, model: tidModel } = this._parseThreadStoreKey(ch, k);
      const tid = threads[k];
      if (tid) {
        const key = `${tidNode}:${tid}`;
        this.loadedThreads.delete(key);
        this.threadToTurnKey.delete(key);
        this.threadToMeta.delete(key);
      }
      if (isAgyModelId(tidModel)) {
        this.agyNodes.get(tidNode)?.killWorker(this._turnKey(ch.id, tidModel, tidNode));
      }
      delete threads[k];
      delete seenSeq[k];
    }

    if (!target && !targetNode) {
      const last = this.store.listMessages(ch.id, { limit: 1 }).at(-1);
      if (last?.seq) this.carryoverAfterSeq.set(ch.id, last.seq);
      this.stopGoal(ch.id, { silent: true });
      this.stopRelay(ch.id, { silent: true });
      this.stopOrchestratorLoop(ch.id, { silent: true });
      this.store.clearPendingHandoffs(ch.id);
    }
    const updated = this.store.updateChannel(ch.id, {
      modelThreads: threads,
      modelSeenSeq: seenSeq,
      threadId: threads[ch.model] || null,
    });
    const nodeCfg = targetNode ? this.config.nodes?.[targetNode] : null;
    const nodeLabel = nodeCfg?.meta?.hostname || nodeCfg?.label || targetNode;
    const resetTargetDesc =
      targetNode && target
        ? `\`${nodeLabel}\` · \`${target}\``
        : targetNode
          ? `\`${nodeLabel}\` (\`@${targetNode}\`)`
          : target
            ? `\`${target}\``
            : null;
    this.postNote({
      channelId: ch.id,
      authorKind: 'system',
      authorName: 'System',
      message: resetTargetDesc
        ? `${resetTargetDesc} 스레드가 초기화되었습니다. 다음 메시지부터 새 컨텍스트로 시작합니다.`
        : '모든 모델 스레드가 초기화되었습니다. 다음 메시지부터 새 컨텍스트로 시작합니다.',
    });
    const enriched = this._enrichChannel(updated);
    this._broadcast('channel:upsert', enriched);
    return enriched;
  }

  resolveOrCreateChannel({ channel, node, cwd, model, models, effort, serviceTier, fast, sandbox, approvalPolicy, topic }) {
    const desiredModels =
      Array.isArray(models) && models.length > 0
        ? normalizeTargetModels(models)
        : model
          ? [normalizeModelId(model)]
          : null;
    const requestedTier =
      serviceTier !== undefined
        ? normalizeServiceTier(serviceTier)
        : fast !== undefined
          ? normalizeServiceTier(fast)
          : null;

    if (channel) {
      const existing = this.store.getChannel(channel);
      if (existing) {
        const patch = {};
        if (node && node !== existing.nodeId) {
          patch.nodeId = node;
          patch.threadId = null;
          patch.modelThreads = {};
          patch.modelSeenSeq = {};
          patch.cwd = cwd || this.config.nodes[node]?.defaultCwd || existing.cwd;
        } else if (cwd && cwd !== existing.cwd) {
          patch.cwd = cwd;
        }
        if (desiredModels && JSON.stringify(desiredModels) !== JSON.stringify(existing.models)) {
          patch.models = desiredModels;
        }
        if (effort && effort !== existing.effort) patch.effort = effort;
        if (requestedTier && requestedTier !== existing.serviceTier) patch.serviceTier = requestedTier;
        if (sandbox && sandbox !== existing.sandbox) patch.sandbox = sandbox;
        if (approvalPolicy && approvalPolicy !== existing.approvalPolicy) patch.approvalPolicy = approvalPolicy;
        if (Object.keys(patch).length > 0) {
          return this.updateChannel(existing.id, patch);
        }
        return this._enrichChannel(existing);
      }
      return this.createChannel({
        name: channel,
        slug: channel,
        nodeId: node || this._localNodeId(),
        cwd,
        models: desiredModels || [this.config.defaults.model],
        effort,
        serviceTier: requestedTier ?? this.config.defaults.serviceTier ?? 'default',
        sandbox,
        approvalPolicy,
        topic,
      });
    }
    const list = this.store.listChannels({ nodeId: node || null });
    if (list.length > 0) {
      const first = list[0];
      if (requestedTier && requestedTier !== first.serviceTier) {
        return this.updateChannel(first.id, { serviceTier: requestedTier });
      }
      return this._enrichChannel(first);
    }
    return this.createChannel({
      name: node ? `${node}-general` : 'general',
      nodeId: node || this._localNodeId(),
      cwd,
      models: desiredModels || [this.config.defaults.model],
      effort,
      serviceTier: requestedTier ?? this.config.defaults.serviceTier ?? 'default',
      sandbox,
      approvalPolicy,
    });
  }

  postNote({ channelId, authorKind = 'owner', authorName, authorId = null, message, replyToId = null }) {
    const ch = this.store.getChannel(channelId);
    if (!ch) throw new Error(`Channel not found: ${channelId}`);
    const auth = normalizeAuthor(authorKind, authorName, authorId);
    const msg = this.store.appendMessage({
      channelId: ch.id,
      ...auth,
      replyToId,
      content: String(message || ''),
      status: 'completed',
    });
    this._broadcast('message:new', msg);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
    return { channel: this._enrichChannel(this.store.getChannel(ch.id)), message: msg };
  }

  togglePin(messageId) {
    const updated = this.store.togglePinMessage(messageId);
    if (!updated) throw new Error(`Message not found: ${messageId}`);
    this._broadcast('message:update', updated);
    return updated;
  }

  listPins(channelIdOrSlug) {
    const ch = this.store.getChannel(channelIdOrSlug);
    if (!ch) throw new Error(`Channel not found: ${channelIdOrSlug}`);
    return this.store.listPinnedMessages(ch.id);
  }

  toggleReaction(messageId, emoji, actorId = 'owner') {
    const updated = this.store.toggleReaction(messageId, emoji, actorId);
    if (!updated) throw new Error(`Message not found: ${messageId}`);
    this._broadcast('message:update', updated);
    return updated;
  }

  deleteMessage(messageId) {
    const deleted = this.store.deleteMessage(messageId);
    if (!deleted) throw new Error(`Message not found: ${messageId}`);
    this._broadcast('message:delete', { id: deleted.id, channelId: deleted.channelId });
    return deleted;
  }

  exportChannel(idOrSlug, { format = 'md', pinnedOnly = false, sinceSeq = null, limit = 200 } = {}) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const cleanSince =
      sinceSeq !== null && sinceSeq !== undefined && sinceSeq !== '' && Number.isFinite(Number(sinceSeq))
        ? Math.trunc(Number(sinceSeq))
        : null;
    const msgs = this.store.listMessages(ch.id, {
      limit: lim,
      sinceSeq: cleanSince,
      pinnedOnly: Boolean(pinnedOnly),
      maxLimit: 1000,
    });
    const exportedAt = new Date().toISOString();
    const channelMeta = {
      id: ch.id,
      slug: ch.slug,
      name: ch.name,
      nodeId: ch.nodeId,
      triggerMode: ch.triggerMode || 'always',
      orchestrator: ch.orchestrator || null,
      models: ch.models,
      effort: ch.effort,
      serviceTier: ch.serviceTier,
      sandbox: ch.sandbox,
      approvalPolicy: ch.approvalPolicy,
      cwd: ch.cwd,
      topic: ch.topic || '',
      exportedAt,
    };

    const exportedMessages = msgs.map((m) => ({
      id: m.id,
      seq: m.seq,
      createdAt: m.createdAt,
      authorId: m.authorId,
      authorName: m.authorName,
      authorKind: m.authorKind,
      nodeId: m.nodeId || null,
      model: m.model || null,
      status: m.status,
      pinned: Boolean(m.pinned),
      reactions: m.reactions || {},
      content: m.content || '',
      activities: summarizeActivity(m.activities),
      attachments: extractMessageAttachments(m.content),
    }));

    const lines = [
      `# #${ch.name} (${ch.nodeId.toUpperCase()})`,
      '',
      `- Models: \`${ch.models.join('`, `')}\``,
      `- Trigger Mode: \`${channelMeta.triggerMode}\`${ch.orchestrator ? ` | Orchestrator: \`${ch.orchestrator.nodeId} / ${ch.orchestrator.model}\`${ch.orchestrator.label ? ` (${ch.orchestrator.label})` : ''}` : ''}`,
      `- Effort: \`${ch.effort}\` | Fast: \`${ch.serviceTier === 'fast' ? 'ON' : 'OFF'}\` | Sandbox: \`${ch.sandbox}\` | Approval: \`${ch.approvalPolicy}\``,
      `- CWD: \`${ch.cwd}\``,
      `- Exported At: \`${exportedAt}\`${pinnedOnly ? ' (Pinned Only)' : ''}`,
      '',
      '---',
      '',
    ];
    for (const m of exportedMessages) {
      const ts = new Date(m.createdAt).toLocaleString('ko-KR', { hour12: false });
      const nodeTag = m.nodeId ? ` @${m.nodeId}` : '';
      const modelTag = m.model ? ` [${m.model}]` : '';
      const pinTag = m.pinned ? ' 📌' : '';
      lines.push(`### ${m.authorName}${nodeTag}${modelTag}${pinTag} · #${m.seq} · ${ts}`);
      if (m.activities?.commands?.length) {
        lines.push(`> 실행 명령: ${m.activities.commands.map((c) => `\`${c.command}\` (${c.status})`).join(', ')}`);
      }
      if (m.activities?.files?.length) {
        lines.push(`> 변경 파일: ${m.activities.files.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (m.attachments?.length) {
        lines.push(`> 첨부: ${m.attachments.map((a) => `[${a.label || a.kind}](${a.url})`).join(', ')}`);
      }
      const rxPairs = Object.entries(m.reactions || {})
        .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
        .map(([em, arr]) => `${em} ${arr.length}`);
      if (rxPairs.length) {
        lines.push(`> 반응: ${rxPairs.join(' · ')}`);
      }
      lines.push('', m.content || '(내용 없음)', '');
    }

    return {
      format: format === 'json' ? 'json' : 'md',
      channel: channelMeta,
      messages: exportedMessages,
      markdown: lines.join('\n'),
    };
  }

  exportChannelMarkdown(idOrSlug) {
    const res = this.exportChannel(idOrSlug, { format: 'md', limit: 300 });
    return { channel: res.channel, markdown: res.markdown };
  }

  // --- Provider 1: Codex App-Server Turn (with transient-only reconnect retry; NEVER retries policy blocks) ---
  _computeGroupContextDelta(ch, priorMessages, targetModel, promptSeq, activeTargets = [], targetNodeId = null) {
    if (!ch || ch.groupSync === false) return '';
    const floorSeq = this.carryoverAfterSeq.get(ch.id) || 0;
    const seenKey = this._threadStoreKey(ch, targetModel, targetNodeId);
    const storedSeen = ch.modelSeenSeq?.[seenKey];
    let afterSeq =
      storedSeen !== undefined && storedSeen !== null && storedSeen !== '' && Number.isFinite(Number(storedSeen))
        ? Number(storedSeen)
        : null;

    if (afterSeq == null) {
      // Legacy threads created before model_seen_seq existed: infer baseline from this model's last reply
      const execNodeId = targetNodeId || ch.nodeId;
      const lastSelf = [...(priorMessages || [])]
        .reverse()
        .find(
          (m) =>
            (m.authorKind === 'codex' || m.authorKind === 'agy') &&
            m.model === targetModel &&
            (!m.nodeId || m.nodeId === execNodeId)
        );
      if (lastSelf) {
        if (lastSelf.batchId) {
          const batchSeqs = (priorMessages || [])
            .filter((m) => m.batchId === lastSelf.batchId)
            .map((m) => Number(m.seq || 0))
            .filter((s) => s > 0);
          afterSeq = batchSeqs.length ? Math.min(...batchSeqs) - 1 : Number(lastSelf.seq || 0);
        } else {
          afterSeq = Number(lastSelf.seq || 0);
        }
      } else {
        afterSeq = 0;
      }
    }

    afterSeq = Math.max(afterSeq, floorSeq);
    const participants = [...new Set([...(ch.models || []), ...(activeTargets || [])].filter(Boolean))];
    return buildGroupContextDelta(priorMessages, {
      channelSlug: ch.slug,
      targetModel,
      participants,
      afterSeq,
      beforeSeq: promptSeq || Infinity,
      hasMultipleModels: participants.length > 1 || Boolean(targetNodeId && targetNodeId !== ch.nodeId),
    });
  }

  async _executeCodexAttempt({
    ch,
    nodeClient,
    targetNodeId = null,
    targetModel,
    orchestratorRole = null,
    isAutoDispatched = false,
    isAutoCallback = false,
    dispatchBatchId = null,
    cwdOverride = null,
    message,
    batchId,
    sandboxOverride = null,
    effortOverride = null,
    reviewTarget = null,
    historyCarryover = '',
    groupDelta = '',
    seenSeq = null,
    goalObjective = null,
  }) {
    const execNodeId = targetNodeId || ch.nodeId;
    const nodeCfg = this.config.nodes[execNodeId];
    const execCwd = cwdOverride || (execNodeId === ch.nodeId ? ch.cwd : nodeCfg?.defaultCwd || ch.cwd);
    const turnKey = this._turnKey(ch.id, targetModel, execNodeId);
    const threadStoreKey = this._threadStoreKey(ch, targetModel, execNodeId);
    const effectiveSandbox = sandboxOverride || ch.sandbox;
    const effectiveEffort = clampEffortForModel(effortOverride || ch.effort, nodeClient.models, targetModel);
    const canonicalTier = normalizeServiceTier(ch.serviceTier);
    const effectiveServiceTier = resolveCodexServiceTier(canonicalTier, nodeClient.models, targetModel);

    const developerInstructions = this._buildDeveloperInstructions(ch, nodeCfg, { execNodeId, orchestratorRole });
    let threadId =
      ch.modelThreads?.[threadStoreKey] ||
      (execNodeId === ch.nodeId && targetModel === ch.model ? ch.threadId : null);
    let isNewThread = false;
    const threadKey = threadId ? `${execNodeId}:${threadId}` : null;
    if (threadId && !this.loadedThreads.has(threadKey)) {
      try {
        await nodeClient.request('thread/resume', {
          threadId,
          cwd: execCwd,
          model: targetModel,
          serviceTier: effectiveServiceTier,
          sandbox: effectiveSandbox,
          approvalPolicy: ch.approvalPolicy,
          developerInstructions,
          excludeTurns: true,
        });
        this.loadedThreads.add(threadKey);
      } catch (err) {
        const errMsg = String(err?.message || '');
        if (/active writer|thread-store conflict/i.test(errMsg)) {
          throw new Error(
            `Codex 세션(${threadId.slice(0, 8)}…)이 다른 Codex 앱에서 열려 있습니다(active writer). Codex 앱에서 해당 세션을 닫거나 종료한 뒤 다시 시도해 주세요.`
          );
        }
        threadId = null;
      }
    }

    if (!threadId) {
      isNewThread = true;
      const started = await nodeClient.request('thread/start', {
        cwd: execCwd,
        model: targetModel,
        serviceTier: effectiveServiceTier,
        sandbox: effectiveSandbox,
        approvalPolicy: ch.approvalPolicy,
        developerInstructions,
      });
      threadId = started?.thread?.id;
      if (!threadId) throw new Error(`codex app-server did not return a thread id for ${targetModel}`);
      this.store.setChannelModelThread(ch.id, threadStoreKey, threadId);
      this.loadedThreads.add(`${execNodeId}:${threadId}`);
    }

    if (goalObjective) {
      await nodeClient
        .request('thread/goal/set', { threadId, objective: String(goalObjective).slice(0, 2000) }, 3000)
        .catch(() => {});
    }

    const handoffPrefix = this._consumePendingHandoffPrefix(ch.id, targetModel);
    const carryoverPart = isNewThread && historyCarryover ? historyCarryover : '';
    const groupDeltaPart = !isNewThread && groupDelta ? groupDelta : '';
    const finalMessage = `${handoffPrefix}${carryoverPart}${groupDeltaPart}${String(message || '')}`;

    const nThreadKey = `${execNodeId}:${threadId}`;
    this.threadToTurnKey.set(nThreadKey, turnKey);
    this.threadToMeta.set(nThreadKey, { channelId: ch.id, nodeId: execNodeId, model: targetModel });

    const authorDisplay = orchestratorRole
      ? `${orchestratorRole.label || 'Orchestrator'} · ${nodeCfg.short}`
      : `Codex · ${nodeCfg.short}`;

    const codexMsg = this.store.appendMessage({
      channelId: ch.id,
      authorId: `codex-${execNodeId}-${targetModel}`,
      authorName: authorDisplay,
      authorKind: 'codex',
      nodeId: execNodeId,
      model: targetModel,
      serviceTier: canonicalTier,
      batchId,
      content: '',
      status: 'streaming',
      activities: [],
    });
    this._broadcast('message:new', codexMsg);

    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const tokenBaseline = this._resolveTurnTokenBaseline(ch.id, targetModel, threadId, {
      isAgy: false,
      isNewThread,
    });

    const turnState = {
      provider: 'codex',
      turnKey,
      channelId: ch.id,
      nodeId: execNodeId,
      model: targetModel,
      serviceTier: canonicalTier,
      authorId: codexMsg.authorId,
      authorName: codexMsg.authorName,
      authorKind: codexMsg.authorKind,
      orchestratorRole: orchestratorRole || null,
      isAutoDispatched: Boolean(isAutoDispatched),
      isAutoCallback: Boolean(isAutoCallback),
      dispatchBatchId: dispatchBatchId || null,
      threadId,
      turnId: null,
      messageId: codexMsg.id,
      startedAt: Date.now(),
      phase: '생각하는 중...',
      content: '',
      agentItemTexts: new Map(),
      agentItemOrder: [],
      items: new Map(),
      itemOrder: [],
      tokenBaseline,
      tokenUsage: null,
      lastPersistAt: 0,
      persistTimer: null,
      resolveDone,
      donePromise,
      settled: false,
    };
    this.activeTurns.set(turnKey, turnState);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
    this._emitChannelTyping(ch.id, execNodeId);

    try {
      let turnRes = null;
      if (reviewTarget) {
        try {
          turnRes = await nodeClient.request('review/start', {
            threadId,
            target: reviewTarget,
            delivery: 'inline',
          });
        } catch {
          turnRes = null;
        }
      }
      if (!turnRes) {
        turnRes = await nodeClient.request('turn/start', {
          threadId,
          input: buildCodexUserInput(finalMessage),
          cwd: execCwd,
          model: targetModel,
          serviceTier: effectiveServiceTier,
          effort: effectiveEffort,
          approvalPolicy: ch.approvalPolicy,
          sandboxPolicy: sandboxModeToPolicy(effectiveSandbox, execCwd),
        });
      }
      if (seenSeq != null) {
        this.store.setChannelModelSeenSeq(ch.id, threadStoreKey, seenSeq);
      }
      if (turnRes?.turn?.id && !turnState.turnId) {
        turnState.turnId = turnRes.turn.id;
        this.store.updateMessage(codexMsg.id, { turnId: turnState.turnId });
      }
    } catch (err) {
      const errInfo = classifyTurnError(err);
      this._finalizeTurn(turnState, 'failed', `Codex (${targetModel}) turn/start 실패: ${err.message}`, errInfo);
    }

    return { turnState, messageId: codexMsg.id };
  }

  async _runSingleCodexTurn(opts) {
    const { ch, nodeClient, targetNodeId = null, targetModel, wait, timeoutMs } = opts;
    const execNodeId = targetNodeId || ch.nodeId;
    const turnKey = this._turnKey(ch.id, targetModel, execNodeId);
    this.cancelledTurnKeys.delete(turnKey);

    const first = await this._executeCodexAttempt(opts);

    // Chain automatic reconnect/resume ONLY for genuine transient transport/server failures.
    // Policy blocks (Daybreak/cyberPolicy), user interrupts, rate limits, and context limits NEVER retry.
    const chainPromise = (async () => {
      let current = first;
      let outcome = await current.turnState.donePromise;
      const maxRetries = this.retryDelaysMs.length;

      for (let retryIdx = 0; retryIdx < maxRetries; retryIdx++) {
        if (
          outcome.status !== 'failed' ||
          !outcome.errorInfo?.retryable ||
          this.cancelledTurnKeys.has(turnKey) ||
          !this.store.getChannel(ch.id)
        ) {
          break;
        }

        const delayMs = this.retryDelaysMs[retryIdx] ?? 1500;
        this.retryingTurns.set(turnKey, {
          channelId: ch.id,
          nodeId: execNodeId,
          model: targetModel,
          attempt: retryIdx + 1,
          maxRetries,
        });
        this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
        this.postNote({
          channelId: ch.id,
          authorKind: 'system',
          authorName: 'System',
          message: `🔄 일시적 연결 오류(\`${outcome.errorInfo.code}\`) 감지 — 재연결 후 자동 재개합니다 (${retryIdx + 1}/${maxRetries})...`,
        });

        await new Promise((r) => {
          const t = setTimeout(r, delayMs);
          t.unref?.();
        });

        const freshCh = this.store.getChannel(ch.id);
        if (this.cancelledTurnKeys.has(turnKey) || !freshCh) {
          this.retryingTurns.delete(turnKey);
          if (freshCh) this._broadcast('channel:upsert', this._enrichChannel(freshCh));
          break;
        }

        try {
          await nodeClient.ensureReady(10_000);
        } catch (err) {
          this.retryingTurns.delete(turnKey);
          this._broadcast('channel:upsert', this._enrichChannel(freshCh));
          const errInfo = classifyTurnError(err);
          outcome = {
            ...outcome,
            status: 'failed',
            errorInfo,
            content: `${outcome.content}\n\n재연결 실패: ${err.message}`,
          };
          break;
        }

        this.retryingTurns.delete(turnKey);
        const resumePrompt = current.turnState.content.trim()
          ? `[이전 턴이 일시적 연결 장애(${outcome.errorInfo.code})로 중단되었습니다. 직전까지 진행한 내용을 중복 없이 이어서 마무리하세요.]\n\n원래 요청:\n${opts.message}`
          : opts.message;

        current = await this._executeCodexAttempt({
          ...opts,
          ch: this.store.getChannel(ch.id) || freshCh,
          message: resumePrompt,
          reviewTarget: null,
          historyCarryover: '',
          groupDelta: '',
          seenSeq: null,
        });
        outcome = await current.turnState.donePromise;
      }

      this.retryingTurns.delete(turnKey);
      if (outcome.status !== 'completed' && this.store.listQueue(ch.id).length > 0) {
        this._pauseQueueWithReason(ch.id, `이전 턴이 완료되지 않아(${outcome.status})`);
      }
      return {
        ...outcome,
        turnState: current.turnState,
        messageId: current.turnState.messageId,
      };
    })();

    if (!wait) {
      chainPromise.catch(() => {});
      return {
        nodeId: execNodeId,
        model: targetModel,
        provider: 'codex',
        status: 'running',
        timedOut: false,
        turnId: first.turnState.turnId,
        replyMessage: this.store.getMessage(first.messageId),
        content: '',
        summary: { commands: [], files: [] },
        durationMs: 0,
        tokenUsage: null,
        errorInfo: null,
      };
    }

    let waitTimer;
    const settled = await Promise.race([
      chainPromise,
      new Promise((resolve) => {
        waitTimer = setTimeout(() => {
          const live = this.activeTurns.get(turnKey) || first.turnState;
          resolve({
            timedOut: true,
            status: 'running',
            content: live.content,
            activities: this._snapshotActivities(live),
            durationMs: Date.now() - first.turnState.startedAt,
            tokenUsage: live.tokenUsage,
            errorInfo: null,
            turnState: live,
            messageId: live.messageId,
          });
        }, timeoutMs);
        waitTimer.unref?.();
      }),
    ]);
    clearTimeout(waitTimer);

    return {
      nodeId: execNodeId,
      model: targetModel,
      provider: 'codex',
      status: settled.timedOut ? 'running_timeout' : settled.status,
      timedOut: Boolean(settled.timedOut),
      turnId: settled.turnState.turnId,
      replyMessage: this.store.getMessage(settled.messageId),
      content: settled.content,
      summary: summarizeActivity(settled.activities),
      durationMs: settled.durationMs,
      tokenUsage: settled.tokenUsage || null,
      errorInfo: settled.errorInfo || null,
    };
  }

  // --- Provider 2: Antigravity CLI (`agy`) Warm Stream-JSON Turn ---
  async _runSingleAgyTurn({
    ch,
    agyClient,
    targetNodeId = null,
    targetModel,
    orchestratorRole = null,
    isAutoDispatched = false,
    isAutoCallback = false,
    dispatchBatchId = null,
    cwdOverride = null,
    message,
    batchId,
    wait,
    timeoutMs,
    sandboxOverride = null,
    effortOverride = null,
    executionMode = null,
    historyCarryover = '',
    groupDelta = '',
    seenSeq = null,
  }) {
    const execNodeId = targetNodeId || ch.nodeId;
    const nodeCfg = this.config.nodes[execNodeId];
    const execCwd = cwdOverride || (execNodeId === ch.nodeId ? ch.cwd : nodeCfg?.defaultCwd || ch.cwd);
    const turnKey = this._turnKey(ch.id, targetModel, execNodeId);
    const threadStoreKey = this._threadStoreKey(ch, targetModel, execNodeId);
    const effectiveSandbox = sandboxOverride || ch.sandbox;
    const { slug: resolvedSlug } = resolveAgyModelSlug(targetModel, effortOverride || ch.effort, agyClient.models);
    const existingConvId = ch.modelThreads?.[threadStoreKey] || null;
    const handoffPrefix = this._consumePendingHandoffPrefix(ch.id, targetModel);
    const orchestratorPrefix =
      orchestratorRole && !existingConvId
        ? `[ORCHESTRATOR CONTEXT]\n${this._buildDeveloperInstructions(ch, nodeCfg, { execNodeId, orchestratorRole })}\n\n`
        : '';
    const carryoverPart = !existingConvId && historyCarryover ? historyCarryover : '';
    const groupDeltaPart = existingConvId && groupDelta ? groupDelta : '';
    const finalMessage = `${orchestratorPrefix}${handoffPrefix}${carryoverPart}${groupDeltaPart}${String(message || '')}`;

    const authorDisplay = orchestratorRole
      ? `${orchestratorRole.label || 'Orchestrator'} · ${nodeCfg.short}`
      : `Antigravity · ${nodeCfg.short}`;

    const agyMsg = this.store.appendMessage({
      channelId: ch.id,
      authorId: `agy-${execNodeId}-${targetModel}`,
      authorName: authorDisplay,
      authorKind: 'agy',
      nodeId: execNodeId,
      model: targetModel,
      batchId,
      content: '',
      status: 'streaming',
      activities: [],
    });
    this._broadcast('message:new', agyMsg);

    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const tokenBaseline = this._resolveTurnTokenBaseline(ch.id, targetModel, existingConvId, {
      isAgy: true,
      isNewThread: !existingConvId,
    });

    const turnState = {
      provider: 'antigravity',
      turnKey,
      channelId: ch.id,
      nodeId: execNodeId,
      model: targetModel,
      serviceTier: null,
      authorId: agyMsg.authorId,
      authorName: agyMsg.authorName,
      authorKind: agyMsg.authorKind,
      orchestratorRole: orchestratorRole || null,
      isAutoDispatched: Boolean(isAutoDispatched),
      isAutoCallback: Boolean(isAutoCallback),
      dispatchBatchId: dispatchBatchId || null,
      resolvedSlug,
      threadId: existingConvId,
      turnId: `agy-${randomUUID().slice(0, 8)}`,
      messageId: agyMsg.id,
      startedAt: Date.now(),
      phase: '생각하는 중...',
      content: '',
      agentItemTexts: new Map(),
      agentItemOrder: [],
      items: new Map(),
      itemOrder: [],
      tokenBaseline,
      tokenUsage: null,
      lastPersistAt: 0,
      persistTimer: null,
      resolveDone,
      donePromise,
      settled: false,
      worker: null,
      cleanupListeners: null,
    };
    this.activeTurns.set(turnKey, turnState);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
    this._emitChannelTyping(ch.id, execNodeId);

    try {
      const worker = await agyClient.acquireWorker(turnKey, {
        cwd: execCwd,
        modelSlug: resolvedSlug,
        conversationId: existingConvId,
        sandbox: effectiveSandbox !== 'danger-full-access',
        autoApprove: ch.approvalPolicy === 'never' || effectiveSandbox !== 'read-only',
        executionMode,
      });
      turnState.worker = worker;

      const onEvent = (ev) => {
        if (turnState.settled) return;
        const cid = ev.conversation_id || ev.step_update?.conversation_id || ev.result?.conversation_id;
        if (cid && cid !== turnState.threadId) {
          turnState.threadId = cid;
          this.store.setChannelModelThread(ch.id, threadStoreKey, cid);
        }

        if (ev.event === 'step_update' && ev.step_update) {
          const su = ev.step_update;
          if (su.usage) {
            turnState.tokenUsage = normalizeAgyUsage(su.usage, {
              threadId: turnState.threadId,
              baseline: turnState.tokenBaseline,
            });
          }

          if (su.step_type === 'agent_response') {
            if (typeof su.text_delta === 'string' && su.text_delta) {
              this._appendAgentItemDelta(turnState, `agy-step-${su.step_index ?? 0}`, su.text_delta);
              turnState.phase = '답변 작성 중...';
              this._broadcast('message:delta', {
                channelId: turnState.channelId,
                messageId: turnState.messageId,
                model: turnState.model,
                delta: su.text_delta,
                content: turnState.content,
              });
              this._schedulePersist(turnState);
            }
          } else if (su.step_type === 'tool') {
            const itemId = `agy-step-${su.step_index ?? turnState.itemOrder.length}`;
            const tName = su.tool_name || su.tool_info?.name || 'tool';
            const params = su.tool_info?.parameters || {};
            const isCmd = tName === 'run_command';
            const isFile =
              tName === 'write_to_file' ||
              tName === 'write_file' ||
              tName === 'replace_file_content' ||
              tName === 'multi_replace_file_content' ||
              tName === 'edit_file';

            this._upsertActivity(turnState, itemId, (a) => {
              if (isCmd) {
                a.kind = 'command';
                a.command = params.CommandLine || params.command || tName;
                a.output = String(su.tool_info?.output || su.tool_info?.error?.message || a.output || '').slice(-12_000);
                a.status = su.state === 'DONE' ? (su.tool_info?.error ? 'failed' : 'completed') : 'inProgress';
                a.exitCode = su.state === 'DONE' ? (su.tool_info?.error ? 1 : 0) : null;
              } else if (isFile) {
                a.kind = 'fileChange';
                const targetPath = params.TargetFile || params.Path || params.path || '';
                a.changes = targetPath ? [{ kind: 'edit', path: targetPath }] : a.changes || [];
                a.status = su.state === 'DONE' ? 'completed' : 'inProgress';
              } else {
                a.kind = 'tool';
                a.tool = tName;
                a.output = String(su.tool_info?.output || '').slice(-4000);
                a.status = su.state === 'DONE' ? 'completed' : 'inProgress';
              }
              if (su.duration_seconds != null) {
                a.durationMs = Math.round(Number(su.duration_seconds) * 1000);
              }
            });
            turnState.phase = isCmd
              ? `명령 실행: ${String(params.CommandLine || tName).slice(0, 50)}`
              : `툴 실행: ${tName}`;
            this._emitLiveUpdate(turnState);
          }
          return;
        }

        if (ev.event === 'result' && ev.result) {
          const r = ev.result;
          if (
            typeof r.response === 'string' &&
            turnState.agentItemOrder.length <= 1 &&
            r.response.trim().length >= turnState.content.trim().length
          ) {
            turnState.content = r.response.trimEnd();
          }
          if (r.usage) {
            turnState.tokenUsage = normalizeAgyUsage(r.usage, {
              threadId: turnState.threadId,
              baseline: turnState.tokenBaseline,
            });
          }
          cleanup();
          const ok = String(r.status || '').toUpperCase() === 'SUCCESS';
          const errMsg = ok ? null : r.error || `Antigravity (${targetModel}) status=${r.status}`;
          this._finalizeTurn(
            turnState,
            ok ? 'completed' : 'failed',
            errMsg,
            ok ? null : classifyTurnError(errMsg)
          );
        }
      };

      const onExit = ({ error }) => {
        if (turnState.settled) return;
        cleanup();
        const errMsg = error || `Antigravity (${targetModel}) worker exited unexpectedly`;
        this._finalizeTurn(turnState, 'failed', errMsg, classifyTurnError(errMsg));
      };

      const cleanup = () => {
        worker.off('event', onEvent);
        worker.off('exit', onExit);
      };
      turnState.cleanupListeners = cleanup;

      worker.on('event', onEvent);
      worker.on('exit', onExit);
      worker.sendPrompt(finalMessage);
      if (seenSeq != null) {
        this.store.setChannelModelSeenSeq(ch.id, threadStoreKey, seenSeq);
      }
    } catch (err) {
      turnState.cleanupListeners?.();
      const errMsg = `Antigravity (${targetModel}) 시작 실패: ${err.message}`;
      const errInfo = classifyTurnError(errMsg);
      this._finalizeTurn(turnState, 'failed', errMsg, errInfo);
      return {
        nodeId: execNodeId,
        model: targetModel,
        provider: 'antigravity',
        status: errInfo.category === 'policy_blocked' ? 'policy_blocked' : 'failed',
        timedOut: false,
        turnId: turnState.turnId,
        replyMessage: this.store.getMessage(agyMsg.id),
        content: this.store.getMessage(agyMsg.id)?.content || errMsg,
        summary: { commands: [], files: [] },
        durationMs: Date.now() - turnState.startedAt,
        tokenUsage: null,
        errorInfo: errInfo,
      };
    }

    return this._awaitTurnOutcome(turnState, agyMsg.id, wait, timeoutMs);
  }

  async _awaitTurnOutcome(turnState, messageId, wait, timeoutMs) {
    if (!wait) {
      return {
        nodeId: turnState.nodeId,
        model: turnState.model,
        provider: turnState.provider,
        status: 'running',
        timedOut: false,
        turnId: turnState.turnId,
        replyMessage: this.store.getMessage(messageId),
        content: '',
        summary: { commands: [], files: [] },
        durationMs: 0,
        tokenUsage: null,
      };
    }

    let waitTimer;
    const outcome = await Promise.race([
      turnState.donePromise,
      new Promise((resolve) => {
        waitTimer = setTimeout(
          () =>
            resolve({
              timedOut: true,
              status: 'running',
              content: turnState.content,
              activities: this._snapshotActivities(turnState),
              durationMs: Date.now() - turnState.startedAt,
            }),
          timeoutMs
        );
        waitTimer.unref?.();
      }),
    ]);
    clearTimeout(waitTimer);

    return {
      nodeId: turnState.nodeId,
      model: turnState.model,
      provider: turnState.provider,
      status: outcome.timedOut ? 'running_timeout' : outcome.status,
      timedOut: Boolean(outcome.timedOut),
      turnId: turnState.turnId,
      replyMessage: this.store.getMessage(turnState.messageId),
      content: outcome.content,
      summary: summarizeActivity(outcome.activities),
      durationMs: outcome.durationMs,
      tokenUsage: outcome.tokenUsage || null,
      errorInfo: outcome.errorInfo || null,
    };
  }

  async sendToCodex({
    channel,
    node,
    cwd,
    model,
    models,
    ephemeralModels = false,
    replyToId = null,
    effort,
    serviceTier,
    fast,
    sandbox,
    approvalPolicy,
    authorKind = 'owner',
    authorName,
    authorId = null,
    workerNode = null,
    message,
    mode = null,
    maxRounds = null,
    verifyCmd = null,
    criticModel = null,
    criticEnabled = undefined,
    skill = null,
    wait = true,
    timeoutSec = 600,
    steerIfBusy = false,
    queueIfBusy = false,
    noteOnly = false,
    forceTrigger = false,
    targetRole = null,
  }) {
    if (!noteOnly) {
      this._assertWorkerTargetAllowed({ workerNode, channel, node, action: 'send' });
    }
    const ch = this.resolveOrCreateChannel({
      channel,
      node,
      cwd,
      model: ephemeralModels ? undefined : model,
      models: ephemeralModels ? undefined : models,
      effort,
      serviceTier,
      fast,
      sandbox,
      approvalPolicy,
    });

    if (noteOnly) {
      return this.postNote({ channelId: ch.id, authorKind, authorName, authorId, message, replyToId });
    }

    // Parse leading slash/skill invocation (/plan, /goal, /boost, /review, /grill-me, /debug, /teamwork, /tldr, /relay, /skill, $skill)
    let activeMode = normalizeMode(mode);
    let activeSkillName = skill ? String(skill).trim() : null;
    let promptBody = String(message || '').trim();
    const mentions = this._parseMessageMentions(promptBody, ch);
    if (!activeMode && !activeSkillName) {
      const handoffSlash = /^\/handoff(?:\s+([\s\S]*))?$/i.exec(promptBody);
      if (handoffSlash) {
        const parsedH = parseHandoffArgs(handoffSlash[1] || '');
        return this.handoffChannelContext(ch.id, {
          targetChannel: parsedH.targetChannel,
          createNew: parsedH.createNew || !parsedH.targetChannel,
          newName: parsedH.newName,
          nodeId: parsedH.nodeId,
          cwd: parsedH.cwd,
          models: parsedH.models,
          effort: parsedH.effort,
          autoGoal: parsedH.autoGoal,
          mode: parsedH.mode,
          compressorModel: parsedH.compressorModel,
          instructions: parsedH.instructions,
          autoStart: parsedH.autoStart,
          wait: Boolean(wait && parsedH.autoStart),
          timeoutSec,
          authorKind,
          authorName,
          workerNode,
        });
      }
      const inv = parseLeadingInvocation(promptBody);
      if (inv?.kind === 'mode') {
        activeMode = inv.mode;
        promptBody = inv.rest;
      } else if (inv?.kind === 'skill') {
        activeSkillName = inv.skill;
        promptBody = inv.rest;
      } else if (ch.autoGoal && promptBody && ch.triggerMode !== 'mention') {
        activeMode = 'goal';
      }
    }

    // Group-chat mention-only mode: plain human message without @mention or slash command saves to DB without triggering AI
    const isSlashInvocation = Boolean(activeMode || activeSkillName);
    if (
      ch.triggerMode === 'mention' &&
      !isSlashInvocation &&
      !forceTrigger &&
      !targetRole &&
      !mentions.hasAnyMention
    ) {
      const auth = normalizeAuthor(authorKind, authorName, authorId);
      const chatMsg = this.store.appendMessage({
        channelId: ch.id,
        ...auth,
        replyToId,
        content: String(message || ''),
        status: 'completed',
      });
      const updatedChannel = this._enrichChannel(this.store.getChannel(ch.id));
      this._broadcast('message:new', chatMsg);
      this._broadcast('channel:upsert', updatedChannel);
      return {
        status: 'chat',
        channel: updatedChannel,
        promptMessage: chatMsg,
        message: chatMsg,
        content: '',
      };
    }

    // Control subcommands for /goal stop | status and /relay stop
    if (activeMode === 'goal' && /^stop$/i.test(promptBody)) {
      const stopped = this.stopGoal(ch.id);
      if (this._getChannelActiveTurns(ch.id).length > 0) {
        await this.interruptTurn({ channelId: ch.id, authorKind, authorName, authorId }).catch(() => {});
      }
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id)),
        status: stopped ? 'stopped' : 'idle',
        content: stopped ? '진행 중이던 GOAL 루프를 중단했습니다.' : '현재 실행 중인 GOAL 루프가 없습니다.',
      };
    }
    if (activeMode === 'goal' && /^status$/i.test(promptBody)) {
      const g = this.activeGoals.get(ch.id);
      const phaseLabel =
        g?.phase === 'verifying'
          ? '독립 검증 중'
          : g?.phase === 'verifying_cmd'
            ? '검증 명령 실행 중'
            : g?.phase === 'fixing'
              ? '자동 보완 중'
              : '실행 중';
      const extras = g
        ? [
            g.rejections > 0 ? `보완 ${g.rejections}회` : null,
            g.verifyCmd ? `verify: \`${g.verifyCmd}\`` : null,
            g.criticModel ? `critic: \`${g.criticModel}\`` : 'critic: off',
          ]
            .filter(Boolean)
            .join(' · ')
        : '';
      const summary = g
        ? `🎯 GOAL ${phaseLabel} (${g.round}/${g.maxRounds}라운드 · \`${g.model}\`${extras ? ` · ${extras}` : ''}): ${g.objective.slice(0, 200)}`
        : '현재 실행 중인 GOAL 루프가 없습니다.';
      const note = this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: summary });
      return { ...note, status: g ? 'running' : 'idle', content: summary };
    }
    if (activeMode === 'relay' && /^stop$/i.test(promptBody)) {
      const stopped = this.stopRelay(ch.id);
      if (this._getChannelActiveTurns(ch.id).length > 0) {
        await this.interruptTurn({ channelId: ch.id, authorKind, authorName, authorId }).catch(() => {});
      }
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id)),
        status: stopped ? 'stopped' : 'idle',
        content: stopped ? '진행 중이던 RELAY 핑퐁 대화를 중단했습니다.' : '현재 실행 중인 RELAY 대화가 없습니다.',
      };
    }

    const explicitModels = Array.isArray(models) && models.length > 0 ? models : model ? [model] : null;
    let targetModels = normalizeTargetModels(explicitModels || ch.models, ch.model);

    if (activeMode === 'relay' && targetModels.length < 2) {
      const relayCandidates = [...targetModels];
      const addModel = (m) => {
        if (!m) return;
        const norm = normalizeModelId(m);
        if (norm && !relayCandidates.includes(norm)) relayCandidates.push(norm);
      };
      for (const m of mentions.mentionedModels || []) addModel(m);
      if (relayCandidates.length < 2) {
        const pMap = new Map((ch.participants || []).map((p) => [p.nodeId, p]));
        for (const nId of mentions.mentionedNodeIds || []) {
          const p = pMap.get(nId);
          addModel(p?.model || (nId === ch.nodeId ? ch.model : null));
        }
      }
      if (relayCandidates.length < 2 && (ch.participants || []).length > 0) {
        for (const p of ch.participants) {
          if (this.config.nodes?.[p.nodeId]?.enabled) addModel(p.model);
        }
      }
      if (relayCandidates.length >= 2) {
        targetModels = relayCandidates;
      }
    }

    if (activeMode === 'goal' && !promptBody) {
      throw new Error('목표를 입력해 주세요. 예: /goal 모든 테스트 통과 및 문서 갱신');
    }
    if (activeMode === 'relay' && targetModels.length < 2) {
      throw new Error('/relay 핑퐁 대화는 채널에 2개 이상의 모델이 선택되어 있어야 합니다.');
    }
    let relayParsed = null;
    if (activeMode === 'relay') {
      relayParsed = parseRelayArgs(promptBody, maxRounds || 4);
      if (!relayParsed.topic) {
        throw new Error('토론/협업 주제를 입력해 주세요. 예: /relay 4 인증 아키텍처 검토');
      }
    }
    if (activeMode && !['review', 'tldr', 'relay', 'goal'].includes(activeMode) && !promptBody) {
      throw new Error(`/${activeMode === 'grill' ? 'grill-me' : activeMode} 뒤에 요청 내용을 입력해 주세요.`);
    }

    let resolvedSkill = null;
    if (activeSkillName !== null) {
      if (!activeSkillName) throw new Error('스킬 이름을 입력해 주세요. 예: /skill reverse-engineer-anything 요청');
      const allSkills = await this.listSkills(ch.nodeId, ch.cwd);
      resolvedSkill = allSkills.find((s) => s.name.toLowerCase() === activeSkillName.toLowerCase());
      if (!resolvedSkill) {
        throw new Error(`설치된 스킬 "${activeSkillName}"을 찾을 수 없습니다. (사용 가능: ${allSkills.slice(0, 8).map((s) => s.name).join(', ') || '없음'})`);
      }
    }

    if ((activeMode === 'goal' || activeMode === 'relay') && (this.activeGoals.has(ch.id) || this.activeRelays.has(ch.id))) {
      throw new Error(`#${ch.slug} 채널에서 이미 GOAL 또는 RELAY 루프가 실행 중입니다. 먼저 /stop 으로 중단하세요.`);
    }

    const effectiveTargets = activeMode === 'goal' ? [targetModels[0]] : targetModels;

    // Build concrete execution plan: array of { nodeId, model, orchestratorRole, cwd, effort }
    const executionPlan = [];
    const seenPlanKeys = new Set();
    const participantMap = new Map((ch.participants || []).map((p) => [p.nodeId, p]));
    const pushTarget = (
      tNodeId,
      tModel,
      orchestratorRole = null,
      tCwd = null,
      tEffort = null,
      { allowProviderFallback = false } = {}
    ) => {
      const cleanModel = normalizeModelId(tModel);
      let finalNodeId = tNodeId;
      let finalCwd = tCwd || null;
      let finalEffort = tEffort || null;
      if (allowProviderFallback && isAgyModelId(cleanModel)) {
        const resolved = this._resolveAgyTarget(tNodeId, cleanModel, ch);
        if (resolved.nodeId !== tNodeId) {
          finalNodeId = resolved.nodeId;
          finalCwd = finalCwd || resolved.cwd;
          finalEffort = finalEffort || resolved.effort;
        }
      }
      const k = `${finalNodeId}::${cleanModel}`;
      if (seenPlanKeys.has(k)) return;
      seenPlanKeys.add(k);
      executionPlan.push({
        nodeId: finalNodeId,
        model: cleanModel,
        orchestratorRole,
        cwd: finalCwd,
        effort: finalEffort,
      });
    };

    const isOrchestratorRequested = targetRole === 'orchestrator' || mentions.hasOrchestrator;
    if (activeMode === 'goal' || activeMode === 'relay') {
      for (const m of effectiveTargets) pushTarget(ch.nodeId, m, null, null, null, { allowProviderFallback: true });
    } else if (isOrchestratorRequested || mentions.hasAll || mentions.mentionedNodeIds.length > 0) {
      if (isOrchestratorRequested) {
        if (!ch.orchestrator) {
          throw new Error(`Channel "#${ch.slug}" has no orchestrator configured`);
        }
        const orchParticipant = participantMap.get(ch.orchestrator.nodeId);
        pushTarget(
          ch.orchestrator.nodeId,
          ch.orchestrator.model,
          ch.orchestrator,
          orchParticipant?.cwd || null,
          ch.orchestrator.effort || orchParticipant?.effort || null
        );
      }
      if (mentions.hasAll) {
        const invitedEnabled = (ch.participants || []).filter((p) => this.config.nodes?.[p.nodeId]?.enabled);
        if (invitedEnabled.length > 0) {
          for (const p of invitedEnabled) {
            const m = explicitModels ? targetModels[0] : p.model || ch.model || this.config.defaults.model;
            pushTarget(p.nodeId, m, null, p.cwd || null, p.effort || null);
          }
        } else {
          const enabledIds = Object.values(this.config.nodes || {})
            .filter((n) => n.enabled)
            .map((n) => n.id);
          for (const nId of enabledIds) {
            const m = explicitModels ? targetModels[0] : ch.model || this.config.defaults.model;
            pushTarget(nId, m, null);
          }
        }
      } else if (mentions.mentionedNodeIds.length > 0) {
        for (const nId of mentions.mentionedNodeIds) {
          const p = participantMap.get(nId);
          const isOrchNode =
            Boolean(ch.orchestrator && ch.orchestrator.nodeId === nId) &&
            (!explicitModels || normalizeModelId(targetModels[0]) === normalizeModelId(ch.orchestrator.model));
          const m = explicitModels
            ? targetModels[0]
            : isOrchNode
              ? ch.orchestrator.model
              : p?.model || ch.model || this.config.defaults.model;
          const eff = isOrchNode ? ch.orchestrator.effort || p?.effort || null : p?.effort || null;
          pushTarget(nId, m, isOrchNode ? ch.orchestrator : null, p?.cwd || null, eff);
        }
      }
    } else if (mentions.mentionedModels.length > 0 && ch.triggerMode === 'mention') {
      for (const m of mentions.mentionedModels) pushTarget(ch.nodeId, m, null, null, null, { allowProviderFallback: true });
    } else if (
      ch.orchestrator &&
      ch.orchestrator.autoRoute !== false &&
      !explicitModels &&
      !isSlashInvocation
    ) {
      const orchParticipant = participantMap.get(ch.orchestrator.nodeId);
      pushTarget(
        ch.orchestrator.nodeId,
        ch.orchestrator.model,
        ch.orchestrator,
        orchParticipant?.cwd || null,
        ch.orchestrator.effort || orchParticipant?.effort || null
      );
    } else {
      for (const m of effectiveTargets) pushTarget(ch.nodeId, m, null, null, null, { allowProviderFallback: true });
    }

    const busyTargets = executionPlan.filter((t) => this.activeTurns.has(this._turnKey(ch.id, t.model, t.nodeId)));
    const loopRunning = this.activeGoals.has(ch.id) || this.activeRelays.has(ch.id);
    if (busyTargets.length > 0 || loopRunning) {
      if (queueIfBusy) {
        return this.enqueueMessage({
          channel: ch.id,
          authorKind,
          authorName,
          authorId,
          message,
          replyToId,
          models: ephemeralModels ? targetModels : undefined,
          ephemeralModels,
          mode,
          maxRounds,
          skill,
        });
      }
      if (steerIfBusy && busyTargets.length > 0) {
        return this.steerTurn({
          channelId: ch.id,
          model: busyTargets.length === 1 ? busyTargets[0].model : null,
          authorKind,
          authorName,
          authorId,
          message,
        });
      }
      if (loopRunning) {
        throw new Error(`#${ch.slug} 채널에서 이미 GOAL 또는 RELAY 루프가 실행 중입니다. 대기열에 추가하거나 먼저 /stop 으로 중단하세요.`);
      }
      throw new Error(
        `Channel "#${ch.slug}" already has running turn(s) for: ${busyTargets.map((t) => `${t.nodeId}:${t.model}`).join(', ')}. Use cord_steer, queue_if_busy=true, or pick another model/channel.`
      );
    }

    // Ensure every target node's required provider client is ready (in parallel)
    const readinessChecks = new Map();
    for (const t of executionPlan) {
      if (isAgyModelId(t.model)) {
        const agyClient = this.agyNodes.get(t.nodeId);
        if (!agyClient) throw new Error(`Unknown node "${t.nodeId}"`);
        readinessChecks.set(`agy:${t.nodeId}`, () => agyClient.ensureReady());
      } else {
        const codexClient = this.nodes.get(t.nodeId);
        if (!codexClient) throw new Error(`Unknown node "${t.nodeId}"`);
        readinessChecks.set(`codex:${t.nodeId}`, () => codexClient.ensureReady());
      }
    }
    await Promise.all([...readinessChecks.values()].map((fn) => fn()));

    const primaryCodexClient = this.nodes.get(ch.nodeId);
    const localAgyClient = this.agyNodes.get(ch.nodeId);
    const fallbackAgyId = localAgyClient?.status === 'online' ? null : this._findFallbackAgyNodeId(ch);
    const primaryAgyClient =
      localAgyClient?.status === 'online'
        ? localAgyClient
        : (fallbackAgyId ? this.agyNodes.get(fallbackAgyId) : localAgyClient);

    // Snapshot prior channel messages BEFORE appending promptMsg so any model starting a
    // brand-new thread (e.g. model switch mid-channel) inherits channel continuity!
    const priorMessages = this.store.listMessages(ch.id, { limit: 40 });
    const historyCarryover =
      ch.groupSync === false
        ? ''
        : buildHistoryCarryover(priorMessages, {
            channelSlug: ch.slug,
            afterSeq: this.carryoverAfterSeq.get(ch.id) || 0,
          });

    let displayContent = String(message || '');
    if (resolvedSkill) {
      displayContent = `[$${resolvedSkill.name}] ${promptBody}`.trim();
    } else if (activeMode) {
      const badge = MODE_BADGES[activeMode] || activeMode.toUpperCase();
      displayContent = activeMode === 'relay'
        ? `[${badge} ${relayParsed.maxRounds}T] ${relayParsed.topic}`
        : `[${badge}] ${promptBody}`.trim();
    }

    // Append caller prompt ONCE (keeping display clean while enriching AI prompt)
    const auth = normalizeAuthor(authorKind, authorName, authorId);
    const promptMsg = this.store.appendMessage({
      channelId: ch.id,
      ...auth,
      replyToId,
      content: displayContent,
      status: 'completed',
    });
    this._broadcast('message:new', promptMsg);

    let replyPrefix = '';
    if (replyToId) {
      const refMsg = this.store.getMessage(replyToId);
      if (refMsg) {
        const who = refMsg.model ? `${refMsg.authorName} (${refMsg.model})` : refMsg.authorName;
        const excerpt = String(refMsg.content || '').slice(0, 1200);
        replyPrefix = `[Replying to ${who}:\n"""\n${excerpt}\n"""]\n\n`;
      }
    }

    const timeoutMs = Math.min(Math.max(Number(timeoutSec) || 600, 5), 1800) * 1000;

    if (activeMode === 'goal') {
      const parsedGoal = parseGoalArgs(promptBody, {
        defaultRounds: DEFAULT_GOAL_MAX_ROUNDS,
        maxRoundsOverride: maxRounds != null ? Number(maxRounds) : null,
      });
      const finalObjective = parsedGoal.objective || promptBody;
      const finalVerifyCmd = (typeof verifyCmd === 'string' && verifyCmd.trim()) || parsedGoal.verifyCmd || null;
      const finalCriticModel = (typeof criticModel === 'string' && criticModel.trim()) || parsedGoal.criticModel || null;
      const finalCriticEnabled = criticEnabled !== undefined ? Boolean(criticEnabled) : parsedGoal.criticEnabled;

      if (targetModels.length > 1) {
        this.postNote({
          channelId: ch.id,
          authorKind: 'system',
          authorName: 'System',
          message: `🎯 GOAL 모드는 파일 충돌·토큰 폭주 방지를 위해 단일 모델(\`${effectiveTargets[0]}\`)로 실행합니다.`,
        });
      }
      return this._runGoalLoop({
        ch,
        codexClient: primaryCodexClient,
        agyClient: primaryAgyClient,
        targetModel: effectiveTargets[0],
        objective: finalObjective,
        replyPrefix,
        historyCarryover,
        priorMessages,
        promptMsg,
        maxRounds: Math.min(Math.max(parsedGoal.maxRounds || DEFAULT_GOAL_MAX_ROUNDS, 1), MAX_GOAL_ROUNDS),
        verifyCmd: finalVerifyCmd,
        criticModel: finalCriticModel,
        criticEnabled: finalCriticEnabled,
        wait,
        timeoutMs,
      });
    }

    if (activeMode === 'relay') {
      return this._runRelayLoop({
        ch,
        codexClient: primaryCodexClient,
        agyClient: primaryAgyClient,
        targetModels: effectiveTargets,
        topic: relayParsed.topic,
        replyPrefix,
        historyCarryover,
        priorMessages,
        promptMsg,
        maxRounds: relayParsed.maxRounds,
        wait,
        timeoutMs,
      });
    }

    const reviewTarget = activeMode === 'review' ? parseReviewTarget(promptBody) : null;
    const gitDiff = activeMode === 'review' && ch.nodeId === this._localNodeId() ? captureGitDiffSnippet(ch.cwd) : '';
    const tldrDigest =
      activeMode === 'tldr'
        ? buildHistoryCarryover(priorMessages, { channelSlug: ch.slug, afterSeq: 0, maxMessages: 30, maxChars: 16_000 })
        : '';
    const sandboxOverride = activeMode === 'plan' || activeMode === 'review' || activeMode === 'grill' ? 'read-only' : null;
    const executionMode = activeMode === 'plan' || activeMode === 'review' ? 'plan' : null;
    const batchId = executionPlan.length > 1 ? randomUUID() : null;
    const activeTargetLabels = executionPlan.map((t) => (t.nodeId !== ch.nodeId ? `${t.nodeId}:${t.model}` : t.model));

    // Fan out across Codex & Antigravity models AND across nodes in true parallel!
    const replies = await Promise.all(
      executionPlan.map((planTarget, idx) => {
        const freshCh = this.store.getChannel(ch.id);
        const { nodeId: targetNodeId, model: targetModel, orchestratorRole, cwd: targetCwd, effort: targetEffort } = planTarget;
        const catalog = this.getModelCatalog(targetNodeId);
        let modelPrompt = promptBody;
        if (resolvedSkill) {
          modelPrompt = buildSkillPrompt(resolvedSkill, promptBody);
        } else if (activeMode) {
          modelPrompt = buildModePrompt({
            mode: activeMode,
            userPrompt: promptBody,
            channel: freshCh,
            roleIndex: idx,
            roleTotal: executionPlan.length,
            reviewTarget,
            gitDiff,
            historyDigest: tldrDigest,
          });
        }
        const effectivePrompt = `${replyPrefix}${modelPrompt}`;
        const effortOverride = activeMode === 'boost' ? maxEffortForModel(catalog, targetModel) : targetEffort || null;
        const carryover = activeMode === 'tldr' ? '' : historyCarryover;
        const groupDelta =
          activeMode === 'tldr'
            ? ''
            : this._computeGroupContextDelta(
                freshCh,
                priorMessages,
                targetModel,
                promptMsg.seq,
                activeTargetLabels,
                targetNodeId
              );

        if (isAgyModelId(targetModel)) {
          return this._runSingleAgyTurn({
            ch: freshCh,
            agyClient: this.agyNodes.get(targetNodeId),
            targetNodeId,
            targetModel,
            orchestratorRole,
            cwdOverride: targetCwd || null,
            message: effectivePrompt,
            batchId,
            wait,
            timeoutMs,
            sandboxOverride,
            effortOverride,
            executionMode,
            historyCarryover: carryover,
            groupDelta,
            seenSeq: promptMsg.seq,
          });
        }
        return this._runSingleCodexTurn({
          ch: freshCh,
          nodeClient: this.nodes.get(targetNodeId),
          targetNodeId,
          targetModel,
          orchestratorRole,
          cwdOverride: targetCwd || null,
          message: effectivePrompt,
          batchId,
          wait,
          timeoutMs,
          sandboxOverride,
          effortOverride,
          reviewTarget,
          historyCarryover: carryover,
          groupDelta,
          seenSeq: promptMsg.seq,
        });
      })
    );

    const updatedChannel = this._enrichChannel(this.store.getChannel(ch.id));
    if (replies.length === 1) {
      const r = replies[0];
      return {
        channel: updatedChannel,
        promptMessage: promptMsg,
        replyMessage: r.replyMessage,
        replies,
        status: r.status,
        timedOut: r.timedOut,
        turnId: r.turnId,
        nodeId: r.nodeId,
        model: r.model,
        provider: r.provider,
        content: r.content,
        summary: r.summary,
        durationMs: r.durationMs,
        tokenUsage: r.tokenUsage,
        errorInfo: r.errorInfo || null,
      };
    }

    const allCompleted = replies.every((r) => r.status === 'completed');
    const anyTimeout = replies.some((r) => r.timedOut);
    const anyBlocked = replies.some((r) => r.status === 'policy_blocked');
    const combinedStatus = !wait
      ? 'running'
      : anyTimeout
        ? 'running_timeout'
        : allCompleted
          ? 'completed'
          : replies.some((r) => r.status === 'completed')
            ? 'partial'
            : anyBlocked
              ? 'policy_blocked'
              : 'failed';

    const combinedContent = replies
      .map(
        (r) =>
          `### [${r.nodeId ? `${r.nodeId}:` : ''}${r.model}] (${r.status}${r.durationMs ? ` · ${(r.durationMs / 1000).toFixed(1)}s` : ''})\n${r.content || '(응답 없음)'}`
      )
      .join('\n\n---\n\n');

    return {
      channel: updatedChannel,
      promptMessage: promptMsg,
      replyMessage: replies[0]?.replyMessage || null,
      replies,
      batchId,
      status: combinedStatus,
      timedOut: anyTimeout,
      turnId: replies[0]?.turnId || null,
      models: executionPlan.map((t) => t.model),
      nodes: [...new Set(executionPlan.map((t) => t.nodeId))],
      content: combinedContent,
      summary: {
        commands: replies.flatMap((r) => r.summary?.commands || []),
        files: [...new Set(replies.flatMap((r) => r.summary?.files || []))],
      },
      durationMs: Math.max(...replies.map((r) => r.durationMs || 0), 0),
    };
  }

  sendToModels(args) {
    return this.sendToCodex(args);
  }

  _runShellVerifyCommand(cwd, command, timeoutMs = 60_000) {
    return new Promise((resolve) => {
      const shellBin = process.platform === 'win32' ? 'cmd.exe' : process.env.SHELL || '/bin/sh';
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
      let out = '';
      let done = false;
      const finish = (exitCode, output) => {
        if (done) return;
        done = true;
        resolve({ command, exitCode, output: String(output || '').slice(-8000), executedBy: 'hub' });
      };
      const proc = spawn(shellBin, shellArgs, {
        cwd: cwd || process.cwd(),
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish(124, `${out}\n[verify timed out after ${Math.round(timeoutMs / 1000)}s]`);
      }, timeoutMs);
      timer.unref?.();
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (c) => {
        out = (out + c).slice(-12_000);
      });
      proc.stderr.on('data', (c) => {
        out = (out + c).slice(-12_000);
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        finish(127, err.message);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        finish(code ?? 1, out);
      });
    });
  }

  async _runGoalCriticTurn({
    ch,
    codexClient,
    agyClient,
    criticModel,
    prompt,
    timeoutMs,
    goal = null,
    developerInstructions = null,
  }) {
    const reviewTimeout = Math.min(timeoutMs || 120_000, 120_000);
    if (isAgyModelId(criticModel)) {
      if (!agyClient) {
        throw new Error(`Critic model ${criticModel} unavailable on node ${ch.nodeId}`);
      }
      await agyClient.ensureReady();
      const { slug } = resolveAgyModelSlug(criticModel, 'medium', agyClient.models);
      const key = `critic:${ch.id}:${randomUUID()}`;
      const worker = await agyClient.acquireWorker(key, {
        cwd: ch.cwd,
        modelSlug: slug,
        conversationId: null,
        sandbox: true,
        autoApprove: true,
        executionMode: 'plan',
      });
      return new Promise((resolve, reject) => {
        let content = '';
        let settled = false;
        const finish = (err, text) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (goal?.cancelCritic === cancel) goal.cancelCritic = null;
          worker.off('event', onEvent);
          worker.off('exit', onExit);
          agyClient.killWorker(key);
          if (err) reject(err);
          else resolve({ content: text || content, model: criticModel });
        };
        const cancel = () => finish(null, content);
        if (goal) goal.cancelCritic = cancel;
        const timer = setTimeout(() => finish(new Error('Critic review timed out')), reviewTimeout);
        timer.unref?.();
        const onEvent = (ev) => {
          if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response') {
            if (typeof ev.step_update.text_delta === 'string' && ev.step_update.text_delta) {
              content += ev.step_update.text_delta;
            }
          } else if (ev.event === 'result' && ev.result) {
            const finalText = typeof ev.result.response === 'string' && ev.result.response.trim() ? ev.result.response : content;
            finish(null, finalText);
          }
        };
        const onExit = () => finish(null, content);
        worker.on('event', onEvent);
        worker.on('exit', onExit);
        worker.sendPrompt(prompt);
      });
    }

    await codexClient.ensureReady();
    const started = await codexClient.request('thread/start', {
      cwd: ch.cwd,
      model: criticModel,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions:
        developerInstructions ||
        'You are a strict read-only adversarial verification gate in AgentCord. Never edit files. Verify whether the worker truly completed and verified every requirement. Start your first line with exactly VERDICT: PASS, VERDICT: RETRY, or VERDICT: BLOCKED.',
    });
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error('Critic thread/start returned no threadId');

    const turnKey = `critic:${ch.id}:${randomUUID()}`;
    const nThreadKey = `${ch.nodeId}:${threadId}`;
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });
    const turnState = {
      ephemeral: true,
      provider: 'codex',
      turnKey,
      channelId: ch.id,
      nodeId: ch.nodeId,
      model: criticModel,
      threadId,
      turnId: null,
      messageId: null,
      startedAt: Date.now(),
      phase: '독립 검증 중...',
      content: '',
      agentItemTexts: new Map(),
      agentItemOrder: [],
      items: new Map(),
      itemOrder: [],
      tokenUsage: null,
      lastPersistAt: 0,
      persistTimer: null,
      resolveDone,
      donePromise,
      settled: false,
    };
    this.activeTurns.set(turnKey, turnState);
    this.threadToTurnKey.set(nThreadKey, turnKey);
    this.threadToMeta.set(nThreadKey, { channelId: ch.id, model: criticModel, ephemeral: true });

    const cancel = () => {
      if (turnState.turnId) {
        codexClient.request('turn/interrupt', { threadId, turnId: turnState.turnId }, 2000).catch(() => {});
      }
      this._finalizeTurn(turnState, 'interrupted', 'Goal stopped');
    };
    if (goal) goal.cancelCritic = cancel;

    try {
      const effectiveEffort = clampEffortForModel('medium', codexClient.models, criticModel);
      const turnRes = await codexClient.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        model: criticModel,
        effort: effectiveEffort,
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly' },
      });
      turnState.turnId = turnRes?.turn?.id || null;
      if (goal?.stopped) cancel();
      let timer;
      const settled = await Promise.race([
        donePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            this._finalizeTurn(turnState, 'interrupted', 'Critic timed out');
            resolve({ status: 'interrupted', content: turnState.content });
          }, reviewTimeout);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      return { content: settled.content || turnState.content || '', model: criticModel, status: settled.status };
    } finally {
      if (goal?.cancelCritic === cancel) goal.cancelCritic = null;
      this.activeTurns.delete(turnKey);
      this.threadToTurnKey.delete(nThreadKey);
      this.threadToMeta.delete(nThreadKey);
    }
  }

  async _runGoalLoop({
    ch,
    codexClient,
    agyClient,
    targetModel,
    objective,
    replyPrefix,
    historyCarryover,
    priorMessages = [],
    promptMsg,
    maxRounds,
    verifyCmd = null,
    criticModel = null,
    criticEnabled = true,
    wait,
    timeoutMs,
  }) {
    const resolvedCriticModel = criticEnabled ? criticModel || targetModel : null;
    const goal = {
      id: randomUUID(),
      objective,
      model: targetModel,
      criticModel: resolvedCriticModel,
      verifyCmd,
      criticEnabled,
      phase: 'working',
      rejections: 0,
      round: 0,
      maxRounds,
      stopped: false,
      startedAt: Date.now(),
    };
    this.activeGoals.set(ch.id, goal);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));

    const MAX_CRITIC_REJECTIONS = 3;

    const execute = async () => {
      const replies = [];
      let lastReply = null;
      let finishReason = 'max_rounds';
      const allCommands = [];
      const allFiles = new Set();
      let pendingFeedback = {
        remainingChecklist: [],
        criticFeedback: null,
        verifyFailure: null,
        earlyRejectReason: null,
        zeroActionOnPrev: false,
      };
      let criticRejectCount = 0;

      try {
        while (!goal.stopped && goal.round < goal.maxRounds) {
          goal.round += 1;
          goal.phase = pendingFeedback.criticFeedback || pendingFeedback.verifyFailure ? 'fixing' : 'working';
          const freshCh = this.store.getChannel(ch.id);
          if (!freshCh) {
            finishReason = 'deleted';
            break;
          }
          this._broadcast('channel:upsert', this._enrichChannel(freshCh));
          const roundPrompt =
            goal.round === 1
              ? `${replyPrefix}${buildModePrompt({
                  mode: 'goal',
                  userPrompt: objective,
                  channel: freshCh,
                  goalRound: 1,
                  goalMaxRounds: maxRounds,
                  goalVerifyCmd: verifyCmd,
                  goalCriticEnabled: criticEnabled,
                })}`
              : buildGoalContinuationPrompt({
                  objective,
                  round: goal.round,
                  maxRounds,
                  remainingChecklist: pendingFeedback.remainingChecklist,
                  criticFeedback: pendingFeedback.criticFeedback,
                  verifyFailure: pendingFeedback.verifyFailure,
                  earlyRejectReason: pendingFeedback.earlyRejectReason,
                  zeroActionOnPrev: pendingFeedback.zeroActionOnPrev,
                  verifyCmd,
                });

          // Clear one-shot rejection context once injected into this round
          pendingFeedback = {
            remainingChecklist: [],
            criticFeedback: null,
            verifyFailure: null,
            earlyRejectReason: null,
            zeroActionOnPrev: false,
          };

          if (goal.round > 1) {
            this.postNote({
              channelId: ch.id,
              authorKind: 'system',
              authorName: 'System',
              message: `🎯 GOAL 자동 이어가기 (${goal.round}/${maxRounds}라운드 · \`${targetModel}\`)`,
            });
          }

          const goalGroupDelta =
            goal.round === 1
              ? this._computeGroupContextDelta(freshCh, priorMessages, targetModel, promptMsg.seq, [targetModel])
              : '';
          lastReply = isAgyModelId(targetModel)
            ? await this._runSingleAgyTurn({
                ch: freshCh,
                agyClient,
                targetModel,
                message: roundPrompt,
                batchId: null,
                wait: true,
                timeoutMs,
                historyCarryover: goal.round === 1 ? historyCarryover : '',
                groupDelta: goalGroupDelta,
                seenSeq: goal.round === 1 ? promptMsg.seq : null,
              })
            : await this._runSingleCodexTurn({
                ch: freshCh,
                nodeClient: codexClient,
                targetModel,
                message: roundPrompt,
                batchId: null,
                wait: true,
                timeoutMs,
                historyCarryover: goal.round === 1 ? historyCarryover : '',
                groupDelta: goalGroupDelta,
                seenSeq: goal.round === 1 ? promptMsg.seq : null,
                goalObjective: goal.round === 1 ? objective : null,
              });
          replies.push(lastReply);

          const roundCmds = lastReply?.summary?.commands || [];
          const roundFiles = lastReply?.summary?.files || [];
          for (const c of roundCmds) allCommands.push(c);
          for (const f of roundFiles) allFiles.add(f);

          if (goal.stopped) {
            finishReason = 'stopped';
            break;
          }
          if (lastReply.status !== 'completed') {
            finishReason = lastReply.status || 'failed';
            break;
          }

          const replyText = String(lastReply.content || '');
          const checklist = extractChecklistStatus(replyText);

          // Explicit external blocker marker -> stop cleanly without endless looping
          if (hasStandaloneMarker(replyText, GOAL_BLOCKED_MARKER)) {
            finishReason = 'blocked';
            break;
          }

          const claimedComplete = hasStandaloneMarker(replyText, GOAL_COMPLETE_MARKER);
          if (!claimedComplete) {
            pendingFeedback.remainingChecklist = checklist.remaining;
            pendingFeedback.zeroActionOnPrev = roundCmds.length === 0 && roundFiles.length === 0;
            const deferral = detectEarlyDeferral(replyText);
            if (deferral) pendingFeedback.earlyRejectReason = deferral;
            continue;
          }

          // --- Completion Gates (when worker claims <!-- GOAL_COMPLETE -->) ---

          // Gate 1: Reject if worker's own checklist still has unchecked items
          if (checklist.remaining.length > 0) {
            if (goal.round >= goal.maxRounds) {
              finishReason = 'max_rounds';
              break;
            }
            goal.rejections += 1;
            pendingFeedback.remainingChecklist = checklist.remaining;
            pendingFeedback.earlyRejectReason = `완료 마커를 출력했지만 본인의 체크리스트에 미완료 항목 ${checklist.remaining.length}건이 남아 있습니다.`;
            this.postNote({
              channelId: ch.id,
              authorKind: 'system',
              authorName: 'System',
              message: `🔁 체크리스트 미완료 ${checklist.remaining.length}건 감지 — 조기 완료를 반려하고 이어서 실행합니다.`,
            });
            continue;
          }

          // Gate 2: Reject zero-action deferrals ("진행할까요?", "미검증으로 남습니다")
          const deferralReason = detectEarlyDeferral(replyText);
          if (deferralReason && roundCmds.length === 0 && roundFiles.length === 0 && goal.round < goal.maxRounds) {
            goal.rejections += 1;
            pendingFeedback.earlyRejectReason = deferralReason;
            this.postNote({
              channelId: ch.id,
              authorKind: 'system',
              authorName: 'System',
              message: `🔁 조기 완료 자동 반려: ${deferralReason}`,
            });
            continue;
          }

          // Gate 3: Real shell --verify gate (when specified)
          let verifyResult = null;
          if (verifyCmd) {
            const curCh = this.store.getChannel(ch.id) || freshCh;
            if (curCh.nodeId === this._localNodeId()) {
              goal.phase = 'verifying_cmd';
              this._broadcast('channel:upsert', this._enrichChannel(curCh));
              verifyResult = await this._runShellVerifyCommand(curCh.cwd, verifyCmd);
              if (goal.stopped) {
                finishReason = 'stopped';
                break;
              }
              if (verifyResult.exitCode !== 0) {
                goal.rejections += 1;
                if (goal.round >= goal.maxRounds) {
                  finishReason = 'verify_failed';
                  break;
                }
                pendingFeedback.verifyFailure = verifyResult;
                this.postNote({
                  channelId: ch.id,
                  authorKind: 'system',
                  authorName: 'System',
                  message: `❌ 검증 명령 실패 (\`${verifyCmd}\`, exit ${verifyResult.exitCode}) — 수정 후 재검증하도록 자동 반려합니다.`,
                });
                continue;
              }
            } else {
              // Remote node: require evidence that verifyCmd ran and exited 0 in this Goal run
              const normNeedle = verifyCmd.trim().toLowerCase();
              const matching = allCommands.filter((c) => String(c.command || '').toLowerCase().includes(normNeedle));
              const lastMatch = matching.at(-1);
              if (!lastMatch || lastMatch.exitCode !== 0) {
                goal.rejections += 1;
                if (goal.round >= goal.maxRounds) {
                  finishReason = 'verify_failed';
                  break;
                }
                pendingFeedback.verifyFailure = {
                  command: verifyCmd,
                  exitCode: lastMatch?.exitCode ?? -1,
                  output: lastMatch
                    ? `원격 노드에서 직전 실행된 검증 명령이 exit ${lastMatch.exitCode}로 실패했습니다.`
                    : `원격 노드에서 필수 검증 명령(\`${verifyCmd}\`)의 실행 기록이 확인되지 않았습니다.`,
                };
                this.postNote({
                  channelId: ch.id,
                  authorKind: 'system',
                  authorName: 'System',
                  message: `❌ 원격 검증 명령 미통과 (\`${verifyCmd}\`) — 실행·통과 근거를 남기도록 자동 반려합니다.`,
                });
                continue;
              } else {
                verifyResult = { command: verifyCmd, exitCode: 0, executedBy: 'remote-worker' };
              }
            }
          }

          // Gate 4: Independent Adversarial Critic Gate
          if (criticEnabled && resolvedCriticModel && criticRejectCount < MAX_CRITIC_REJECTIONS && goal.round < goal.maxRounds) {
            goal.phase = 'verifying';
            const curCh = this.store.getChannel(ch.id) || freshCh;
            this._broadcast('channel:upsert', this._enrichChannel(curCh));
            this.postNote({
              channelId: ch.id,
              authorKind: 'system',
              authorName: 'System',
              message: `🔍 독립 검증 게이트 심사 중... (${goal.round}/${maxRounds}라운드 · 심사 모델: \`${resolvedCriticModel}\`)`,
            });

            try {
              const criticPrompt = buildGoalCriticPrompt({
                objective,
                workerReply: replyText,
                round: goal.round,
                maxRounds,
                commandsRun: allCommands,
                filesChanged: [...allFiles],
                verifyCmd,
                verifyResult,
              });
              const criticRes = await this._runGoalCriticTurn({
                ch: curCh,
                codexClient,
                agyClient,
                criticModel: resolvedCriticModel,
                prompt: criticPrompt,
                timeoutMs,
                goal,
              });

              if (goal.stopped) {
                finishReason = 'stopped';
                break;
              }

              const parsed = parseGoalCriticVerdict(criticRes.content);
              if (parsed.verdict === 'RETRY') {
                criticRejectCount += 1;
                goal.rejections += 1;
                pendingFeedback.criticFeedback = parsed.feedback || '누락된 요구사항과 미검증 항목을 보완하세요.';
                const preview = pendingFeedback.criticFeedback.replace(/\s+/g, ' ').slice(0, 260);
                this.postNote({
                  channelId: ch.id,
                  authorKind: 'system',
                  authorName: 'System',
                  message: `🔁 독립 검증 반려 (${criticRejectCount}/${MAX_CRITIC_REJECTIONS}) — 자동 재지시:\n> ${preview}`,
                });
                continue;
              }
              if (parsed.verdict === 'BLOCKED') {
                finishReason = 'blocked';
                if (parsed.feedback) {
                  this.postNote({
                    channelId: ch.id,
                    authorKind: 'system',
                    authorName: 'System',
                    message: `⛔ 독립 검증 판정: 외부 차단(BLOCKED) — ${parsed.feedback.slice(0, 300)}`,
                  });
                }
                break;
              }
              // PASS -> exit goal loop cleanly!
            } catch (criticErr) {
              this.postNote({
                channelId: ch.id,
                authorKind: 'system',
                authorName: 'System',
                message: `⚠️ 독립 검증 게이트 호출 오류(${criticErr?.message || 'unknown'}) — 워커 완료 결과를 유지합니다.`,
              });
            }
          }

          finishReason = 'completed';
          break;
        }
      } finally {
        if (this.activeGoals.get(ch.id)?.id === goal.id) {
          this.activeGoals.delete(ch.id);
        }
        const latestCh = this.store.getChannel(ch.id);
        if (latestCh) {
          if (!isAgyModelId(targetModel)) {
            const tid = latestCh.modelThreads?.[targetModel];
            if (tid) codexClient.request('thread/goal/clear', { threadId: tid }, 2000).catch(() => {});
          }
          const rejectNote = goal.rejections > 0 ? ` · 자동 보완 ${goal.rejections}회` : '';
          const verifiedTag = criticEnabled && finishReason === 'completed' ? ' · ✅ 독립 검증 통과' : '';
          const summaryMsg =
            finishReason === 'completed'
              ? `🎯 GOAL 완료! (${goal.round}/${maxRounds}라운드 소요 · \`${targetModel}\`${verifiedTag}${rejectNote})`
              : finishReason === 'blocked'
                ? `⛔ GOAL 외부 사유로 중단(BLOCKED) (${goal.round}/${maxRounds}라운드 · 사용자 확인/권한 필요)`
                : finishReason === 'stopped'
                  ? `🎯 GOAL 중단됨 (${goal.round}/${maxRounds}라운드)`
                  : finishReason === 'verify_failed'
                    ? `❌ GOAL 검증 명령 미통과 (\`${verifyCmd}\`) — 최대 라운드(${maxRounds})에 도달해 종료했습니다.`
                    : finishReason === 'policy_blocked'
                      ? `🛡️ 정책 차단으로 GOAL 루프를 즉시 중단했습니다 (${goal.round}/${maxRounds}라운드 · 자동 우회 없음 · 체크포인트 보존됨)`
                      : finishReason === 'max_rounds'
                        ? `🎯 GOAL 최대 라운드(${maxRounds}) 도달 — 미완료 상태로 종료했습니다.`
                        : `🎯 GOAL 종료 (${finishReason}, ${goal.round}/${maxRounds}라운드)`;
          this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: summaryMsg });
          if (finishReason === 'completed') {
            this._scheduleQueueDrain(ch.id, 260);
          } else if (this.store.listQueue(ch.id).length > 0) {
            this._pauseQueueWithReason(ch.id, `GOAL 루프가 완료되지 않아(${finishReason})`);
          }
          this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
        }
      }
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id) || ch),
        promptMessage: promptMsg,
        replyMessage: lastReply?.replyMessage || null,
        replies,
        status:
          finishReason === 'completed'
            ? 'completed'
            : finishReason === 'stopped'
              ? 'interrupted'
              : finishReason,
        goalRounds: goal.round,
        goalMaxRounds: maxRounds,
        goalRejections: goal.rejections,
        model: targetModel,
        content: lastReply?.content || '',
        durationMs: Date.now() - goal.startedAt,
      };
    };

    if (!wait) {
      execute().catch(() => {});
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id)),
        promptMessage: promptMsg,
        status: 'running',
        model: targetModel,
        goalRounds: 1,
        goalMaxRounds: maxRounds,
        content: '',
      };
    }
    return execute();
  }

  async _runRelayLoop({
    ch,
    codexClient,
    agyClient,
    targetModels,
    topic,
    replyPrefix,
    historyCarryover,
    priorMessages = [],
    promptMsg,
    maxRounds,
    wait,
    timeoutMs,
  }) {
    const relay = {
      id: randomUUID(),
      topic,
      models: [...targetModels],
      round: 0,
      maxRounds,
      stopped: false,
      startedAt: Date.now(),
    };
    this.activeRelays.set(ch.id, relay);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));

    const execute = async () => {
      const replies = [];
      let prev = null;
      let finishReason = 'max_rounds';
      try {
        while (!relay.stopped && relay.round < relay.maxRounds) {
          relay.round += 1;
          const freshCh = this.store.getChannel(ch.id);
          if (!freshCh) {
            finishReason = 'deleted';
            break;
          }
          const currentModel = targetModels[(relay.round - 1) % targetModels.length];
          const nextModel = targetModels[relay.round % targetModels.length];
          this._broadcast('channel:upsert', this._enrichChannel(freshCh));

          const roundPrompt =
            relay.round === 1
              ? `${replyPrefix}[RELAY 핑퐁 대화 — Turn 1/${maxRounds}]\n` +
                `참여 모델: ${targetModels.join(' ↔ ')} (다음 차례: ${nextModel})\n` +
                `주제에 대한 첫 의견·분석을 제시하고, 다음 모델(${nextModel})이 검토하거나 이어받아야 할 핵심 포인트를 남기세요.\n\n주제:\n${topic}`
              : `[RELAY 핑퐁 대화 — Turn ${relay.round}/${maxRounds}]\n` +
                `원래 주제: ${topic}\n` +
                `직전 발언자(${prev.model})의 응답:\n"""\n${String(prev.content || '').slice(0, 6000)}\n"""\n\n` +
                `위 내용을 바탕으로 반론·보완·검증 또는 다음 작업을 이어서 답하세요.` +
                (relay.round < maxRounds
                  ? ` 다음 차례는 ${nextModel}입니다. 논의가 충분히 합의/완료되어 더 이상 왕복이 필요 없으면 마지막 줄에 \`${RELAY_DONE_MARKER}\` 를 출력하세요.`
                  : ' 마지막 턴입니다. 지금까지의 핑퐁 결과를 최종 합의안·결론으로 깔끔하게 정리하세요.');

          const relaySeenSeq = prev?.replyMessage?.seq || promptMsg.seq;
          const relayGroupDelta =
            relay.round === 1
              ? this._computeGroupContextDelta(freshCh, priorMessages, currentModel, promptMsg.seq, targetModels)
              : '';
          const agyResolved = isAgyModelId(currentModel)
            ? this._resolveAgyTarget(freshCh.nodeId, currentModel, freshCh)
            : null;
          const reply = isAgyModelId(currentModel)
            ? await this._runSingleAgyTurn({
                ch: freshCh,
                agyClient: this.agyNodes.get(agyResolved.nodeId) || agyClient,
                targetModel: currentModel,
                targetNodeId: agyResolved.nodeId,
                cwdOverride: agyResolved.cwd,
                effortOverride: agyResolved.effort,
                message: roundPrompt,
                batchId: null,
                wait: true,
                timeoutMs,
                historyCarryover: relay.round === 1 ? historyCarryover : '',
                groupDelta: relayGroupDelta,
                seenSeq: relaySeenSeq,
              })
            : await this._runSingleCodexTurn({
                ch: freshCh,
                nodeClient: codexClient,
                targetModel: currentModel,
                message: roundPrompt,
                batchId: null,
                wait: true,
                timeoutMs,
                historyCarryover: relay.round === 1 ? historyCarryover : '',
                groupDelta: relayGroupDelta,
                seenSeq: relaySeenSeq,
              });
          replies.push(reply);
          prev = reply;

          if (relay.stopped) {
            finishReason = 'stopped';
            break;
          }
          if (reply.status !== 'completed') {
            finishReason = reply.status || 'failed';
            break;
          }
          if (hasStandaloneMarker(reply.content, RELAY_DONE_MARKER)) {
            finishReason = 'completed';
            break;
          }
        }
      } finally {
        if (this.activeRelays.get(ch.id)?.id === relay.id) {
          this.activeRelays.delete(ch.id);
        }
        const latestCh = this.store.getChannel(ch.id);
        if (latestCh) {
          const msg =
            finishReason === 'completed'
              ? `🔁 RELAY 합의 완료 (${relay.round}/${maxRounds}턴)`
              : finishReason === 'stopped'
                ? `🔁 RELAY 중단됨 (${relay.round}/${maxRounds}턴)`
                : finishReason === 'policy_blocked'
                  ? `🛡️ 정책 차단으로 RELAY 루프를 즉시 중단했습니다 (${relay.round}/${maxRounds}턴 · 자동 우회 없음 · 체크포인트 보존됨)`
                  : finishReason === 'max_rounds'
                    ? `🔁 RELAY 완료 (${maxRounds}/${maxRounds}턴)`
                    : `🔁 RELAY 종료 (${finishReason}, ${relay.round}/${maxRounds}턴)`;
          this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: msg });
          if (finishReason === 'completed' || finishReason === 'max_rounds') {
            this._scheduleQueueDrain(ch.id, 260);
          } else if (this.store.listQueue(ch.id).length > 0) {
            this._pauseQueueWithReason(ch.id, `RELAY 루프가 중단/실패되어(${finishReason})`);
          }
          this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
        }
      }
      const combined = replies.map((r, i) => `### Turn ${i + 1} · ${r.model}\n${r.content || '(응답 없음)'}`).join('\n\n---\n\n');
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id) || ch),
        promptMessage: promptMsg,
        replyMessage: prev?.replyMessage || null,
        replies,
        status: finishReason === 'stopped' ? 'interrupted' : finishReason === 'completed' || finishReason === 'max_rounds' ? 'completed' : finishReason,
        content: combined,
        durationMs: Date.now() - relay.startedAt,
      };
    };

    if (!wait) {
      execute().catch(() => {});
      return {
        channel: this._enrichChannel(this.store.getChannel(ch.id)),
        promptMessage: promptMsg,
        status: 'running',
        content: '',
      };
    }
    return execute();
  }

  stopGoal(idOrSlug, { silent = false } = {}) {
    const ch = this.store.getChannel(idOrSlug);
    const id = ch?.id || idOrSlug;
    const goal = this.activeGoals.get(id);
    if (!goal) return false;
    goal.stopped = true;
    try {
      goal.cancelCritic?.();
    } catch {
      // ignore
    }
    this.activeGoals.delete(id);
    if (ch) {
      this._broadcast('channel:upsert', this._enrichChannel(ch));
      if (!silent) {
        this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: '🎯 GOAL 루프 중단을 요청했습니다.' });
      }
    }
    return true;
  }

  stopRelay(idOrSlug, { silent = false } = {}) {
    const ch = this.store.getChannel(idOrSlug);
    const id = ch?.id || idOrSlug;
    const relay = this.activeRelays.get(id);
    if (!relay) return false;
    relay.stopped = true;
    this.activeRelays.delete(id);
    if (ch) {
      this._broadcast('channel:upsert', this._enrichChannel(ch));
      if (!silent) {
        this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: '🔁 RELAY 루프 중단을 요청했습니다.' });
      }
    }
    return true;
  }

  async waitForChannelActivity(idOrSlug, { afterSeq = 0, timeoutSec = 120, waitForIdle = true, limit = 20 } = {}) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const minSeq = Number(afterSeq) || 0;
    const ms = Math.min(Math.max(Number(timeoutSec) || 120, 1), 600) * 1000;

    const snapshot = (timedOut) => {
      const fresh = this.store.getChannel(ch.id);
      const liveTurns = this._getChannelActiveTurns(ch.id).map((t) => ({
        model: t.model,
        provider: t.provider,
        phase: t.phase,
        partialLen: (t.content || '').length,
        partialTail: (t.content || '').slice(-300),
      }));
      return {
        timedOut,
        channel: this._enrichChannel(fresh || ch),
        messages: fresh ? this.store.listMessages(fresh.id, { limit }) : [],
        liveTurns,
      };
    };

    const isReady = () => {
      const fresh = this.store.getChannel(ch.id);
      if (!fresh) return true;
      const enriched = this._enrichChannel(fresh);
      const recent = this.store.listMessages(fresh.id, { limit: 10 });
      const hasFinishedNew = recent.some((m) => m.seq > minSeq && m.status !== 'streaming');
      if (hasFinishedNew && (!waitForIdle || !enriched.running)) return true;
      return false;
    };

    const initiallyRunning = this._enrichChannel(ch).running;
    if (isReady()) return snapshot(false);

    return new Promise((resolve) => {
      let sawRunning = initiallyRunning;
      const finish = (timedOut) => {
        clearTimeout(timer);
        this.off('event', onEvent);
        resolve(snapshot(timedOut));
      };
      const onEvent = (ev) => {
        if (!ev) return;
        const cid = ev.data?.channelId || ev.data?.id;
        if (cid !== ch.id) return;
        if (ev.type === 'channel:upsert' && ev.data?.running) sawRunning = true;
        if (isReady()) return finish(false);
        if (waitForIdle && sawRunning && ev.type === 'channel:upsert' && !ev.data?.running) {
          return finish(false);
        }
      };
      const timer = setTimeout(() => finish(true), ms);
      timer.unref?.();
      this.on('event', onEvent);
    });
  }

  async compactChannel(idOrSlug, model = null) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const codexClient = this.nodes.get(ch.nodeId);
    const agyClient = this.agyNodes.get(ch.nodeId);
    const threads = ch.modelThreads || {};
    const target = model ? normalizeModelId(model) : null;
    const entries = target ? [[target, threads[target]]].filter(([, tid]) => Boolean(tid)) : Object.entries(threads);
    if (entries.length === 0) {
      throw new Error('압축할 활성 스레드가 아직 없습니다.');
    }
    const results = [];
    for (const [m, tid] of entries) {
      if (isAgyModelId(m)) {
        const res = await (agyClient ? agyClient.compactConversation(tid) : Promise.resolve({ ok: false, reason: 'AGY unavailable' }));
        results.push({ model: m, threadId: tid, ...res });
      } else {
        try {
          if (!codexClient || codexClient.status !== 'online') throw new Error('Codex node offline');
          await codexClient.request('thread/compact/start', { threadId: tid }, 15_000);
          results.push({ model: m, threadId: tid, ok: true });
        } catch (err) {
          results.push({ model: m, threadId: tid, ok: false, reason: err.message });
        }
      }
    }
    const summary = results.map((r) => `\`${r.model}\`: ${r.ok ? '압축 요청 완료' : `실패(${r.reason})`}`).join(' · ');
    this.postNote({ channelId: ch.id, authorKind: 'system', authorName: 'System', message: `🗜️ 컨텍스트 압축 — ${summary}` });
    return { ok: results.some((r) => r.ok), results };
  }

  async forkChannel(idOrSlug, newName = null) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    if (this._getChannelActiveTurns(ch.id).length > 0) {
      throw new Error('실행 중인 턴이 끝난 뒤에 분기(/fork)할 수 있습니다.');
    }
    const created = this.createChannel({
      name: (newName || `${ch.name}-fork`).trim(),
      nodeId: ch.nodeId,
      cwd: ch.cwd,
      models: ch.models,
      effort: ch.effort,
      serviceTier: ch.serviceTier,
      groupSync: ch.groupSync !== false,
      sandbox: ch.sandbox,
      approvalPolicy: ch.approvalPolicy,
      topic: ch.topic ? `${ch.topic} (fork of #${ch.slug})` : `fork of #${ch.slug}`,
    });
    this.store.copyMessagesToChannel(ch.id, created.id, 120);

    const codexClient = this.nodes.get(ch.nodeId);
    const forkedThreads = {};
    const forkNotes = [];
    for (const [m, tid] of Object.entries(ch.modelThreads || {})) {
      if (!tid || isAgyModelId(m)) continue;
      try {
        if (codexClient?.status === 'online') {
          const res = await codexClient.request('thread/fork', { threadId: tid, excludeTurns: true }, 10_000);
          const newTid = res?.thread?.id;
          if (newTid) {
            forkedThreads[m] = newTid;
            this.loadedThreads.add(`${ch.nodeId}:${newTid}`);
            forkNotes.push(`\`${m}\` 스레드 분기됨`);
          }
        }
      } catch {
        // Fallback: new thread on first turn will receive copied channel history automatically
      }
    }
    if (Object.keys(forkedThreads).length > 0) {
      this.store.updateChannel(created.id, {
        modelThreads: forkedThreads,
        threadId: forkedThreads[created.model] || Object.values(forkedThreads)[0] || null,
      });
    }
    this.postNote({
      channelId: created.id,
      authorKind: 'system',
      authorName: 'System',
      message: `🌿 #${ch.slug} 에서 분기되었습니다.${forkNotes.length ? ` (${forkNotes.join(', ')})` : ' (대화 기록 복사됨)'}`,
    });
    const enriched = this._enrichChannel(this.store.getChannel(created.id));
    this._broadcast('channel:upsert', enriched);
    return { channel: enriched };
  }

  async undoChannelTurn(idOrSlug, model = null) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    if (this._getChannelActiveTurns(ch.id).length > 0) {
      throw new Error('실행 중인 턴을 먼저 중단한 뒤 /undo 를 실행하세요.');
    }
    const target = model ? normalizeModelId(model) : null;
    const msgs = this.store.listMessages(ch.id, { limit: 60 });
    const latest = [...msgs]
      .reverse()
      .find((m) => m.authorKind === 'codex' && m.turnId && (!target || m.model === target));
    if (!latest) throw new Error('되돌릴 Codex 턴 기록이 없습니다.');
    const threadId = ch.modelThreads?.[latest.model];
    if (!threadId) throw new Error(`\`${latest.model}\`의 활성 Codex 스레드를 찾을 수 없습니다.`);
    const codexClient = this.nodes.get(ch.nodeId);
    if (!codexClient || codexClient.status !== 'online') throw new Error('Codex 노드가 오프라인입니다.');
    await codexClient.request('thread/revert', { threadId, beforeTurnId: latest.turnId }, 10_000);
    this.postNote({
      channelId: ch.id,
      authorKind: 'system',
      authorName: 'System',
      message: `↩️ \`${latest.model}\`의 직전 턴(\`${latest.turnId.slice(0, 12)}\`) 이전 상태로 스레드를 되돌렸습니다.`,
    });
    return { ok: true, model: latest.model, threadId, revertedTurnId: latest.turnId };
  }

  async listCodexThreads(nodeId = null, { limit = 50, cursor = null, searchTerm = null } = {}) {
    const targetNodeId = nodeId && this.nodes.has(nodeId) ? nodeId : this._localNodeId();
    const codexClient = this.nodes.get(targetNodeId);
    if (!codexClient) throw new Error(`Unknown node "${targetNodeId}"`);
    await codexClient.ensureReady(10_000);

    const { threads, nextCursor } = await codexClient.listThreads({ limit, cursor, searchTerm });
    const channels = this.store.listChannels({ nodeId: targetNodeId });
    const threadToChannel = new Map();
    for (const ch of channels) {
      if (ch.threadId) threadToChannel.set(ch.threadId, ch);
      for (const tid of Object.values(ch.modelThreads || {})) {
        if (tid && !threadToChannel.has(tid)) threadToChannel.set(tid, ch);
      }
    }

    const enriched = threads.map((t) => {
      const linked = threadToChannel.get(t.id) || null;
      return {
        ...t,
        nodeId: targetNodeId,
        linkedChannelId: linked?.id || null,
        linkedChannelName: linked?.name || null,
        linkedChannelSlug: linked?.slug || null,
      };
    });
    return { nodeId: targetNodeId, threads: enriched, nextCursor };
  }

  _extractCodexUserMessageText(item) {
    if (!item || typeof item !== 'object') return '';
    if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
    const content = Array.isArray(item.content) ? item.content : [];
    const parts = [];
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      if ((c.type === 'text' || c.type === 'input_text') && typeof c.text === 'string' && c.text.trim()) {
        parts.push(c.text.trim());
      } else if (c.type === 'localImage' && c.path) {
        parts.push(`![image](${c.path})`);
      } else if (c.type === 'image' && c.url) {
        parts.push(`![image](${c.url})`);
      }
    }
    return parts.join('\n\n').trim();
  }

  _convertCodexTurnsToMessages(turns, { nodeId, nodeShort, model }) {
    const out = [];
    const normMs = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? n * 1000 : n;
    };

    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!turn || typeof turn !== 'object') continue;
      const turnTs = normMs(turn.startedAtMs || turn.startedAt);
      const turnStatus =
        turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'completed';
      const items = Array.isArray(turn.items) ? turn.items : [];

      let agentTexts = [];
      let activities = [];
      let agentTs = null;

      const flushAssistant = (isTurnEnd = false) => {
        if (agentTexts.length === 0 && activities.length === 0) return;
        out.push({
          authorId: `codex-${nodeId}-${model}`,
          authorName: `Codex · ${nodeShort}`,
          authorKind: 'codex',
          nodeId,
          model,
          turnId: turn.id || null,
          content: agentTexts.join('\n\n'),
          status: isTurnEnd ? turnStatus : 'completed',
          activities,
          durationMs: isTurnEnd ? (turn.durationMs ?? null) : null,
          createdAt: agentTs || turnTs || Date.now(),
        });
        agentTexts = [];
        activities = [];
        agentTs = null;
      };

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const itemTs = normMs(item.startedAtMs || item.completedAtMs) || turnTs;

        if (item.type === 'userMessage') {
          flushAssistant(false);
          const text = this._extractCodexUserMessageText(item);
          if (text) {
            out.push({
              authorId: 'owner',
              authorName: 'Owner',
              authorKind: 'owner',
              nodeId,
              model: null,
              turnId: turn.id || null,
              content: text,
              status: 'completed',
              activities: [],
              durationMs: null,
              createdAt: itemTs || Date.now(),
            });
          }
        } else if (item.type === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text.trim() : '';
          if (text) {
            agentTexts.push(text);
            if (!agentTs && itemTs) agentTs = itemTs;
          }
        } else if (item.type === 'commandExecution') {
          activities.push({
            id: item.id || randomUUID(),
            kind: 'command',
            command: item.command || '',
            cwd: item.cwd || '',
            status: item.status || 'completed',
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
            output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(-12_000) : '',
          });
          if (!agentTs && itemTs) agentTs = itemTs;
        } else if (item.type === 'fileChange') {
          activities.push({
            id: item.id || randomUUID(),
            kind: 'fileChange',
            changes: normalizeFileChanges(item.changes),
            status: item.status || 'completed',
          });
          if (!agentTs && itemTs) agentTs = itemTs;
        } else if (item.type === 'reasoning') {
          const summary = Array.isArray(item.summary) ? item.summary.join('\n').trim() : '';
          if (summary) {
            activities.push({
              id: item.id || randomUUID(),
              kind: 'reasoning',
              summary: summary.slice(-6000),
              status: 'completed',
            });
            if (!agentTs && itemTs) agentTs = itemTs;
          }
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          activities.push({
            id: item.id || randomUUID(),
            kind: 'tool',
            tool: item.server ? `${item.server}/${item.tool}` : item.tool || 'tool',
            status: item.status || 'completed',
            durationMs: item.durationMs ?? null,
          });
          if (!agentTs && itemTs) agentTs = itemTs;
        } else if (item.type === 'webSearch') {
          const label = String(item.query || item.action?.url || '').trim();
          if (label) {
            activities.push({
              id: item.id || randomUUID(),
              kind: 'tool',
              tool: `webSearch: ${label.slice(0, 80)}`,
              status: 'completed',
            });
            if (!agentTs && itemTs) agentTs = itemTs;
          }
        }
      }

      flushAssistant(true);
    }

    return out;
  }

  async importCodexThread({
    nodeId = null,
    threadId,
    channelId = null,
    createNew = true,
    name = null,
    includeHistory = true,
    sandbox = null,
    approvalPolicy = null,
  } = {}) {
    const cleanThreadId = String(threadId || '').trim();
    if (!cleanThreadId) throw new Error('threadId is required');

    const targetNodeId = nodeId && this.nodes.has(nodeId) ? nodeId : this._localNodeId();
    const codexClient = this.nodes.get(targetNodeId);
    const nodeCfg = this.config.nodes[targetNodeId];
    if (!codexClient || !nodeCfg) throw new Error(`Unknown node "${targetNodeId}"`);

    await codexClient.ensureReady(10_000);

    let resumed = null;
    let activeWriterLocked = false;
    try {
      resumed = await codexClient.request(
        'thread/resume',
        {
          threadId: cleanThreadId,
          excludeTurns: !includeHistory,
        },
        120_000
      );
    } catch (err) {
      const msg = String(err?.message || '');
      if (/active writer|thread-store conflict/i.test(msg)) {
        // Fallback: read-only snapshot via thread/read so the user can still import history immediately.
        // Do NOT mark as loadedThreads — sending a turn later will call thread/resume once Codex Desktop releases the lock.
        try {
          resumed = await codexClient.request(
            'thread/read',
            {
              threadId: cleanThreadId,
              includeTurns: Boolean(includeHistory),
            },
            120_000
          );
          activeWriterLocked = true;
        } catch {
          throw new Error(
            `해당 Codex 세션(${cleanThreadId.slice(0, 8)}…)은 현재 다른 Codex 앱/프로세스에서 열려 있습니다(active writer). Codex 앱에서 해당 세션을 닫거나 앱을 종료한 뒤 다시 시도해 주세요.`
          );
        }
      } else {
        throw new Error(`Codex 세션 불러오기 실패: ${msg}`);
      }
    }

    const thread = resumed?.thread || {};
    const resolvedCwd = String(resumed?.cwd || thread.cwd || nodeCfg.defaultCwd || process.cwd());
    const resolvedModel = String(
      resumed?.model || thread.model || codexClient.models?.[0]?.id || this.config.defaults.model
    );
    const resolvedEffort = String(resumed?.reasoningEffort || thread.reasoningEffort || this.config.defaults.effort);
    const rawTitle = String(name || '').trim() ||
      String(thread.name || thread.preview || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) ||
      `codex-${cleanThreadId.slice(0, 8)}`;
    const channelName = rawTitle.replace(/\s+/g, ' ').slice(0, 48).trim() || `codex-${cleanThreadId.slice(0, 8)}`;

    let targetCh;
    if (!createNew && channelId) {
      const existing = this.store.getChannel(channelId);
      if (!existing) throw new Error(`Channel not found: ${channelId}`);
      if (existing.nodeId !== targetNodeId) {
        throw new Error(`대상 채널(#${existing.name})의 노드가 ${existing.nodeId}이므로 ${targetNodeId} 세션을 연결할 수 없습니다.`);
      }
      const nextModels = existing.models.includes(resolvedModel)
        ? existing.models
        : normalizeTargetModels([resolvedModel, ...existing.models]);
      const nextThreads = { ...(existing.modelThreads || {}), [resolvedModel]: cleanThreadId };
      targetCh = this.store.updateChannel(existing.id, {
        cwd: resolvedCwd,
        models: nextModels,
        modelThreads: nextThreads,
        effort: resolvedEffort,
      });
    } else {
      const created = this.createChannel({
        name: channelName,
        nodeId: targetNodeId,
        cwd: resolvedCwd,
        models: [resolvedModel],
        effort: resolvedEffort,
        sandbox: sandbox || this.config.defaults.sandbox,
        approvalPolicy: approvalPolicy || this.config.defaults.approvalPolicy,
        topic: `Codex 기존 세션 (${cleanThreadId.slice(0, 8)}…)`,
      });
      targetCh = this.store.updateChannel(created.id, {
        modelThreads: { [resolvedModel]: cleanThreadId },
        threadId: cleanThreadId,
      });
    }

    const threadKey = `${targetNodeId}:${cleanThreadId}`;
    if (!activeWriterLocked) {
      this.loadedThreads.add(threadKey);
    }
    this.threadToMeta.set(threadKey, { channelId: targetCh.id, model: resolvedModel });

    const turns = includeHistory && Array.isArray(thread.turns) ? thread.turns : [];
    const converted = includeHistory
      ? this._convertCodexTurnsToMessages(turns, {
          nodeId: targetNodeId,
          nodeShort: nodeCfg.short || targetNodeId.toUpperCase(),
          model: resolvedModel,
        })
      : [];

    let lastSeq = 0;
    for (const m of converted) {
      const saved = this.store.appendMessage({
        channelId: targetCh.id,
        ...m,
      });
      lastSeq = saved.seq;
    }

    const lockWarning = activeWriterLocked
      ? '\n\n⚠️ 이 세션은 현재 다른 Codex 앱에서 열려 있어 대화 내역만 먼저 불러왔습니다. 여기서 새 메시지를 이어서 보내려면 Codex 앱에서 해당 세션을 닫거나 앱을 종료한 뒤 전송해 주세요.'
      : '';
    const note = this.postNote({
      channelId: targetCh.id,
      authorKind: 'system',
      authorName: 'System',
      message:
        (includeHistory
          ? `📥 기존 Codex 세션을 불러왔습니다. (\`${cleanThreadId}\` · ${turns.length}개 턴 / ${converted.length}개 메시지 복원 · 모델: \`${resolvedModel}\`)`
          : `🔗 기존 Codex 세션 컨텍스트를 연결했습니다. (\`${cleanThreadId}\` · 모델: \`${resolvedModel}\`)`) + lockWarning,
    });
    if (note?.message?.seq) lastSeq = note.message.seq;
    if (lastSeq > 0) {
      this.store.setChannelModelSeenSeq(targetCh.id, resolvedModel, lastSeq);
    }

    const enriched = this._enrichChannel(this.store.getChannel(targetCh.id));
    this._broadcast('channel:upsert', enriched);
    return {
      ok: true,
      channel: enriched,
      threadId: cleanThreadId,
      model: resolvedModel,
      cwd: resolvedCwd,
      importedTurns: turns.length,
      importedMessages: converted.length,
      activeWriterLocked,
    };
  }

  _consumePendingHandoffPrefix(channelId, targetModel) {
    const fresh = this.store.getChannel(channelId);
    if (!fresh || !Array.isArray(fresh.pendingHandoffs) || fresh.pendingHandoffs.length === 0) return '';
    const undelivered = fresh.pendingHandoffs.filter((h) => !(h.deliveredModels || []).includes(targetModel));
    if (undelivered.length === 0) return '';
    const prefix = buildPendingHandoffPromptPrefix(undelivered);
    const updated = this.store.markPendingHandoffsDelivered(
      channelId,
      undelivered.map((h) => h.id),
      targetModel
    );
    if (updated) {
      this._broadcast('channel:upsert', this._enrichChannel(updated));
    }
    return prefix;
  }

  _pickCompressorTarget(sourceCh, requestedModel = null) {
    const prefOrder = [sourceCh.nodeId, ...[...this.nodes.keys()].filter((id) => id !== sourceCh.nodeId)];
    const normReq = requestedModel ? normalizeModelId(requestedModel) : null;

    if (normReq) {
      const wantAgy = isAgyModelId(normReq);
      for (const nid of prefOrder) {
        const codexClient = this.nodes.get(nid);
        const agyClient = this.agyNodes.get(nid);
        if (wantAgy && agyClient?.status === 'online') {
          return { nodeId: nid, codexClient, agyClient, model: normReq };
        }
        if (!wantAgy && codexClient?.status === 'online') {
          return { nodeId: nid, codexClient, agyClient, model: normReq };
        }
      }
      // Fallback: if requested model's provider isn't online on any node, try source node anyway
      const fallbackCodex = this.nodes.get(sourceCh.nodeId);
      const fallbackAgy = this.agyNodes.get(sourceCh.nodeId);
      if (fallbackCodex || fallbackAgy) {
        return { nodeId: sourceCh.nodeId, codexClient: fallbackCodex, agyClient: fallbackAgy, model: normReq };
      }
      return null;
    }

    // Prefer source channel's model on source node when online
    const srcCodex = this.nodes.get(sourceCh.nodeId);
    const srcAgy = this.agyNodes.get(sourceCh.nodeId);
    if (sourceCh.model) {
      if (isAgyModelId(sourceCh.model) && srcAgy?.status === 'online') {
        return { nodeId: sourceCh.nodeId, codexClient: srcCodex, agyClient: srcAgy, model: sourceCh.model };
      }
      if (!isAgyModelId(sourceCh.model) && srcCodex?.status === 'online') {
        return { nodeId: sourceCh.nodeId, codexClient: srcCodex, agyClient: srcAgy, model: sourceCh.model };
      }
    }

    // Otherwise pick any online Codex or AGY node
    for (const nid of prefOrder) {
      const c = this.nodes.get(nid);
      if (c?.status === 'online') {
        const defModel = c.models?.find((m) => m.isDefault)?.id || c.models?.[0]?.id || this.config.defaults.model;
        return { nodeId: nid, codexClient: c, agyClient: this.agyNodes.get(nid), model: defModel };
      }
      const a = this.agyNodes.get(nid);
      if (a?.status === 'online') {
        const defAgy = a.models?.[0]?.id || DEFAULT_AGY_MODEL;
        return { nodeId: nid, codexClient: c, agyClient: a, model: defAgy };
      }
    }
    return null;
  }

  async compressChannelContext(
    sourceIdOrSlug,
    { mode = 'ai', compressorModel = null, instructions = '', targetHint = '', maxMessages = 100 } = {}
  ) {
    const sourceCh = this.store.getChannel(sourceIdOrSlug);
    if (!sourceCh) throw new Error(`Source channel not found: ${sourceIdOrSlug}`);

    const limit = Math.min(Math.max(Number(maxMessages) || 100, 10), 200);
    const messages = this.store.listMessages(sourceCh.id, { limit });
    const info = buildHandoffTranscript(messages, { maxMessages: limit, maxChars: 48_000 });

    let modeUsed = mode === 'local' ? 'local' : 'ai';
    let usedModel = null;
    let fallbackReason = null;
    let summary = '';

    if (modeUsed === 'ai' && info.messageCount > 0) {
      const target = this._pickCompressorTarget(sourceCh, compressorModel);
      if (!target) {
        modeUsed = 'local';
        fallbackReason = '온라인 AI 노드가 없어 로컬 요약으로 압축했습니다.';
      } else {
        try {
          const compPrompt = buildHandoffCompressionPrompt({
            sourceChannel: sourceCh,
            transcript: info.transcript,
            files: info.files,
            commands: info.commands,
            instructions,
            targetHint,
          });
          const compCh = {
            id: sourceCh.id,
            nodeId: target.nodeId,
            cwd: this.config.nodes[target.nodeId]?.defaultCwd || sourceCh.cwd,
          };
          const compRes = await this._runGoalCriticTurn({
            ch: compCh,
            codexClient: target.codexClient,
            agyClient: target.agyClient,
            criticModel: target.model,
            prompt: compPrompt,
            timeoutMs: 90_000,
            developerInstructions:
              'You are a read-only context compression specialist in AgentCord. Never edit files or run destructive commands. Produce a crisp, high-signal Korean Markdown handoff brief preserving exact file paths, verified evidence, dead ends, and concrete next steps.',
          });
          const text = String(compRes?.content || '').trim();
          if (text) {
            summary = text;
            usedModel = target.model;
          } else {
            modeUsed = 'local';
            fallbackReason = 'AI 압축 응답이 비어 있어 로컬 요약으로 대체했습니다.';
          }
        } catch (err) {
          modeUsed = 'local';
          fallbackReason = `AI 압축 실패(${err?.message || 'unknown'}) — 로컬 요약으로 자동 대체했습니다.`;
        }
      }
    }

    if (!summary) {
      modeUsed = 'local';
      summary = buildDeterministicHandoffSummary({
        sourceChannel: sourceCh,
        messages,
        files: info.files,
        commands: info.commands,
        instructions,
      });
    }

    const summaryChars = summary.length;
    const rawChars = Math.max(info.rawChars, summaryChars);
    const compressionPct =
      rawChars > 0 ? Math.max(0, Math.min(99, Math.round((1 - summaryChars / rawChars) * 100))) : 0;

    return {
      ok: true,
      sourceChannel: this._enrichChannel(sourceCh),
      modeUsed,
      compressorModel: usedModel,
      fallbackReason,
      summary,
      stats: {
        rawChars,
        summaryChars,
        compressionPct,
        messageCount: info.messageCount,
        commandsCount: info.commandsCount,
        filesCount: info.files.length,
        files: info.files,
      },
    };
  }

  async handoffChannelContext(
    sourceIdOrSlug,
    {
      targetChannel = null,
      createNew = false,
      newName = null,
      nodeId = null,
      cwd = null,
      model = null,
      models = null,
      effort = null,
      autoGoal = undefined,
      groupSync = undefined,
      mode = 'ai',
      compressorModel = null,
      summary = null,
      stats = null,
      instructions = '',
      autoStart = false,
      wait = false,
      timeoutSec = 120,
      authorKind = 'owner',
      authorName = null,
      workerNode = null,
    } = {}
  ) {
    const sourceCh = this.store.getChannel(sourceIdOrSlug);
    if (!sourceCh) throw new Error(`Source channel not found: ${sourceIdOrSlug}`);

    const cleanInstructions = String(instructions || '').trim();
    const wantNew = Boolean(createNew) || (!targetChannel && Boolean(newName)) || !targetChannel;

    let targetCh = null;
    if (wantNew) {
      const targetNodeId = nodeId && this.nodes.has(nodeId) ? nodeId : sourceCh.nodeId;
      this._assertWorkerTargetAllowed({ workerNode, channel: null, node: targetNodeId, action: 'send' });
      const targetCwd =
        (cwd && String(cwd).trim()) ||
        (targetNodeId !== sourceCh.nodeId ? this.config.nodes[targetNodeId]?.defaultCwd : sourceCh.cwd) ||
        this.config.nodes[targetNodeId]?.defaultCwd ||
        sourceCh.cwd;
      const targetModels =
        Array.isArray(models) && models.length > 0
          ? normalizeTargetModels(models, sourceCh.model)
          : model
            ? [normalizeModelId(model)]
            : sourceCh.models;
      targetCh = this.createChannel({
        name: (newName && String(newName).trim()) || `${sourceCh.name}-handoff`,
        nodeId: targetNodeId,
        cwd: targetCwd,
        models: targetModels,
        effort: effort || sourceCh.effort,
        serviceTier: sourceCh.serviceTier,
        autoGoal: autoGoal !== undefined ? Boolean(autoGoal) : Boolean(sourceCh.autoGoal),
        groupSync: groupSync !== undefined ? Boolean(groupSync) : sourceCh.groupSync !== false,
        sandbox: sourceCh.sandbox,
        approvalPolicy: sourceCh.approvalPolicy,
        topic: `📦 #${sourceCh.slug} 컨텍스트 압축 핸드오프`,
      });
    } else {
      const existing = this.store.getChannel(targetChannel);
      if (!existing) throw new Error(`대상 채널을 찾을 수 없습니다: ${targetChannel}`);
      if (existing.id === sourceCh.id) {
        throw new Error('원본과 다른 대상 채널을 선택하거나 새 채널로 생성해 주세요.');
      }
      this._assertWorkerTargetAllowed({ workerNode, channel: existing.id, node: existing.nodeId, action: 'send' });
      const patch = {};
      if (autoGoal !== undefined && Boolean(autoGoal) !== Boolean(existing.autoGoal)) {
        patch.autoGoal = Boolean(autoGoal);
      }
      if (groupSync !== undefined && Boolean(groupSync) !== (existing.groupSync !== false)) {
        patch.groupSync = Boolean(groupSync);
      }
      targetCh = Object.keys(patch).length > 0 ? this.updateChannel(existing.id, patch) : this._enrichChannel(existing);
    }

    let finalSummary = typeof summary === 'string' && summary.trim() ? summary.trim() : '';
    let finalStats = stats && typeof stats === 'object' ? { ...stats } : null;
    let modeUsed = mode === 'local' ? 'local' : 'ai';
    let usedCompressorModel = compressorModel || null;
    let fallbackReason = null;

    if (!finalSummary) {
      const targetHint = `대상 채널: #${targetCh.slug} (노드: ${targetCh.nodeId}, 모델: ${(targetCh.models || [targetCh.model]).join(', ')}, cwd: ${targetCh.cwd})`;
      const compressed = await this.compressChannelContext(sourceCh.id, {
        mode,
        compressorModel,
        instructions: cleanInstructions,
        targetHint,
      });
      finalSummary = compressed.summary;
      finalStats = compressed.stats;
      modeUsed = compressed.modeUsed;
      usedCompressorModel = compressed.compressorModel;
      fallbackReason = compressed.fallbackReason;
    } else {
      const messages = this.store.listMessages(sourceCh.id, { limit: 100 });
      const info = buildHandoffTranscript(messages, { maxMessages: 100, maxChars: 48_000 });
      const summaryChars = finalSummary.length;
      const rawChars = Math.max(Number(finalStats?.rawChars) || info.rawChars, summaryChars);
      finalStats = {
        rawChars,
        summaryChars,
        compressionPct:
          rawChars > 0 ? Math.max(0, Math.min(99, Math.round((1 - summaryChars / rawChars) * 100))) : 0,
        messageCount: Number(finalStats?.messageCount) || info.messageCount,
        commandsCount: Number(finalStats?.commandsCount) || info.commandsCount,
        filesCount: Number(finalStats?.filesCount) || info.files.length,
        files: Array.isArray(finalStats?.files) ? finalStats.files : info.files,
      };
    }

    const cardMarkdown = formatHandoffCardMarkdown({
      sourceChannel: sourceCh,
      summary: finalSummary,
      stats: finalStats,
      modeUsed,
      compressorModel: usedCompressorModel,
      instructions: cleanInstructions,
    });

    const handoffMsg = this.store.appendMessage({
      channelId: targetCh.id,
      authorId: 'system',
      authorName: 'Context Handoff',
      authorKind: 'system',
      content: cardMarkdown,
      status: 'completed',
    });
    this._broadcast('message:new', handoffMsg);

    const updatedTarget = this.store.addPendingHandoff(targetCh.id, {
      sourceChannelId: sourceCh.id,
      sourceSlug: sourceCh.slug,
      sourceNodeId: sourceCh.nodeId,
      summary: finalSummary,
      instructions: cleanInstructions,
      stats: finalStats,
    });
    this._broadcast('channel:upsert', this._enrichChannel(updatedTarget));

    this.postNote({
      channelId: sourceCh.id,
      authorKind: 'system',
      authorName: 'System',
      message:
        `📦 컨텍스트 압축 핸드오프 완료 → **#${targetCh.slug}** (\`${targetCh.nodeId.toUpperCase()}\` · ` +
        `${finalStats.compressionPct}% 압축 · ${finalStats.messageCount}개 메시지 → ${(finalStats.summaryChars / 1024).toFixed(1)} KB · ` +
        `${autoStart ? '즉시 실행 시작' : '다음 턴 자동 주입 대기'})`,
    });

    let reply = null;
    if (autoStart) {
      const kickoffPrompt =
        cleanInstructions ||
        `#${sourceCh.slug} 에서 압축 인계된 컨텍스트를 바탕으로 미완료/다음 작업을 바로 이어서 진행하세요.`;
      reply = await this.sendToCodex({
        channel: targetCh.id,
        authorKind,
        authorName,
        workerNode,
        message: kickoffPrompt,
        wait,
        timeoutSec,
        queueIfBusy: true,
      });
    }

    return {
      ok: true,
      sourceChannel: this._enrichChannel(this.store.getChannel(sourceCh.id)),
      targetChannel: this._enrichChannel(this.store.getChannel(targetCh.id)),
      handoffMessage: handoffMsg,
      summary: finalSummary,
      stats: finalStats,
      modeUsed,
      compressorModel: usedCompressorModel,
      fallbackReason,
      started: Boolean(autoStart),
      reply,
    };
  }

  getChannelCheckpoint(idOrSlug) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const enriched = this._enrichChannel(ch);
    const msgs = this.store.listMessages(ch.id, { limit: 40 });
    const lastResponder = [...msgs].reverse().find((m) => m.authorKind === 'codex' || m.authorKind === 'agy') || null;
    const files = [];
    let commandCount = 0;
    for (const m of msgs) {
      for (const act of m.activities || []) {
        if (act.kind === 'command') commandCount += 1;
        if (act.kind === 'fileChange') {
          for (const c of act.changes || []) {
            if (c.path && !files.includes(c.path)) files.push(c.path);
          }
        }
      }
    }
    const lastSeq = msgs.at(-1)?.seq || 0;
    const statusText = enriched.running
      ? `실행 중 (${(enriched.activeTurns || []).map((t) => `${t.model}: ${t.phase}`).join(', ') || '대기/재연결 중'})`
      : lastResponder?.status === 'policy_blocked'
        ? `정책 차단(policy_blocked) · #${lastResponder.seq} (${lastResponder.model})`
        : lastResponder
          ? `${lastResponder.status} · #${lastResponder.seq} (${lastResponder.model})`
          : '응답 기록 없음';
    const lines = [
      `### 📌 채널 체크포인트 — #${ch.slug}`,
      `- **상태**: ${statusText}`,
      `- **노드 / 경로**: \`${ch.nodeId}\` · \`${ch.cwd}\``,
      `- **활성 모델**: ${(ch.models || [ch.model]).map((m) => `\`${m}\``).join(', ')} (effort: \`${ch.effort}\`)`,
      `- **최근 메시지 seq**: #${lastSeq} (총 ${msgs.length}건 로드)`,
      `- **누적 활동**: 명령 ${commandCount}회${files.length ? ` · 변경 파일 ${files.slice(0, 8).map((f) => `\`${f}\``).join(', ')}` : ''}`,
    ];
    if (lastResponder?.content) {
      lines.push(`- **마지막 응답 요약**: ${lastResponder.content.replace(/\s+/g, ' ').slice(0, 240)}`);
    }
    return {
      channel: enriched,
      lastSeq,
      commandCount,
      files,
      lastResponder: lastResponder
        ? { id: lastResponder.id, seq: lastResponder.seq, model: lastResponder.model, status: lastResponder.status }
        : null,
      markdown: lines.join('\n'),
    };
  }

  async listSkills(nodeId = null, cwd = null) {
    const targetNodeId = nodeId || this._localNodeId();
    const codexClient = this.nodes.get(targetNodeId);
    const codexSkills = codexClient ? await codexClient.listSkills(cwd).catch(() => []) : [];
    return discoverSkills({ cwd, codexSkills });
  }

  // --- Persistent Follow-up Message Queue (FIFO per channel) ---
  _clearDrainTimer(channelId) {
    const existing = this.drainTimers.get(channelId);
    if (existing) {
      clearTimeout(existing);
      this.drainTimers.delete(channelId);
    }
  }

  _isChannelBusy(channelId) {
    if (this._getChannelActiveTurns(channelId).length > 0) return true;
    if ([...this.retryingTurns.values()].some((r) => r.channelId === channelId)) return true;
    if (this.activeGoals.has(channelId) || this.activeRelays.has(channelId)) return true;
    if (this.drainingChannels.has(channelId)) return true;
    return false;
  }

  _pauseQueueWithReason(channelId, reason) {
    const hadPaused = this.pausedQueues.has(channelId);
    this.pausedQueues.add(channelId);
    this._clearDrainTimer(channelId);
    if (!hadPaused) {
      this.postNote({
        channelId,
        authorKind: 'system',
        authorName: 'System',
        message: `⏸️ ${reason} 대기열 자동 실행을 일시정지했습니다. 확인 후 대기열에서 '재개'하거나 편집·삭제하세요.`,
      });
    }
  }

  listChannelQueue(idOrSlug) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const queue = this.store.listQueue(ch.id);
    if (queue.length === 0) this.pausedQueues.delete(ch.id);
    return { channel: this._enrichChannel(ch), queue, paused: queue.length > 0 && this.pausedQueues.has(ch.id) };
  }

  async enqueueMessage({
    channel,
    node,
    cwd,
    model,
    models,
    ephemeralModels = false,
    replyToId = null,
    effort,
    serviceTier,
    fast,
    sandbox,
    approvalPolicy,
    authorKind = 'owner',
    authorName,
    authorId = null,
    message,
    mode = null,
    maxRounds = null,
    skill = null,
  }) {
    const text = String(message || '').trim();
    if (!text) throw new Error('대기열에 추가할 메시지 내용을 입력해 주세요.');
    const ch = this.resolveOrCreateChannel({
      channel,
      node,
      cwd,
      model: ephemeralModels ? undefined : model,
      models: ephemeralModels ? undefined : models,
      effort,
      serviceTier,
      fast,
      sandbox,
      approvalPolicy,
    });
    const cleanModels =
      Array.isArray(models) && models.length > 0
        ? normalizeTargetModels(models, ch.model)
        : model && ephemeralModels
          ? [normalizeModelId(model)]
          : [];

    const existingQueue = this.store.listQueue(ch.id);
    // If channel just became idle and queue is empty/unpaused, start immediately instead of stranding in queue!
    if (!this._isChannelBusy(ch.id) && existingQueue.length === 0 && !this.pausedQueues.has(ch.id)) {
      const started = await this.sendToCodex({
        channel: ch.id,
        authorKind,
        authorName,
        authorId,
        message: text,
        replyToId,
        models: cleanModels.length > 0 ? cleanModels : undefined,
        ephemeralModels: cleanModels.length > 0 && Boolean(ephemeralModels),
        mode,
        maxRounds,
        skill,
        wait: false,
      });
      return { ...started, queued: false, startedImmediately: true };
    }

    const auth = normalizeAuthor(authorKind, authorName, authorId);
    const item = this.store.enqueueMessage({
      channelId: ch.id,
      ...auth,
      message: text,
      replyToId: replyToId || null,
      models: cleanModels,
      ephemeralModels: cleanModels.length > 0 && Boolean(ephemeralModels),
      mode: mode || null,
      maxRounds: maxRounds ?? null,
      skill: skill || null,
    });
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    const position = enriched.queuedMessages.findIndex((q) => q.id === item.id) + 1;
    return {
      status: 'queued',
      queued: true,
      channel: enriched,
      item,
      position,
      queueCount: enriched.queueCount,
    };
  }

  removeQueuedMessage(idOrSlug, itemId) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const existing = this.store.getQueueItem(itemId);
    if (!existing || existing.channelId !== ch.id) throw new Error('대기열 항목을 찾을 수 없습니다.');
    const removed = this.store.removeQueuedMessage(itemId);
    if (this.store.listQueue(ch.id).length === 0) {
      this.pausedQueues.delete(ch.id);
      this._clearDrainTimer(ch.id);
    }
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    return { ok: true, removed, channel: enriched };
  }

  moveQueuedMessage(idOrSlug, itemId, direction = 'up') {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const updated = this.store.moveQueuedMessage(ch.id, itemId, direction);
    if (!updated) throw new Error('대기열 항목을 찾을 수 없습니다.');
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    return { ok: true, queue: updated, channel: enriched };
  }

  clearChannelQueue(idOrSlug) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const cleared = this.store.clearQueue(ch.id);
    this.pausedQueues.delete(ch.id);
    this._clearDrainTimer(ch.id);
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    return { ok: true, cleared, channel: enriched };
  }

  setQueuePaused(idOrSlug, paused) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const queue = this.store.listQueue(ch.id);
    if (paused && queue.length > 0) {
      this.pausedQueues.add(ch.id);
      this._clearDrainTimer(ch.id);
    } else {
      this.pausedQueues.delete(ch.id);
      if (queue.length > 0 && !this._isChannelBusy(ch.id)) {
        this._scheduleQueueDrain(ch.id, 40);
      }
    }
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    return { ok: true, paused: enriched.queuePaused, channel: enriched };
  }

  async promoteQueuedToSteer(idOrSlug, itemId, model = null) {
    const ch = this.store.getChannel(idOrSlug);
    if (!ch) throw new Error(`Channel not found: ${idOrSlug}`);
    const item = this.store.getQueueItem(itemId);
    if (!item || item.channelId !== ch.id) throw new Error('대기열 항목을 찾을 수 없습니다.');
    const steerModel = model || (item.models?.length === 1 ? item.models[0] : null);
    const res = await this.steerTurn({
      channelId: ch.id,
      model: steerModel,
      authorKind: item.authorKind,
      authorName: item.authorName,
      message: item.message,
    });
    this.store.removeQueuedMessage(item.id);
    if (this.store.listQueue(ch.id).length === 0) this.pausedQueues.delete(ch.id);
    const enriched = this._enrichChannel(this.store.getChannel(ch.id));
    this._broadcast('channel:upsert', enriched);
    return { ...res, channel: enriched };
  }

  _scheduleQueueDrain(channelId, delayMs = 240) {
    if (this.pausedQueues.has(channelId)) return;
    if (this.store.listQueue(channelId).length === 0) return;
    this._clearDrainTimer(channelId);
    const timer = setTimeout(() => {
      this.drainTimers.delete(channelId);
      this._drainNextQueued(channelId).catch((err) => {
        this.log.error?.('[agent-cord] queue drain error:', err?.message || err);
      });
    }, delayMs);
    timer.unref?.();
    this.drainTimers.set(channelId, timer);
  }

  async _drainNextQueued(channelId) {
    if (this.pausedQueues.has(channelId)) return;
    if (this._isChannelBusy(channelId)) return;
    const ch = this.store.getChannel(channelId);
    if (!ch) return;
    const next = this.store.popNextQueuedMessage(channelId);
    if (!next) return;

    this.drainingChannels.add(channelId);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(channelId)));
    try {
      await this.sendToCodex({
        channel: ch.id,
        authorKind: next.authorKind,
        authorName: next.authorName,
        authorId: next.authorId,
        message: next.message,
        replyToId: next.replyToId || null,
        models: next.models?.length ? next.models : undefined,
        ephemeralModels: Boolean(next.ephemeralModels),
        mode: next.mode || null,
        maxRounds: next.maxRounds || null,
        skill: next.skill || null,
        wait: false,
      });
    } catch (err) {
      // Put item back at the front? Better: pause queue and notify clearly so user sees why it failed.
      this.pausedQueues.add(channelId);
      this.postNote({
        channelId: ch.id,
        authorKind: 'system',
        authorName: 'System',
        message: `⚠️ 대기열 항목 실행 실패(\`${String(next.message || '').slice(0, 60)}\`): ${err.message}`,
      });
      this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(channelId)));
    } finally {
      this.drainingChannels.delete(channelId);
      if (!this.pausedQueues.has(channelId) && !this._isChannelBusy(channelId) && this.store.listQueue(channelId).length > 0) {
        this._scheduleQueueDrain(channelId, 240);
      }
    }
  }

  async steerTurn({ channelId, model = null, nodeId = null, authorKind = 'owner', authorName, authorId = null, workerNode = null, message }) {
    this._assertWorkerTargetAllowed({ workerNode, channel: channelId, action: 'steer' });
    const ch = this.store.getChannel(channelId);
    if (!ch) throw new Error(`Channel not found: ${channelId}`);
    const normModel = model ? normalizeModelId(model) : null;
    const cleanNodeId = nodeId ? String(nodeId).trim() : null;
    const targets =
      normModel || cleanNodeId
        ? this._getChannelActiveTurns(ch.id).filter(
            (t) => (!normModel || t.model === normModel) && (!cleanNodeId || t.nodeId === cleanNodeId)
          )
        : this._getChannelActiveTurns(ch.id);

    const steerable = targets.filter((t) => Boolean(t.turnId));
    if (steerable.length === 0) {
      throw new Error(
        `No active turn to steer in "#${ch.slug}"${normModel ? ` (model=${normModel})` : ''}. Send a normal message instead.`
      );
    }

    const auth = normalizeAuthor(authorKind, authorName, authorId);
    const label = normModel ? `[STEER @${normModel}] ` : '[STEER] ';
    const steerMsg = this.store.appendMessage({
      channelId: ch.id,
      ...auth,
      model: normModel || null,
      turnId: steerable[0].turnId,
      content: `${label}${String(message || '')}`,
      status: 'completed',
    });
    this._broadcast('message:new', steerMsg);

    const steeredModels = [];
    for (const active of steerable) {
      if (active.settled) continue;
      if (active.provider === 'antigravity') {
        if (active.worker && !active.worker.closed) {
          this._splitTurnMessageAfterSteer(active, steerMsg);
          active.worker.sendPrompt(String(message || ''));
          active.phase = '개입 지시 전달됨...';
          steeredModels.push(active.model);
        }
      } else {
        const nodeClient = this.nodes.get(active.nodeId);
        await nodeClient.ensureReady();
        if (active.settled) continue;
        // Split synchronously BEFORE awaiting turn/steer so any post-steer deltas/turn-completed
        // arriving in the same stdout/WS chunk land cleanly in the new post-STEER bubble!
        const splitMsg = this._splitTurnMessageAfterSteer(active, steerMsg);
        try {
          await nodeClient.request('turn/steer', {
            threadId: active.threadId,
            expectedTurnId: active.turnId,
            input: buildCodexUserInput(String(message || '')),
          });
          active.phase = '개입 지시 반영 중...';
          steeredModels.push(active.model);
        } catch (err) {
          if (splitMsg && active.messageId === splitMsg.id && !active.content.trim() && active.itemOrder.length === 0) {
            const removed = this.store.deleteMessage(splitMsg.id);
            if (removed) this._broadcast('message:delete', { id: splitMsg.id, channelId: active.channelId });
          }
          throw err;
        }
      }
    }

    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
    this._emitChannelTyping(ch.id, ch.nodeId);
    return {
      ok: true,
      channelId: ch.id,
      turnId: steerable[0].turnId,
      models: steeredModels,
      message: steerMsg,
    };
  }

  async interruptTurn({ channelId, model = null, nodeId = null, authorKind = 'owner', authorName, authorId = null, workerNode = null }) {
    this._assertWorkerTargetAllowed({ workerNode, channel: channelId, action: 'interrupt' });
    const ch = this.store.getChannel(channelId);
    if (!ch) throw new Error(`Channel not found: ${channelId}`);
    const cleanNodeId = nodeId ? String(nodeId).trim() : null;
    const isScoped = Boolean(model || cleanNodeId);
    const hadGoal = !isScoped && this.stopGoal(ch.id, { silent: true });
    const hadRelay = !isScoped && this.stopRelay(ch.id, { silent: true });
    const hadOrchLoop = !isScoped && this.stopOrchestratorLoop(ch.id, { silent: true });
    const normModel = model ? normalizeModelId(model) : null;
    const allActive = this._getChannelActiveTurns(ch.id);
    if (normModel || cleanNodeId) {
      if (normModel) {
        const kPrimary = this._turnKey(ch.id, normModel, cleanNodeId || ch.nodeId);
        this.cancelledTurnKeys.add(kPrimary);
        this.retryingTurns.delete(kPrimary);
      }
      for (const t of allActive) {
        if ((!normModel || t.model === normModel) && (!cleanNodeId || t.nodeId === cleanNodeId)) {
          this.cancelledTurnKeys.add(t.turnKey);
          this.retryingTurns.delete(t.turnKey);
        }
      }
      for (const [k, r] of [...this.retryingTurns.entries()]) {
        if (
          r.channelId === ch.id &&
          (!normModel || r.model === normModel) &&
          (!cleanNodeId || r.nodeId === cleanNodeId)
        ) {
          this.cancelledTurnKeys.add(k);
          this.retryingTurns.delete(k);
        }
      }
    } else {
      for (const m of ch.models || [ch.model]) this.cancelledTurnKeys.add(this._turnKey(ch.id, m, ch.nodeId));
      for (const t of allActive) this.cancelledTurnKeys.add(t.turnKey);
      for (const [k, r] of [...this.retryingTurns.entries()]) {
        if (r.channelId === ch.id) {
          this.cancelledTurnKeys.add(k);
          this.retryingTurns.delete(k);
        }
      }
    }
    const targets =
      normModel || cleanNodeId
        ? allActive.filter((t) => (!normModel || t.model === normModel) && (!cleanNodeId || t.nodeId === cleanNodeId))
        : allActive;

    if (!isScoped && this.store.listQueue(ch.id).length > 0) {
      this.pausedQueues.add(ch.id);
      this._clearDrainTimer(ch.id);
    }

    if (targets.length === 0) {
      if (hadGoal || hadRelay || hadOrchLoop) {
        const loopName = hadGoal ? 'GOAL' : hadRelay ? 'RELAY' : '설계자 자율 실행';
        this.postNote({
          channelId: ch.id,
          authorKind: 'system',
          authorName: 'System',
          message: `실행 중이던 ${loopName} 루프를 중단했습니다.`,
        });
        return { ok: true, channelId: ch.id, stoppedLoop: true };
      }
      return { ok: false, reason: 'No active turn' };
    }

    for (const active of targets) {
      if (active.provider === 'antigravity') {
        active.cleanupListeners?.();
        const agyClient = this.agyNodes.get(active.nodeId);
        agyClient?.killWorker(active.turnKey);
        this._finalizeTurn(active, 'interrupted');
      } else {
        const nodeClient = this.nodes.get(active.nodeId);
        if (active.turnId && nodeClient) {
          try {
            await nodeClient.request('turn/interrupt', {
              threadId: active.threadId,
              turnId: active.turnId,
            });
          } catch {
            // fallback finalize below
          }
        }
        const timer = setTimeout(() => {
          if (!active.settled) this._finalizeTurn(active, 'interrupted');
        }, 3000);
        timer.unref?.();
      }
    }

    const auth = normalizeAuthor(authorKind, authorName, authorId);
    this.postNote({
      channelId: ch.id,
      authorKind: 'system',
      authorName: 'System',
      message: `${auth.authorName}님이 ${normModel ? `\`${normModel}\`` : '실행 중이던'} 턴을 중단했습니다.`,
    });
    return { ok: true, channelId: ch.id, models: targets.map((t) => t.model), turnId: targets[0].turnId };
  }

  _rebuildAgentContent(turnState) {
    const order = turnState.agentItemOrder || [];
    const texts = turnState.agentItemTexts;
    if (!texts || order.length === 0) {
      turnState.content = '';
      return '';
    }
    const parts = [];
    for (let i = 0; i < order.length; i++) {
      const raw = String(texts.get(order[i]) || '');
      if (!raw) continue;
      parts.push(i < order.length - 1 ? raw.trimEnd() : raw);
    }
    turnState.content = parts.filter(Boolean).join('\n\n');
    return turnState.content;
  }

  _appendAgentItemDelta(turnState, itemId, delta) {
    const key = itemId || '__default';
    if (!turnState.agentItemTexts) turnState.agentItemTexts = new Map();
    if (!turnState.agentItemOrder) turnState.agentItemOrder = [];
    if (!turnState.agentItemTexts.has(key)) {
      turnState.agentItemOrder.push(key);
      turnState.agentItemTexts.set(key, '');
    }
    turnState.agentItemTexts.set(key, turnState.agentItemTexts.get(key) + delta);
    return this._rebuildAgentContent(turnState);
  }

  _setAgentItemCompleted(turnState, itemId, text) {
    const key = itemId || '__default';
    if (!turnState.agentItemTexts) turnState.agentItemTexts = new Map();
    if (!turnState.agentItemOrder) turnState.agentItemOrder = [];
    if (!turnState.agentItemTexts.has(key)) {
      turnState.agentItemOrder.push(key);
    }
    const existing = String(turnState.agentItemTexts.get(key) || '');
    if (String(text || '').length >= existing.length) {
      turnState.agentItemTexts.set(key, String(text || ''));
    }
    return this._rebuildAgentContent(turnState);
  }

  _splitTurnMessageAfterSteer(turnState, steerMsg) {
    if (turnState.persistTimer) {
      clearTimeout(turnState.persistTimer);
      turnState.persistTimer = null;
    }
    const prevId = turnState.messageId;
    const prevActivities = this._snapshotActivities(turnState);
    const hasPrevContent = Boolean(String(turnState.content || '').trim());

    if (!hasPrevContent && prevActivities.length === 0) {
      // Nothing had been streamed yet before the steer -> drop empty placeholder above STEER
      const deleted = this.store.deleteMessage(prevId);
      if (deleted) {
        this._broadcast('message:delete', { id: prevId, channelId: turnState.channelId });
      }
    } else {
      const frozen = this.store.updateMessage(prevId, {
        content: turnState.content,
        status: 'completed',
        turnId: turnState.turnId,
        activities: prevActivities,
        tokenUsage: turnState.tokenUsage,
        durationMs: Date.now() - turnState.startedAt,
      });
      if (frozen) {
        this._broadcast('message:update', { ...frozen, silentSplit: true });
      }
    }

    const nodeCfg = this.config.nodes[turnState.nodeId];
    const nextMsg = this.store.appendMessage({
      channelId: turnState.channelId,
      authorId: turnState.authorId || `${turnState.provider === 'antigravity' ? 'agy' : 'codex'}-${turnState.nodeId}-${turnState.model}`,
      authorName:
        turnState.authorName ||
        `${turnState.provider === 'antigravity' ? 'Antigravity' : 'Codex'} · ${nodeCfg?.short || turnState.nodeId.toUpperCase()}`,
      authorKind: turnState.authorKind || (turnState.provider === 'antigravity' ? 'agy' : 'codex'),
      nodeId: turnState.nodeId,
      model: turnState.model,
      serviceTier: turnState.serviceTier || null,
      turnId: turnState.turnId,
      replyToId: steerMsg?.id || null,
      content: '',
      status: 'streaming',
      activities: [],
    });

    turnState.messageId = nextMsg.id;
    turnState.startedAt = Date.now();
    turnState.content = '';
    turnState.agentItemTexts = new Map();
    turnState.agentItemOrder = [];
    turnState.items = new Map();
    turnState.itemOrder = [];
    turnState.lastPersistAt = 0;

    this._broadcast('message:new', nextMsg);
    return nextMsg;
  }

  _findTurnByThread(nodeId, threadId) {
    if (!threadId) return null;
    const turnKey = this.threadToTurnKey.get(`${nodeId}:${threadId}`);
    if (!turnKey) return null;
    return this.activeTurns.get(turnKey) || null;
  }

  _upsertActivity(turnState, itemId, updater) {
    let act = turnState.items.get(itemId);
    if (!act) {
      act = { id: itemId, startedAt: Date.now() };
      turnState.items.set(itemId, act);
      turnState.itemOrder.push(itemId);
    }
    updater(act);
    return act;
  }

  _snapshotActivities(turnState) {
    return turnState.itemOrder.map((id) => turnState.items.get(id)).filter(Boolean);
  }

  _schedulePersist(turnState) {
    if (turnState.ephemeral || !turnState.messageId) return;
    const now = Date.now();
    if (now - turnState.lastPersistAt > 400) {
      turnState.lastPersistAt = now;
      this.store.updateMessage(turnState.messageId, {
        content: turnState.content,
        turnId: turnState.turnId,
        activities: this._snapshotActivities(turnState),
        tokenUsage: turnState.tokenUsage,
      });
      return;
    }
    if (!turnState.persistTimer) {
      turnState.persistTimer = setTimeout(() => {
        turnState.persistTimer = null;
        if (turnState.settled) return;
        turnState.lastPersistAt = Date.now();
        this.store.updateMessage(turnState.messageId, {
          content: turnState.content,
          turnId: turnState.turnId,
          activities: this._snapshotActivities(turnState),
          tokenUsage: turnState.tokenUsage,
        });
      }, 450);
    }
  }

  _finalizeTurn(turnState, status = 'completed', fallbackError = null, errorInfo = null) {
    if (turnState.settled) return;
    turnState.settled = true;
    turnState.cleanupListeners?.();
    if (turnState.persistTimer) {
      clearTimeout(turnState.persistTimer);
      turnState.persistTimer = null;
    }

    const durationMs = Date.now() - turnState.startedAt;
    const activities = this._snapshotActivities(turnState);
    const resolvedErr =
      errorInfo || (status === 'failed' || status === 'policy_blocked' ? classifyTurnError(fallbackError) : null);
    const finalStatus = resolvedErr?.category === 'policy_blocked' ? 'policy_blocked' : status;

    if (resolvedErr?.category === 'model_unsupported' && turnState.model) {
      if (turnState.provider === 'antigravity' || isAgyModelId(turnState.model)) {
        this.agyNodes.get(turnState.nodeId)?.markModelUnsupported(turnState.model);
      } else {
        this.nodes.get(turnState.nodeId)?.markModelUnsupported(turnState.model);
      }
    }

    let content = turnState.content || '';
    if (finalStatus === 'failed' || finalStatus === 'policy_blocked') {
      const callout = buildCheckpointCallout({
        errorInfo: resolvedErr,
        activities,
        hadPartial: Boolean(content.trim()),
      });
      content = content.trim() ? `${content.trimEnd()}\n\n${callout}` : callout;
    } else if (!content && fallbackError) {
      content = fallbackError;
    }

    // Detect stale WindowsApps MSIX binary missing codex-code-mode-host and auto-recycle remote app-server
    if (turnState.provider === 'codex' && turnState.nodeId) {
      const diagText = [
        fallbackError,
        content,
        ...(activities || []).map((a) => `${a.output || ''} ${a.summary || ''}`),
      ]
        .filter(Boolean)
        .join('\n');
      if (/failed to spawn code-mode host\b[\s\S]{0,400}host executable was not found/i.test(diagText)) {
        const lastAt = this._lastCodexAutoRestartAt.get(turnState.nodeId) || 0;
        if (Date.now() - lastAt > 120_000) {
          this._lastCodexAutoRestartAt.set(turnState.nodeId, Date.now());
          this.restartNodeCodex(turnState.nodeId).catch(() => {});
        }
      }
    }

    if (turnState.ephemeral) {
      this.activeTurns.delete(turnState.turnKey);
      const nKey = `${turnState.nodeId}:${turnState.threadId}`;
      this.threadToTurnKey.delete(nKey);
      this.threadToMeta.delete(nKey);
      turnState.resolveDone({
        timedOut: false,
        status: finalStatus,
        content,
        activities,
        durationMs,
        tokenUsage: turnState.tokenUsage,
        errorInfo: resolvedErr,
      });
      return;
    }

    const updated = this.store.updateMessage(turnState.messageId, {
      content,
      status: finalStatus,
      turnId: turnState.turnId,
      activities,
      tokenUsage: turnState.tokenUsage,
      durationMs,
    });
    this.activeTurns.delete(turnState.turnKey);

    this._broadcast('message:update', updated);
    this._emitChannelTyping(turnState.channelId, turnState.nodeId);
    if (finalStatus === 'policy_blocked' || finalStatus === 'interrupted' || (finalStatus === 'failed' && !resolvedErr?.retryable)) {
      if (turnState.isAutoDispatched && turnState.dispatchBatchId) {
        this._onDispatchedWorkerSettled(turnState, finalStatus, content);
      } else if (turnState.orchestratorRole || turnState.isAutoCallback) {
        this.stopOrchestratorLoop(turnState.channelId, { silent: true });
      }
      if (this.store.listQueue(turnState.channelId).length > 0) {
        this._pauseQueueWithReason(turnState.channelId, `이전 턴이 완료되지 않아(${finalStatus})`);
      }
      if (finalStatus === 'failed' || finalStatus === 'policy_blocked') {
        const errCh = this.store.getChannel(turnState.channelId);
        this._notifyEvent('error', {
          channelId: turnState.channelId,
          channelName: errCh?.name || '',
          title: `[#${errCh?.name || 'AgentCord'}] 오류 (${turnState.nodeId})`,
          message: fallbackError || content || `턴 실패 (${finalStatus})`,
          priority: 'high',
          tags: 'warning',
        });
      }
    } else if (finalStatus === 'completed') {
      this._scheduleQueueDrain(turnState.channelId, 260);
      let dispatchedOrNotified = false;
      if (turnState.isAutoDispatched && turnState.dispatchBatchId) {
        dispatchedOrNotified = true;
        this._onDispatchedWorkerSettled(turnState, finalStatus, content);
      } else {
        const latestChForDispatch = this.store.getChannel(turnState.channelId);
        const effectiveOrchAutoDispatch =
          Boolean(turnState.orchestratorRole?.autoDispatch) ||
          Boolean(
            latestChForDispatch?.orchestrator?.autoDispatch &&
              latestChForDispatch.orchestrator.nodeId === turnState.nodeId &&
              normalizeModelId(latestChForDispatch.orchestrator.model) === normalizeModelId(turnState.model)
          );
        if (effectiveOrchAutoDispatch && !turnState.isAutoDispatched && content.trim()) {
          dispatchedOrNotified = Boolean(this._scheduleOrchestratorAutoDispatch(turnState, content));
        }
      }
      if (!dispatchedOrNotified && content.trim()) {
        const repCh = this.store.getChannel(turnState.channelId);
        this._notifyEvent('reply', {
          channelId: turnState.channelId,
          channelName: repCh?.name || '',
          title: `[#${repCh?.name || 'AgentCord'}] 응답 완료 (${turnState.nodeId})`,
          message: content,
          priority: 'default',
          tags: 'speech_balloon',
        });
      }
    }
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(turnState.channelId)));
    this._scheduleUsageRefresh(1800, { force: true });

    turnState.resolveDone({
      timedOut: false,
      status: finalStatus,
      content,
      activities,
      durationMs,
      tokenUsage: turnState.tokenUsage,
      errorInfo: resolvedErr,
    });
  }

  stopOrchestratorLoop(channelId, { silent = false } = {}) {
    const loop = this.activeOrchestratorLoops.get(channelId);
    if (!loop) return false;
    loop.stopped = true;
    this.activeOrchestratorLoops.delete(channelId);
    if (!silent) {
      this.postNote({
        channelId,
        authorKind: 'system',
        authorName: 'System',
        message: `🧭 설계자 자율 실행을 중단했습니다 (Round ${loop.round}/${loop.maxRounds}).`,
      });
    }
    const ch = this.store.getChannel(channelId);
    if (ch) this._broadcast('channel:upsert', this._enrichChannel(ch));
    return true;
  }

  _scheduleOrchestratorAutoDispatch(turnState, content) {
    if (this._stopped) return;
    const ch = this.store.getChannel(turnState.channelId);
    if (!ch || ch.triggerMode !== 'mention' || !ch.orchestrator?.autoDispatch) return;

    const maxRounds = Math.min(Math.max(Math.trunc(Number(ch.orchestrator.maxDispatchRounds) || 1), 1), 30);
    const existingLoop = this.activeOrchestratorLoops.get(ch.id);
    const prevRound =
      turnState.isAutoCallback && existingLoop && !existingLoop.stopped && existingLoop.id === turnState.dispatchBatchId
        ? existingLoop.round
        : 0;

    // Explicit pause/completion markers stop the autonomous loop cleanly for the user
    const hasPauseMarker =
      hasStandaloneMarker(content, '<!-- HANDOFF -->') ||
      hasStandaloneMarker(content, '<!-- DONE -->') ||
      hasStandaloneMarker(content, GOAL_COMPLETE_MARKER) ||
      hasStandaloneMarker(content, GOAL_BLOCKED_MARKER);

    const mentions = this._parseMessageMentions(content, ch);
    let targetNodeIds = [];
    if (!hasPauseMarker) {
      if (mentions.hasAll) {
        const invited = (ch.participants || [])
          .map((p) => p.nodeId)
          .filter((nId) => nId !== turnState.nodeId && this.config.nodes?.[nId]?.enabled);
        targetNodeIds = invited.length
          ? invited
          : Object.values(this.config.nodes || {})
              .filter((n) => n.enabled && n.id !== turnState.nodeId)
              .map((n) => n.id);
      } else if (mentions.mentionedNodeIds.length > 0) {
        targetNodeIds = mentions.mentionedNodeIds.filter(
          (nId) => nId !== turnState.nodeId && this.config.nodes?.[nId]?.enabled
        );
      }
    }
    const uniqueNodes = [...new Set(targetNodeIds)];
    if (uniqueNodes.length === 0) {
      const isHandoff = hasStandaloneMarker(content, '<!-- HANDOFF -->') || hasStandaloneMarker(content, GOAL_BLOCKED_MARKER);
      const isDone = hasStandaloneMarker(content, '<!-- DONE -->') || hasStandaloneMarker(content, GOAL_COMPLETE_MARKER);
      if (existingLoop && prevRound > 0) {
        this.activeOrchestratorLoops.delete(ch.id);
        const pauseReason = isHandoff ? '사용자 확인(HANDOFF) 대기' : '작업 완료/일시정지';
        this.postNote({
          channelId: ch.id,
          authorKind: 'system',
          authorName: 'System',
          message: `🧭 설계자 자율 실행 ${pauseReason} (Round ${prevRound}/${maxRounds})`,
        });
        this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
      }
      if (isHandoff) {
        this._notifyEvent('handoff', {
          channelId: ch.id,
          channelName: ch.name,
          title: `[#${ch.name}] HANDOFF 확인 요청`,
          message: content,
          priority: 'urgent',
          tags: 'rotating_light,bell',
        });
        return true;
      }
      if (isDone || (existingLoop && prevRound > 0)) {
        this._notifyEvent('done', {
          channelId: ch.id,
          channelName: ch.name,
          title: `[#${ch.name}] 자율 실행 완료 (Round ${prevRound || 1}/${maxRounds})`,
          message: content,
          priority: 'high',
          tags: 'white_check_mark',
        });
        return true;
      }
      return false;
    }

    const nextRound = prevRound + 1;
    if (nextRound > maxRounds) {
      this.activeOrchestratorLoops.delete(ch.id);
      this.postNote({
        channelId: ch.id,
        authorKind: 'system',
        authorName: 'System',
        message: `🧭 설계자 자율 실행 최대 라운드(${maxRounds}/${maxRounds})에 도달해 일시정지했습니다.`,
      });
      this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));
      this._notifyEvent('done', {
        channelId: ch.id,
        channelName: ch.name,
        title: `[#${ch.name}] 최대 라운드 도달 (${maxRounds}/${maxRounds})`,
        message: content,
        priority: 'high',
        tags: 'checkered_flag',
      });
      return true;
    }

    const loop = {
      id: randomUUID(),
      round: nextRound,
      maxRounds,
      orchNodeId: turnState.nodeId,
      orchModel: turnState.model,
      phase: 'workers',
      pendingNodes: new Set(uniqueNodes),
      results: [],
      stopped: false,
      startedAt: existingLoop?.startedAt || Date.now(),
    };
    this.activeOrchestratorLoops.set(ch.id, loop);
    this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(ch.id)));

    const timer = setTimeout(() => {
      this._dispatchOrchestratorWorkers(ch.id, turnState, content, uniqueNodes, loop).catch(() => {});
    }, 150);
    timer.unref?.();
    return true;
  }

  _onDispatchedWorkerSettled(turnState, finalStatus, content) {
    const loop = this.activeOrchestratorLoops.get(turnState.channelId);
    if (!loop || loop.stopped || loop.id !== turnState.dispatchBatchId) return;
    if (!loop.pendingNodes.has(turnState.nodeId)) return;
    loop.pendingNodes.delete(turnState.nodeId);
    loop.results.push({
      nodeId: turnState.nodeId,
      model: turnState.model,
      status: finalStatus,
      preview: String(content || '').trim().slice(0, 600),
    });

    const ch = this.store.getChannel(turnState.channelId);
    if (loop.pendingNodes.size > 0) {
      if (ch) this._broadcast('channel:upsert', this._enrichChannel(ch));
      return;
    }

    if (loop.maxRounds <= 1) {
      this.activeOrchestratorLoops.delete(turnState.channelId);
      if (ch) this._broadcast('channel:upsert', this._enrichChannel(ch));
      return;
    }

    if (loop.round >= loop.maxRounds) {
      this.activeOrchestratorLoops.delete(turnState.channelId);
      this.postNote({
        channelId: turnState.channelId,
        authorKind: 'system',
        authorName: 'System',
        message: `🧭 설계자 자율 실행 최대 라운드(${loop.maxRounds}/${loop.maxRounds})에 도달해 일시정지했습니다.`,
      });
      const updatedCh = this.store.getChannel(turnState.channelId);
      if (updatedCh) this._broadcast('channel:upsert', this._enrichChannel(updatedCh));
      return;
    }

    loop.phase = 'orchestrator';
    if (ch) this._broadcast('channel:upsert', this._enrichChannel(ch));
    const timer = setTimeout(() => {
      this._callbackOrchestratorAfterWorkers(turnState.channelId, loop).catch(() => {});
    }, 450);
    timer.unref?.();
  }

  async _callbackOrchestratorAfterWorkers(channelId, loop) {
    if (this._stopped || loop.stopped) return;
    const active = this.activeOrchestratorLoops.get(channelId);
    if (!active || active.id !== loop.id) return;
    const freshCh = this.store.getChannel(channelId);
    if (!freshCh || !freshCh.orchestrator?.autoDispatch) {
      this.activeOrchestratorLoops.delete(channelId);
      return;
    }

    const orchNodeId = freshCh.orchestrator.nodeId;
    const orchModel = normalizeModelId(freshCh.orchestrator.model);
    const turnKey = this._turnKey(freshCh.id, orchModel, orchNodeId);
    if (this.activeTurns.has(turnKey)) return;

    const participantMap = new Map((freshCh.participants || []).map((p) => [p.nodeId, p]));
    const orchPart = participantMap.get(orchNodeId);
    const orchCwd = orchPart?.cwd || null;
    const orchEffort = freshCh.orchestrator.effort || orchPart?.effort || null;
    const lastMsg = this.store.listMessages(freshCh.id, { limit: 1 }).at(-1);
    const seenSeq = lastMsg?.seq || null;

    const resultSummary = loop.results
      .map((r) => `- @${r.nodeId} (${r.model}, status=${r.status}): ${r.preview.replace(/\s+/g, ' ').slice(0, 320)}`)
      .join('\n');
    const callbackPrompt =
      `[AUTO-CALLBACK Round ${loop.round}/${loop.maxRounds}]\n` +
      `All dispatched workers have finished:\n${resultSummary}\n\n` +
      `Review their full replies in channel history above, then:\n` +
      `- To continue autonomously, mention the next worker(s) with @<nodeId> (or @all).\n` +
      `- To pause for human intervention or finish, reply WITHOUT worker @mentions and put <!-- HANDOFF --> or <!-- DONE --> on its own line.`;

    try {
      if (isAgyModelId(orchModel)) {
        const agyClient = this.agyNodes.get(orchNodeId);
        if (!agyClient) throw new Error(`Unknown orchestrator node "${orchNodeId}"`);
        await agyClient.ensureReady();
        return await this._runSingleAgyTurn({
          ch: freshCh,
          agyClient,
          targetNodeId: orchNodeId,
          targetModel: orchModel,
          orchestratorRole: freshCh.orchestrator,
          isAutoDispatched: false,
          isAutoCallback: true,
          dispatchBatchId: loop.id,
          cwdOverride: orchCwd,
          effortOverride: orchEffort,
          message: callbackPrompt,
          batchId: null,
          wait: false,
          timeoutMs: 600_000,
          seenSeq,
        });
      }
      const nodeClient = this.nodes.get(orchNodeId);
      if (!nodeClient) throw new Error(`Unknown orchestrator node "${orchNodeId}"`);
      await nodeClient.ensureReady();
      return await this._runSingleCodexTurn({
        ch: freshCh,
        nodeClient,
        targetNodeId: orchNodeId,
        targetModel: orchModel,
        orchestratorRole: freshCh.orchestrator,
        isAutoDispatched: false,
        isAutoCallback: true,
        dispatchBatchId: loop.id,
        cwdOverride: orchCwd,
        effortOverride: orchEffort,
        message: callbackPrompt,
        batchId: null,
        wait: false,
        timeoutMs: 600_000,
        seenSeq,
      });
    } catch (err) {
      this.activeOrchestratorLoops.delete(channelId);
      this.postNote({
        channelId,
        authorKind: 'system',
        authorName: 'System',
        message: `⚠️ 설계자 자동 콜백 실패(Round ${loop.round}/${loop.maxRounds}): ${err.message}`,
      });
      this._broadcast('channel:upsert', this._enrichChannel(this.store.getChannel(channelId)));
    }
  }

  async _dispatchOrchestratorWorkers(channelId, orchTurnState, orchContent, targetNodeIds, loop = null) {
    if (this._stopped || loop?.stopped) return;
    const freshCh = this.store.getChannel(channelId);
    if (!freshCh) return;
    const participantMap = new Map((freshCh.participants || []).map((p) => [p.nodeId, p]));
    const batchId = targetNodeIds.length > 1 ? randomUUID() : null;
    const dispatchBatchId = loop?.id || null;
    const orchMsg = this.store.getMessage(orchTurnState.messageId);
    const seenSeq = orchMsg?.seq || null;
    const promptForWorkers = `[Orchestrator (${orchTurnState.authorName}) Dispatch]\n${orchContent}`;

    await Promise.allSettled(
      targetNodeIds.map(async (targetNodeId) => {
        const p = participantMap.get(targetNodeId);
        const targetModel = normalizeModelId(p?.model || freshCh.model || this.config.defaults.model);
        const targetCwd = p?.cwd || null;
        const targetEffort = p?.effort || null;
        const turnKey = this._turnKey(freshCh.id, targetModel, targetNodeId);
        if (this.activeTurns.has(turnKey)) {
          if (dispatchBatchId) {
            this._onDispatchedWorkerSettled(
              { channelId: freshCh.id, nodeId: targetNodeId, model: targetModel, isAutoDispatched: true, dispatchBatchId },
              'skipped_busy',
              'Worker already running another turn'
            );
          }
          return;
        }

        try {
          if (isAgyModelId(targetModel)) {
            const agyClient = this.agyNodes.get(targetNodeId);
            if (!agyClient) throw new Error(`Unknown node "${targetNodeId}"`);
            await agyClient.ensureReady();
            return await this._runSingleAgyTurn({
              ch: freshCh,
              agyClient,
              targetNodeId,
              targetModel,
              orchestratorRole: null,
              isAutoDispatched: true,
              dispatchBatchId,
              cwdOverride: targetCwd,
              message: promptForWorkers,
              batchId,
              wait: false,
              timeoutMs: 600_000,
              effortOverride: targetEffort,
              seenSeq,
            });
          }
          const nodeClient = this.nodes.get(targetNodeId);
          if (!nodeClient) throw new Error(`Unknown node "${targetNodeId}"`);
          await nodeClient.ensureReady();
          return await this._runSingleCodexTurn({
            ch: freshCh,
            nodeClient,
            targetNodeId,
            targetModel,
            orchestratorRole: null,
            isAutoDispatched: true,
            dispatchBatchId,
            cwdOverride: targetCwd,
            message: promptForWorkers,
            batchId,
            wait: false,
            timeoutMs: 600_000,
            effortOverride: targetEffort,
            seenSeq,
          });
        } catch (err) {
          if (dispatchBatchId) {
            this._onDispatchedWorkerSettled(
              { channelId: freshCh.id, nodeId: targetNodeId, model: targetModel, isAutoDispatched: true, dispatchBatchId },
              'failed',
              err?.message || 'Dispatch failed'
            );
          }
        }
      })
    );
  }

  _handleCodexNotification({ nodeId, method, params }) {
    if (method === 'account/rateLimits/updated') {
      const existingCodex = this.usageCache.providers?.codex || null;
      const pushed = normalizeCodexRateLimits(
        params,
        existingCodex
          ? {
              account: {
                email: existingCodex.email,
                planType: existingCodex.planType,
              },
              resetCredits: existingCodex.resetCredits,
            }
          : null,
        nodeId
      );
      if (pushed?.available && this.usageCache.providers) {
        this.usageCache = {
          fetchedAt: Date.now(),
          providers: {
            ...this.usageCache.providers,
            codex: {
              ...pushed,
              email: pushed.email || existingCodex?.email || null,
              planType: pushed.planType || existingCodex?.planType || null,
              resetCredits: pushed.resetCredits || existingCodex?.resetCredits || 0,
            },
          },
        };
        if (!this._stopped) {
          this._broadcast('usage:update', {
            fetchedAt: this.usageCache.fetchedAt,
            range: 'today',
            providers: this.usageCache.providers,
            local: this.store.getUsageStats({ range: 'today' }),
          });
        }
      }
      this._scheduleUsageRefresh(1200, { force: true });
      return;
    }
    const threadId = params?.threadId || params?.thread?.id;
    const turnState = this._findTurnByThread(nodeId, threadId);
    if (!turnState) return;

    switch (method) {
      case 'turn/started': {
        if (params?.turn?.id) {
          turnState.turnId = params.turn.id;
          this._schedulePersist(turnState);
        }
        break;
      }

      case 'item/started': {
        const item = params?.item;
        if (!item?.id) break;
        if (item.type === 'commandExecution') {
          const act = this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'command';
            a.command = item.command || '';
            a.cwd = item.cwd || '';
            a.status = item.status || 'inProgress';
            a.output = item.aggregatedOutput || '';
          });
          turnState.phase = `명령 실행: ${(act.command || '').slice(0, 60)}`;
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'fileChange') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'fileChange';
            a.changes = normalizeFileChanges(item.changes);
            a.status = item.status || 'inProgress';
            a.output = '';
          });
          turnState.phase = '파일 수정 중...';
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'reasoning') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'reasoning';
            a.summary = Array.isArray(item.summary) ? item.summary.join('\n') : '';
            a.status = 'inProgress';
          });
          turnState.phase = '추론 중...';
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'tool';
            a.tool = item.server ? `${item.server}/${item.tool}` : item.tool || 'tool';
            a.status = item.status || 'inProgress';
          });
          turnState.phase = `툴 실행: ${item.tool || 'tool'}`;
          this._emitLiveUpdate(turnState);
        }
        break;
      }

      case 'item/agentMessage/delta': {
        const delta = params?.delta || '';
        if (!delta) break;
        this._appendAgentItemDelta(turnState, params?.itemId, delta);
        turnState.phase = '답변 작성 중...';
        if (!turnState.ephemeral) {
          this._broadcast('message:delta', {
            channelId: turnState.channelId,
            messageId: turnState.messageId,
            model: turnState.model,
            delta,
            content: turnState.content,
          });
          this._schedulePersist(turnState);
        }
        break;
      }

      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const itemId = params?.itemId || 'reasoning-live';
        const delta = params?.delta || '';
        if (!delta) break;
        this._upsertActivity(turnState, itemId, (a) => {
          a.kind = 'reasoning';
          a.status = a.status || 'inProgress';
          a.summary = ((a.summary || '') + delta).slice(-6000);
        });
        turnState.phase = '추론 중...';
        this._emitLiveUpdate(turnState);
        break;
      }

      case 'item/commandExecution/outputDelta': {
        const itemId = params?.itemId;
        const delta = params?.delta || '';
        if (!itemId || !delta) break;
        this._upsertActivity(turnState, itemId, (a) => {
          a.kind = 'command';
          a.output = ((a.output || '') + delta).slice(-12_000);
        });
        this._emitLiveUpdate(turnState);
        break;
      }

      case 'item/fileChange/outputDelta': {
        const itemId = params?.itemId;
        const delta = params?.delta || '';
        if (!itemId || !delta) break;
        this._upsertActivity(turnState, itemId, (a) => {
          a.kind = 'fileChange';
          a.output = ((a.output || '') + delta).slice(-8000);
        });
        this._emitLiveUpdate(turnState);
        break;
      }

      case 'item/completed': {
        const item = params?.item;
        if (!item?.id) break;
        if (item.type === 'agentMessage' && typeof item.text === 'string') {
          this._setAgentItemCompleted(turnState, item.id, item.text);
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'commandExecution') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'command';
            a.command = item.command || a.command || '';
            a.cwd = item.cwd || a.cwd || '';
            a.status = item.status || 'completed';
            a.exitCode = item.exitCode ?? null;
            a.durationMs = item.durationMs ?? null;
            if (item.aggregatedOutput) a.output = item.aggregatedOutput.slice(-12_000);
          });
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'fileChange') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'fileChange';
            const normalized = normalizeFileChanges(item.changes);
            a.changes = normalized.length ? normalized : a.changes || [];
            a.status = item.status || 'completed';
          });
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'reasoning') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'reasoning';
            if (Array.isArray(item.summary) && item.summary.length > 0) {
              a.summary = item.summary.join('\n');
            }
            a.status = 'completed';
          });
          this._emitLiveUpdate(turnState);
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          this._upsertActivity(turnState, item.id, (a) => {
            a.kind = 'tool';
            a.status = item.status || 'completed';
            a.durationMs = item.durationMs ?? null;
          });
          this._emitLiveUpdate(turnState);
        }
        break;
      }

      case 'thread/tokenUsage/updated': {
        if (params?.tokenUsage) {
          const rawUsage = params.tokenUsage;
          const curTotal = rawUsage.total ? normalizeTokenBucket(rawUsage.total, { isAgy: false }) : null;
          const turnDelta = curTotal ? computeTokenDelta(curTotal, turnState.tokenBaseline) : null;
          turnState.tokenUsage = {
            ...rawUsage,
            threadId: turnState.threadId || null,
            ...(turnDelta ? { turn: turnDelta } : {}),
          };
          this._emitLiveUpdate(turnState);
        }
        break;
      }

      case 'turn/completed': {
        const status = params?.turn?.status || 'completed';
        const turnError = params?.turn?.error || null;
        const errMsg = turnError?.message || null;
        const errInfo = turnError ? classifyTurnError(turnError) : null;
        this._finalizeTurn(
          turnState,
          status === 'interrupted' ? 'interrupted' : status === 'failed' ? 'failed' : 'completed',
          errMsg,
          errInfo
        );
        break;
      }

      case 'error': {
        const errObj = params?.error || params;
        const msg = errObj?.message || 'Codex error';
        if (params?.willRetry === false) {
          this._finalizeTurn(turnState, 'failed', msg, classifyTurnError(errObj));
        }
        break;
      }
    }
  }

  _emitLiveUpdate(turnState) {
    if (turnState.ephemeral) return;
    const activities = this._snapshotActivities(turnState);
    this._broadcast('message:live', {
      channelId: turnState.channelId,
      messageId: turnState.messageId,
      model: turnState.model,
      content: turnState.content,
      activities,
      tokenUsage: turnState.tokenUsage,
      phase: turnState.phase,
    });
    this._emitChannelTyping(turnState.channelId, turnState.nodeId);
    this._schedulePersist(turnState);
  }

  _handleCodexServerRequest({ nodeId, id: rpcId, method, params }) {
    const approvalId = randomUUID();
    const threadId = params?.threadId || null;
    const meta = threadId ? this.threadToMeta.get(`${nodeId}:${threadId}`) : null;
    const channelId = meta?.channelId || null;
    const model = meta?.model || null;

    const supportedApprovals = new Set([
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'applyPatchApproval',
      'execCommandApproval',
    ]);

    if (!supportedApprovals.has(method)) {
      const nodeClient = this.nodes.get(nodeId);
      nodeClient?.respond(rpcId, null, {
        code: -32601,
        message: `AgentCord does not handle server request "${method}"`,
      });
      return;
    }

    const entry = {
      id: approvalId,
      nodeId,
      channelId,
      model,
      rpcId,
      method,
      command: params?.command || null,
      cwd: params?.cwd || null,
      reason: params?.reason || null,
      grantRoot: params?.grantRoot || null,
      kind:
        method.includes('fileChange') || method === 'applyPatchApproval'
          ? 'fileChange'
          : method.includes('permissions')
            ? 'permissions'
            : 'command',
      createdAt: Date.now(),
    };

    this.pendingApprovals.set(approvalId, entry);
    this._broadcast('approval:new', this._publicApproval(entry));

    if (channelId && model) {
      const active = this.activeTurns.get(this._turnKey(channelId, model, nodeId));
      if (active) {
        active.phase = '승인 대기 중...';
        this._emitLiveUpdate(active);
      }
    }
  }

  _publicApproval(entry) {
    return {
      id: entry.id,
      nodeId: entry.nodeId,
      channelId: entry.channelId,
      model: entry.model,
      method: entry.method,
      kind: entry.kind,
      command: entry.command,
      cwd: entry.cwd,
      reason: entry.reason,
      grantRoot: entry.grantRoot,
      createdAt: entry.createdAt,
    };
  }

  resolveApproval({ approvalId, decision = 'accept', resolvedBy = 'Owner' }) {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) throw new Error(`Pending approval not found: ${approvalId}`);
    const nodeClient = this.nodes.get(entry.nodeId);
    if (!nodeClient) throw new Error(`Node not found: ${entry.nodeId}`);

    const validDecision = ['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision)
      ? decision
      : 'decline';

    if (entry.method === 'item/permissions/requestApproval') {
      nodeClient.respond(entry.rpcId, {
        decision: validDecision === 'decline' || validDecision === 'cancel' ? 'decline' : 'accept',
      });
    } else {
      nodeClient.respond(entry.rpcId, { decision: validDecision });
    }

    this.pendingApprovals.delete(approvalId);
    this._broadcast('approval:resolved', {
      id: approvalId,
      channelId: entry.channelId,
      model: entry.model,
      decision: validDecision,
      resolvedBy,
    });

    if (entry.channelId) {
      this.postNote({
        channelId: entry.channelId,
        authorKind: 'system',
        authorName: 'System',
        message: `${resolvedBy}님이 ${entry.model ? `\`${entry.model}\`의 ` : ''}${entry.kind === 'fileChange' ? '파일 변경' : '명령 실행'}${entry.command ? ` (\`${entry.command}\`)` : ''} 요청을 **${validDecision}** 처리했습니다.`,
      });
    }
    return { ok: true, id: approvalId, decision: validDecision };
  }
}
