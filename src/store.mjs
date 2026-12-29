import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, DEFAULT_AGY_MODEL, DEFAULT_CODEX_MODEL, ensureDataDir } from './config.mjs';

function slugify(name) {
  const cleaned = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9가-힣_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || `room-${randomUUID().slice(0, 6)}`;
}

export function normalizeModels(models, fallbackModel = DEFAULT_CODEX_MODEL) {
  const raw = Array.isArray(models) ? models : models ? [models] : [];
  const deduped = [];
  const seen = new Set();
  for (const m of raw) {
    const clean = String(m || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      deduped.push(clean);
    }
  }
  if (deduped.length === 0) {
    deduped.push(String(fallbackModel || DEFAULT_CODEX_MODEL).trim() || DEFAULT_CODEX_MODEL);
  }
  return deduped;
}

export function normalizeTokenBucket(raw, { isAgy = false } = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      totalTokens: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      effectiveTokens: 0,
    };
  }
  const rawTotal = Math.max(0, Number(raw.totalTokens ?? raw.total_tokens ?? 0) || 0);
  const rawInput = Math.max(0, Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0);
  const output = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
  const cached = Math.max(
    0,
    Number(
      raw.cachedTokens ??
        raw.cachedInputTokens ??
        raw.cacheReadTokens ??
        raw.cache_read_tokens ??
        0
    ) || 0
  );
  const reasoning = Math.max(
    0,
    Number(
      raw.reasoningTokens ??
        raw.reasoningOutputTokens ??
        raw.thinkingTokens ??
        raw.thinking_tokens ??
        0
    ) || 0
  );

  // Antigravity CLI reports cache_read_tokens separately from input_tokens/total_tokens,
  // whereas Codex includes cachedInputTokens inside inputTokens/totalTokens.
  // Normalize both into a single cache-inclusive accounting model so cross-provider totals
  // and cache-hit rates are always mathematically consistent (cached <= input <= total).
  const isCacheExclusive =
    raw.cacheExclusive === true ||
    (isAgy && raw.cacheExclusive !== false && cached > 0 && rawTotal <= rawInput + output + 16);

  const input = isCacheExclusive ? rawInput + cached : Math.max(rawInput, cached);
  const uncachedInput = isCacheExclusive ? rawInput : Math.max(0, input - cached);
  const total = isCacheExclusive ? input + output : Math.max(rawTotal, input + output);
  const effective = uncachedInput + output;

  return {
    totalTokens: total,
    inputTokens: input,
    uncachedInputTokens: uncachedInput,
    outputTokens: output,
    cachedTokens: cached,
    reasoningTokens: reasoning,
    effectiveTokens: effective,
    cacheExclusive: false,
  };
}

export function computeTokenDelta(cur, prev) {
  if (!cur) return normalizeTokenBucket(null);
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

export function normalizeServiceTier(value, fallback = 'default') {
  if (value === true) return 'fast';
  if (value === false) return 'default';
  if (value == null || value === '') return fallback === 'fast' ? 'fast' : 'default';
  const clean = String(value).trim().toLowerCase();
  if (['fast', 'priority', 'on', 'true', '1'].includes(clean)) return 'fast';
  if (['default', 'standard', 'normal', 'off', 'false', '0'].includes(clean)) return 'default';
  return fallback === 'fast' ? 'fast' : 'default';
}

export function normalizeTriggerMode(value, fallback = 'always') {
  if (value == null || value === '') return fallback === 'mention' ? 'mention' : 'always';
  const clean = String(value).trim().toLowerCase();
  if (clean === 'mention' || clean === 'mentions' || clean === 'group') return 'mention';
  if (clean === 'always' || clean === 'default') return 'always';
  return fallback === 'mention' ? 'mention' : 'always';
}

export function normalizeOrchestrator(value) {
  if (value === null || value === undefined || value === '' || value === false) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const nodeId = String(value.nodeId || value.node || '').trim();
  const model = String(value.model || '').trim();
  if (!nodeId || !model) return null;
  const out = {
    nodeId,
    model,
  };
  if (value.effort !== undefined && value.effort !== null) {
    const effort = String(value.effort).trim().toLowerCase();
    if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(effort)) out.effort = effort;
  }
  if (value.label !== undefined && value.label !== null) {
    const label = String(value.label).trim().slice(0, 64);
    if (label) out.label = label;
  }
  if (value.instructions !== undefined && value.instructions !== null) {
    const instructions = String(value.instructions).trim().slice(0, 4000);
    if (instructions) out.instructions = instructions;
  }
  if (value.autoRoute !== undefined) {
    out.autoRoute = Boolean(value.autoRoute);
  }
  if (value.autoDispatch !== undefined) {
    out.autoDispatch = Boolean(value.autoDispatch);
  }
  if (value.maxDispatchRounds !== undefined && value.maxDispatchRounds !== null && value.maxDispatchRounds !== '') {
    const n = Math.trunc(Number(value.maxDispatchRounds));
    if (Number.isFinite(n) && n >= 1) {
      out.maxDispatchRounds = Math.min(n, 30);
    }
  }
  return out;
}

export function normalizeParticipants(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const nodeId = String(item.nodeId || '').trim();
    if (!nodeId || seen.has(nodeId)) continue;
    seen.add(nodeId);
    const entry = { nodeId };
    if (item.model !== undefined && item.model !== null && String(item.model).trim()) {
      entry.model = String(item.model).trim();
    }
    if (item.effort !== undefined && item.effort !== null) {
      const effort = String(item.effort).trim().toLowerCase();
      if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(effort)) entry.effort = effort;
    }
    if (item.cwd !== undefined && item.cwd !== null && String(item.cwd).trim()) {
      entry.cwd = String(item.cwd).trim();
    }
    if (Number.isFinite(Number(item.addedAt)) && Number(item.addedAt) > 0) {
      entry.addedAt = Math.trunc(Number(item.addedAt));
    }
    out.push(entry);
  }
  return out;
}

export class CordStore {
  constructor(dbPath = DB_PATH) {
    ensureDataDir();
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        node_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]',
        model_threads_json TEXT NOT NULL DEFAULT '{}',
        effort TEXT NOT NULL,
        service_tier TEXT NOT NULL DEFAULT 'default',
        sandbox TEXT NOT NULL,
        approval_policy TEXT NOT NULL,
        thread_id TEXT,
        topic TEXT DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        node_id TEXT,
        model TEXT,
        service_tier TEXT,
        batch_id TEXT,
        turn_id TEXT,
        reply_to_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        reactions_json TEXT NOT NULL DEFAULT '{}',
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'completed',
        activities_json TEXT NOT NULL DEFAULT '[]',
        token_usage_json TEXT,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel_id, seq);
      CREATE INDEX IF NOT EXISTS idx_channels_updated ON channels(archived, updated_at DESC);

      CREATE TABLE IF NOT EXISTS channel_queue (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        message TEXT NOT NULL,
        reply_to_id TEXT,
        models_json TEXT NOT NULL DEFAULT '[]',
        ephemeral_models INTEGER NOT NULL DEFAULT 0,
        mode TEXT,
        max_rounds INTEGER,
        skill TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_channel_queue_channel_pos ON channel_queue(channel_id, position, created_at);

      CREATE TABLE IF NOT EXISTS channel_invites (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
        scope TEXT NOT NULL DEFAULT 'channel',
        role TEXT NOT NULL DEFAULT 'member',
        label TEXT NOT NULL DEFAULT '',
        default_author_name TEXT NOT NULL DEFAULT '',
        expires_at INTEGER,
        max_uses INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_channel_invites_code ON channel_invites(code);
      CREATE INDEX IF NOT EXISTS idx_channel_invites_channel ON channel_invites(channel_id);
    `);

    // Safe forward migrations for existing cord.db files
    this._ensureColumn('channels', 'models_json', "TEXT NOT NULL DEFAULT '[]'");
    this._ensureColumn('channels', 'model_threads_json', "TEXT NOT NULL DEFAULT '{}'");
    this._ensureColumn('channels', 'service_tier', "TEXT NOT NULL DEFAULT 'default'");
    this._ensureColumn('channels', 'auto_goal', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('channels', 'group_sync', 'INTEGER NOT NULL DEFAULT 1');
    this._ensureColumn('channels', 'model_seen_seq_json', "TEXT NOT NULL DEFAULT '{}'");
    this._ensureColumn('channels', 'pending_handoffs_json', "TEXT NOT NULL DEFAULT '[]'");
    this._ensureColumn('channels', 'trigger_mode', "TEXT NOT NULL DEFAULT 'always'");
    this._ensureColumn('channels', 'orchestrator_json', 'TEXT');
    this._ensureColumn('channels', 'participants_json', "TEXT NOT NULL DEFAULT '[]'");
    this._ensureColumn('messages', 'model', 'TEXT');
    this._ensureColumn('messages', 'service_tier', 'TEXT');
    this._ensureColumn('messages', 'batch_id', 'TEXT');
    this._ensureColumn('messages', 'reply_to_id', 'TEXT');
    this._ensureColumn('messages', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('messages', 'reactions_json', "TEXT NOT NULL DEFAULT '{}'");

    // Backfill models_json & model_threads_json from legacy single-model columns
    const rows = this.db.prepare('SELECT id, model, models_json, thread_id, model_threads_json FROM channels').all();
    for (const r of rows) {
      let models = [];
      try {
        models = JSON.parse(r.models_json || '[]');
      } catch {
        models = [];
      }
      let threads = {};
      try {
        threads = JSON.parse(r.model_threads_json || '{}');
      } catch {
        threads = {};
      }
      let dirty = false;
      if (!Array.isArray(models) || models.length === 0) {
        models = normalizeModels(r.model);
        dirty = true;
      }
      if (r.thread_id && r.model && !threads[r.model]) {
        threads[r.model] = r.thread_id;
        dirty = true;
      }
      if (dirty) {
        this.db
          .prepare('UPDATE channels SET models_json = ?, model_threads_json = ? WHERE id = ?')
          .run(JSON.stringify(models), JSON.stringify(threads), r.id);
      }
    }
  }

  _ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  recoverStaleStreamingMessages() {
    const res = this.db
      .prepare(
        `
        UPDATE messages
        SET status = 'interrupted',
            content = CASE
              WHEN content = '' THEN '(허브 재시작으로 이전 스트리밍 턴이 중단되었습니다)'
              ELSE content || char(10) || char(10) || '*(허브 재시작으로 중단됨)*'
            END,
            updated_at = ?
        WHERE status = 'streaming'
      `
      )
      .run(Date.now());
    return res.changes || 0;
  }

  close() {
    this.db.close();
  }

  _hydrateChannel(row) {
    if (!row) return null;
    let models = [];
    try {
      models = JSON.parse(row.models_json || '[]');
    } catch {
      models = [];
    }
    models = normalizeModels(models, row.model);

    let modelThreads = {};
    try {
      modelThreads = JSON.parse(row.model_threads_json || '{}') || {};
    } catch {
      modelThreads = {};
    }
    if (row.thread_id && row.model && !modelThreads[row.model]) {
      modelThreads[row.model] = row.thread_id;
    }

    let pendingHandoffs = [];
    try {
      const parsed = JSON.parse(row.pending_handoffs_json || '[]');
      if (Array.isArray(parsed)) pendingHandoffs = parsed;
    } catch {
      pendingHandoffs = [];
    }

    let modelSeenSeq = {};
    try {
      const parsed = JSON.parse(row.model_seen_seq_json || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) modelSeenSeq = parsed;
    } catch {
      modelSeenSeq = {};
    }

    let orchestrator = null;
    if (row.orchestrator_json) {
      try {
        orchestrator = normalizeOrchestrator(JSON.parse(row.orchestrator_json));
      } catch {
        orchestrator = null;
      }
    }

    let participants = [];
    if (row.participants_json) {
      try {
        participants = normalizeParticipants(JSON.parse(row.participants_json));
      } catch {
        participants = [];
      }
    }

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      nodeId: row.node_id,
      cwd: row.cwd,
      model: models[0],
      models,
      modelThreads,
      modelSeenSeq,
      effort: row.effort,
      serviceTier: normalizeServiceTier(row.service_tier),
      autoGoal: Boolean(row.auto_goal),
      groupSync: row.group_sync !== 0,
      triggerMode: normalizeTriggerMode(row.trigger_mode),
      orchestrator,
      participants,
      pendingHandoffs,
      sandbox: row.sandbox,
      approvalPolicy: row.approval_policy,
      threadId: modelThreads[models[0]] || row.thread_id || null,
      topic: row.topic || '',
      archived: Boolean(row.archived),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: row.message_count ?? undefined,
      lastMessagePreview: row.last_preview ?? undefined,
      lastAuthorKind: row.last_author_kind ?? undefined,
    };
  }

  _hydrateMessage(row, resolveReply = true) {
    if (!row) return null;
    let activities = [];
    let tokenUsage = null;
    let reactions = {};
    try {
      activities = JSON.parse(row.activities_json || '[]');
    } catch {
      activities = [];
    }
    if (row.token_usage_json) {
      try {
        tokenUsage = JSON.parse(row.token_usage_json);
      } catch {
        tokenUsage = null;
      }
    }
    if (row.reactions_json) {
      try {
        reactions = JSON.parse(row.reactions_json) || {};
      } catch {
        reactions = {};
      }
    }
    let replyTo = null;
    if (resolveReply && row.reply_to_id) {
      const ref = this.db
        .prepare('SELECT id, author_name, author_kind, model, content FROM messages WHERE id = ? LIMIT 1')
        .get(row.reply_to_id);
      if (ref) {
        replyTo = {
          id: ref.id,
          authorName: ref.author_name,
          authorKind: ref.author_kind,
          model: ref.model || null,
          snippet: String(ref.content || '').replace(/\s+/g, ' ').trim().slice(0, 110),
        };
      }
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      seq: row.seq,
      authorId: row.author_id,
      authorName: row.author_name,
      authorKind: row.author_kind,
      nodeId: row.node_id || null,
      model: row.model || null,
      serviceTier: row.service_tier ? normalizeServiceTier(row.service_tier) : null,
      batchId: row.batch_id || null,
      turnId: row.turn_id || null,
      replyToId: row.reply_to_id || null,
      replyTo,
      pinned: Boolean(row.pinned),
      reactions,
      content: row.content || '',
      status: row.status,
      activities,
      tokenUsage,
      durationMs: row.duration_ms ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listChannels({ includeArchived = false, nodeId = null } = {}) {
    const clauses = [];
    const params = [];
    if (!includeArchived) clauses.push('c.archived = 0');
    if (nodeId) {
      clauses.push('c.node_id = ?');
      params.push(nodeId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `
        SELECT
          c.*,
          (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id) AS message_count,
          (SELECT substr(m.content, 1, 140) FROM messages m WHERE m.channel_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_preview,
          (SELECT m.author_kind FROM messages m WHERE m.channel_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_author_kind
        FROM channels c
        ${where}
        ORDER BY c.updated_at DESC
      `
      )
      .all(...params);
    return rows.map((r) => this._hydrateChannel(r));
  }

  getChannel(idOrSlug) {
    if (!idOrSlug) return null;
    const row = this.db
      .prepare('SELECT * FROM channels WHERE id = ? OR slug = ? LIMIT 1')
      .get(idOrSlug, slugify(idOrSlug));
    if (row) return this._hydrateChannel(row);
    const exactSlug = this.db
      .prepare('SELECT * FROM channels WHERE slug = ? LIMIT 1')
      .get(idOrSlug);
    return this._hydrateChannel(exactSlug);
  }

  createChannel({
    name,
    slug,
    nodeId,
    cwd,
    model,
    models,
    effort,
    serviceTier = 'default',
    autoGoal = false,
    groupSync = true,
    triggerMode = 'always',
    orchestrator = null,
    participants = [],
    sandbox,
    approvalPolicy,
    topic = '',
  }) {
    const now = Date.now();
    const id = randomUUID();
    const baseSlug = slugify(slug || name);
    let finalSlug = baseSlug;
    let suffix = 2;
    while (this.db.prepare('SELECT 1 FROM channels WHERE slug = ?').get(finalSlug)) {
      finalSlug = `${baseSlug}-${suffix++}`;
    }
    const displayName = (name || finalSlug).trim();
    const normalizedModels = normalizeModels(models?.length ? models : model);
    const primaryModel = normalizedModels[0];
    const normalizedTier = normalizeServiceTier(serviceTier);
    const normalizedTrigger = normalizeTriggerMode(triggerMode);
    const normalizedOrch = normalizeOrchestrator(orchestrator);
    const normalizedParticipants = normalizeParticipants(participants);
    this.db
      .prepare(
        `
        INSERT INTO channels (
          id, slug, name, node_id, cwd, model, models_json, model_threads_json, model_seen_seq_json, effort, service_tier, auto_goal, group_sync, trigger_mode, orchestrator_json, participants_json, sandbox, approval_policy, thread_id, topic, archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)
      `
      )
      .run(
        id,
        finalSlug,
        displayName,
        nodeId,
        cwd,
        primaryModel,
        JSON.stringify(normalizedModels),
        effort,
        normalizedTier,
        autoGoal ? 1 : 0,
        groupSync === false ? 0 : 1,
        normalizedTrigger,
        normalizedOrch ? JSON.stringify(normalizedOrch) : null,
        JSON.stringify(normalizedParticipants),
        sandbox,
        approvalPolicy,
        topic,
        now,
        now
      );
    return this.getChannel(id);
  }

  updateChannel(id, patch) {
    const current = this.getChannel(id);
    if (!current) return null;

    let nextModels = current.models;
    if (patch.models !== undefined) {
      nextModels = normalizeModels(patch.models, patch.model || current.model);
    } else if (patch.model !== undefined) {
      const m = String(patch.model || '').trim();
      if (m) {
        if (current.models.length <= 1) nextModels = [m];
        else nextModels = normalizeModels([m, ...current.models.filter((x) => x !== m)]);
      }
    }
    const primaryModel = nextModels[0];

    let nextModelThreads = { ...(current.modelThreads || {}) };
    if (patch.modelThreads !== undefined) {
      nextModelThreads = { ...(patch.modelThreads || {}) };
    }
    if (patch.threadId !== undefined) {
      if (patch.threadId === null) {
        delete nextModelThreads[primaryModel];
      } else {
        nextModelThreads[primaryModel] = patch.threadId;
      }
    }
    const primaryThreadId = nextModelThreads[primaryModel] || null;
    const nextModelSeenSeq =
      patch.modelSeenSeq !== undefined ? { ...(patch.modelSeenSeq || {}) } : { ...(current.modelSeenSeq || {}) };

    const nextOrchestrator =
      patch.orchestrator !== undefined ? normalizeOrchestrator(patch.orchestrator) : current.orchestrator;
    const nextParticipants =
      patch.participants !== undefined ? normalizeParticipants(patch.participants) : current.participants || [];

    const next = {
      name: patch.name !== undefined ? String(patch.name).trim() || current.name : current.name,
      nodeId: patch.nodeId !== undefined ? patch.nodeId : current.nodeId,
      cwd: patch.cwd !== undefined ? patch.cwd : current.cwd,
      model: primaryModel,
      modelsJson: JSON.stringify(nextModels),
      modelThreadsJson: JSON.stringify(nextModelThreads),
      modelSeenSeqJson: JSON.stringify(nextModelSeenSeq),
      effort: patch.effort !== undefined ? patch.effort : current.effort,
      serviceTier:
        patch.serviceTier !== undefined
          ? normalizeServiceTier(patch.serviceTier, current.serviceTier)
          : patch.fast !== undefined
            ? normalizeServiceTier(patch.fast, current.serviceTier)
            : current.serviceTier,
      autoGoal: patch.autoGoal !== undefined ? (patch.autoGoal ? 1 : 0) : current.autoGoal ? 1 : 0,
      groupSync: patch.groupSync !== undefined ? (patch.groupSync ? 1 : 0) : current.groupSync ? 1 : 0,
      triggerMode:
        patch.triggerMode !== undefined
          ? normalizeTriggerMode(patch.triggerMode, current.triggerMode)
          : current.triggerMode,
      orchestratorJson: nextOrchestrator ? JSON.stringify(nextOrchestrator) : null,
      participantsJson: JSON.stringify(nextParticipants),
      sandbox: patch.sandbox !== undefined ? patch.sandbox : current.sandbox,
      approvalPolicy: patch.approvalPolicy !== undefined ? patch.approvalPolicy : current.approvalPolicy,
      threadId: primaryThreadId,
      topic: patch.topic !== undefined ? patch.topic : current.topic,
      archived: patch.archived !== undefined ? (patch.archived ? 1 : 0) : current.archived ? 1 : 0,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `
        UPDATE channels
        SET name = ?, node_id = ?, cwd = ?, model = ?, models_json = ?, model_threads_json = ?, model_seen_seq_json = ?,
            effort = ?, service_tier = ?, auto_goal = ?, group_sync = ?, trigger_mode = ?, orchestrator_json = ?, participants_json = ?, sandbox = ?, approval_policy = ?, thread_id = ?, topic = ?, archived = ?, updated_at = ?
        WHERE id = ?
      `
      )
      .run(
        next.name,
        next.nodeId,
        next.cwd,
        next.model,
        next.modelsJson,
        next.modelThreadsJson,
        next.modelSeenSeqJson,
        next.effort,
        next.serviceTier,
        next.autoGoal,
        next.groupSync,
        next.triggerMode,
        next.orchestratorJson,
        next.participantsJson,
        next.sandbox,
        next.approvalPolicy,
        next.threadId,
        next.topic,
        next.archived,
        next.updatedAt,
        current.id
      );
    return this.getChannel(current.id);
  }

  setChannelModelThread(channelId, model, threadId) {
    const ch = this.getChannel(channelId);
    if (!ch) return null;
    const threads = { ...(ch.modelThreads || {}) };
    if (threadId) threads[model] = threadId;
    else delete threads[model];
    return this.updateChannel(ch.id, { modelThreads: threads });
  }

  setChannelModelSeenSeq(channelId, model, seq) {
    if (!model) return null;
    const ch = this.getChannel(channelId);
    if (!ch) return null;
    const map = { ...(ch.modelSeenSeq || {}) };
    if (seq == null) delete map[model];
    else map[model] = Math.max(Number(map[model] || 0), Number(seq) || 0);
    this.db
      .prepare('UPDATE channels SET model_seen_seq_json = ? WHERE id = ?')
      .run(JSON.stringify(map), ch.id);
    return map;
  }

  addPendingHandoff(channelId, entry) {
    const ch = this.getChannel(channelId);
    if (!ch) return null;
    const existing = Array.isArray(ch.pendingHandoffs) ? ch.pendingHandoffs : [];
    const nextItem = {
      id: entry.id || randomUUID(),
      sourceChannelId: entry.sourceChannelId || null,
      sourceSlug: entry.sourceSlug || 'channel',
      sourceNodeId: entry.sourceNodeId || null,
      summary: String(entry.summary || '').trim(),
      instructions: String(entry.instructions || '').trim(),
      stats: entry.stats || null,
      createdAt: entry.createdAt || Date.now(),
      deliveredModels: Array.isArray(entry.deliveredModels) ? [...entry.deliveredModels] : [],
    };
    const next = [...existing.slice(-4), nextItem];
    this.db
      .prepare('UPDATE channels SET pending_handoffs_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(next), Date.now(), channelId);
    return this.getChannel(channelId);
  }

  markPendingHandoffsDelivered(channelId, handoffIds, modelId) {
    if (!Array.isArray(handoffIds) || handoffIds.length === 0 || !modelId) return null;
    const ch = this.getChannel(channelId);
    if (!ch) return null;
    const idSet = new Set(handoffIds);
    const activeModels = Array.isArray(ch.models) && ch.models.length ? ch.models : [ch.model];
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const updated = [];
    for (const h of ch.pendingHandoffs || []) {
      const delivered = Array.isArray(h.deliveredModels) ? [...h.deliveredModels] : [];
      if (idSet.has(h.id) && !delivered.includes(modelId)) {
        delivered.push(modelId);
      }
      const allActiveGotIt = activeModels.every((m) => delivered.includes(m));
      if (!allActiveGotIt && (h.createdAt || 0) >= cutoff) {
        updated.push({ ...h, deliveredModels: delivered });
      }
    }
    this.db
      .prepare('UPDATE channels SET pending_handoffs_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(updated), Date.now(), channelId);
    return this.getChannel(channelId);
  }

  clearPendingHandoffs(channelId) {
    const ch = this.getChannel(channelId);
    if (!ch) return null;
    this.db
      .prepare("UPDATE channels SET pending_handoffs_json = '[]', updated_at = ? WHERE id = ?")
      .run(Date.now(), channelId);
    return this.getChannel(channelId);
  }

  deleteChannel(id) {
    const res = this.db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    return res.changes > 0;
  }

  appendMessage({
    channelId,
    authorId,
    authorName,
    authorKind,
    nodeId = null,
    model = null,
    serviceTier = null,
    batchId = null,
    turnId = null,
    replyToId = null,
    content = '',
    status = 'completed',
    activities = [],
    tokenUsage = null,
    durationMs = null,
    createdAt = null,
  }) {
    const now = Date.now();
    const ts = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Math.trunc(Number(createdAt)) : now;
    const id = randomUUID();
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE channel_id = ?')
      .get(channelId);
    const seq = Number(row?.max_seq || 0) + 1;

    this.db
      .prepare(
        `
        INSERT INTO messages (
          id, channel_id, seq, author_id, author_name, author_kind, node_id, model, service_tier, batch_id, turn_id,
          reply_to_id, pinned, reactions_json, content, status, activities_json, token_usage_json, duration_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        id,
        channelId,
        seq,
        authorId,
        authorName,
        authorKind,
        nodeId,
        model,
        serviceTier ? normalizeServiceTier(serviceTier) : null,
        batchId,
        turnId,
        replyToId,
        content,
        status,
        JSON.stringify(activities || []),
        tokenUsage ? JSON.stringify(tokenUsage) : null,
        durationMs,
        ts,
        now
      );
    this.db.prepare('UPDATE channels SET updated_at = ? WHERE id = ?').run(now, channelId);
    return this.getMessage(id);
  }

  togglePinMessage(id) {
    const current = this.getMessage(id);
    if (!current) return null;
    const nextPinned = current.pinned ? 0 : 1;
    this.db.prepare('UPDATE messages SET pinned = ?, updated_at = ? WHERE id = ?').run(nextPinned, Date.now(), id);
    return this.getMessage(id);
  }

  listPinnedMessages(channelId) {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE channel_id = ? AND pinned = 1 ORDER BY seq DESC LIMIT 100')
      .all(channelId);
    return rows.map((r) => this._hydrateMessage(r));
  }

  toggleReaction(id, emoji, actorId = 'owner') {
    const current = this.getMessage(id);
    if (!current) return null;
    const key = String(emoji || '').trim().slice(0, 16);
    if (!key) return current;
    const reactions = { ...(current.reactions || {}) };
    const list = Array.isArray(reactions[key]) ? [...reactions[key]] : [];
    const idx = list.indexOf(actorId);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(actorId);
    if (list.length === 0) delete reactions[key];
    else reactions[key] = list;
    this.db
      .prepare('UPDATE messages SET reactions_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(reactions), Date.now(), id);
    return this.getMessage(id);
  }

  deleteMessage(id) {
    const current = this.getMessage(id);
    if (!current) return null;
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    return current;
  }

  copyMessagesToChannel(sourceChannelId, targetChannelId, limit = 120) {
    const rows = this.listMessages(sourceChannelId, { limit });
    const idMap = new Map();
    const copied = [];
    for (const m of rows) {
      const next = this.appendMessage({
        channelId: targetChannelId,
        authorId: m.authorId,
        authorName: m.authorName,
        authorKind: m.authorKind,
        nodeId: m.nodeId,
        model: m.model,
        serviceTier: m.serviceTier,
        batchId: m.batchId,
        turnId: m.turnId,
        replyToId: m.replyToId ? idMap.get(m.replyToId) || null : null,
        content: m.content,
        status: m.status === 'streaming' ? 'interrupted' : m.status,
        activities: m.activities,
        tokenUsage: m.tokenUsage,
        durationMs: m.durationMs,
      });
      idMap.set(m.id, next.id);
      copied.push(next);
    }
    return copied;
  }

  getMessage(id) {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    return this._hydrateMessage(row);
  }

  _hydrateQueueItem(row) {
    if (!row) return null;
    let models = [];
    try {
      const parsed = JSON.parse(row.models_json || '[]');
      if (Array.isArray(parsed)) models = parsed.filter(Boolean);
    } catch {
      models = [];
    }
    let replyTo = null;
    if (row.reply_to_id) {
      const ref = this.db
        .prepare('SELECT id, author_name, author_kind, model, content FROM messages WHERE id = ? LIMIT 1')
        .get(row.reply_to_id);
      if (ref) {
        replyTo = {
          id: ref.id,
          authorName: ref.author_name,
          authorKind: ref.author_kind,
          model: ref.model || null,
          snippet: String(ref.content || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        };
      }
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      position: row.position,
      authorId: row.author_id,
      authorName: row.author_name,
      authorKind: row.author_kind,
      message: row.message || '',
      replyToId: row.reply_to_id || null,
      replyTo,
      models,
      ephemeralModels: Boolean(row.ephemeral_models),
      mode: row.mode || null,
      maxRounds: row.max_rounds ?? null,
      skill: row.skill || null,
      createdAt: row.created_at,
    };
  }

  listQueue(channelId) {
    const rows = this.db
      .prepare('SELECT * FROM channel_queue WHERE channel_id = ? ORDER BY position ASC, created_at ASC')
      .all(channelId);
    return rows.map((r) => this._hydrateQueueItem(r));
  }

  listQueuedChannelIds() {
    const rows = this.db.prepare('SELECT DISTINCT channel_id FROM channel_queue').all();
    return rows.map((r) => r.channel_id);
  }

  getQueueItem(id) {
    const row = this.db.prepare('SELECT * FROM channel_queue WHERE id = ?').get(id);
    return this._hydrateQueueItem(row);
  }

  enqueueMessage({
    channelId,
    authorId,
    authorName,
    authorKind,
    message,
    replyToId = null,
    models = [],
    ephemeralModels = false,
    mode = null,
    maxRounds = null,
    skill = null,
  }) {
    const now = Date.now();
    const id = randomUUID();
    const row = this.db
      .prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM channel_queue WHERE channel_id = ?')
      .get(channelId);
    const position = Number(row?.max_pos || 0) + 1;
    const cleanModels = Array.isArray(models) ? models.map((m) => String(m || '').trim()).filter(Boolean) : [];
    this.db
      .prepare(
        `
        INSERT INTO channel_queue (
          id, channel_id, position, author_id, author_name, author_kind, message,
          reply_to_id, models_json, ephemeral_models, mode, max_rounds, skill, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        id,
        channelId,
        position,
        authorId,
        authorName,
        authorKind,
        String(message || ''),
        replyToId || null,
        JSON.stringify(cleanModels),
        ephemeralModels ? 1 : 0,
        mode || null,
        maxRounds ?? null,
        skill || null,
        now
      );
    return this.getQueueItem(id);
  }

  popNextQueuedMessage(channelId) {
    const row = this.db
      .prepare('SELECT * FROM channel_queue WHERE channel_id = ? ORDER BY position ASC, created_at ASC LIMIT 1')
      .get(channelId);
    if (!row) return null;
    this.db.prepare('DELETE FROM channel_queue WHERE id = ?').run(row.id);
    return this._hydrateQueueItem(row);
  }

  removeQueuedMessage(id) {
    const item = this.getQueueItem(id);
    if (!item) return null;
    this.db.prepare('DELETE FROM channel_queue WHERE id = ?').run(id);
    return item;
  }

  moveQueuedMessage(channelId, id, direction = 'up') {
    const rows = this.db
      .prepare('SELECT id, position FROM channel_queue WHERE channel_id = ? ORDER BY position ASC, created_at ASC')
      .all(channelId);
    const idx = rows.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    if (direction === 'top') {
      if (idx === 0) return this.listQueue(channelId);
      const minPos = Number(rows[0].position || 1) - 1;
      this.db.prepare('UPDATE channel_queue SET position = ? WHERE id = ?').run(minPos, id);
      return this.listQueue(channelId);
    }
    const targetIdx = direction === 'down' ? idx + 1 : idx - 1;
    if (targetIdx < 0 || targetIdx >= rows.length) return this.listQueue(channelId);
    const cur = rows[idx];
    const other = rows[targetIdx];
    this.db.prepare('UPDATE channel_queue SET position = ? WHERE id = ?').run(other.position, cur.id);
    this.db.prepare('UPDATE channel_queue SET position = ? WHERE id = ?').run(cur.position, other.id);
    return this.listQueue(channelId);
  }

  clearQueue(channelId) {
    const res = this.db.prepare('DELETE FROM channel_queue WHERE channel_id = ?').run(channelId);
    return res.changes || 0;
  }

  updateMessage(id, patch) {
    const current = this.getMessage(id);
    if (!current) return null;
    const now = Date.now();
    const content = patch.content !== undefined ? patch.content : current.content;
    const status = patch.status !== undefined ? patch.status : current.status;
    const turnId = patch.turnId !== undefined ? patch.turnId : current.turnId;
    const activities = patch.activities !== undefined ? patch.activities : current.activities;
    const tokenUsage = patch.tokenUsage !== undefined ? patch.tokenUsage : current.tokenUsage;
    const durationMs = patch.durationMs !== undefined ? patch.durationMs : current.durationMs;

    this.db
      .prepare(
        `
        UPDATE messages
        SET content = ?, status = ?, turn_id = ?, activities_json = ?, token_usage_json = ?, duration_ms = ?, updated_at = ?
        WHERE id = ?
      `
      )
      .run(
        content,
        status,
        turnId,
        JSON.stringify(activities || []),
        tokenUsage ? JSON.stringify(tokenUsage) : null,
        durationMs,
        now,
        id
      );
    this.db.prepare('UPDATE channels SET updated_at = ? WHERE id = ?').run(now, current.channelId);
    return this.getMessage(id);
  }

  listMessages(channelId, { limit = 80, beforeSeq = null, sinceSeq = null, pinnedOnly = false, query = null, maxLimit = 300 } = {}) {
    const cap = Math.min(Math.max(Number(maxLimit) || 300, 1), 1000);
    const lim = Math.min(Math.max(Number(limit) || 80, 1), cap);
    const clauses = ['channel_id = ?'];
    const params = [channelId];
    if (beforeSeq != null) {
      clauses.push('seq < ?');
      params.push(Number(beforeSeq));
    }
    if (sinceSeq != null) {
      clauses.push('seq >= ?');
      params.push(Number(sinceSeq));
    }
    if (pinnedOnly) {
      clauses.push('pinned = 1');
    }
    if (query && String(query).trim()) {
      clauses.push('(content LIKE ? OR author_name LIKE ? OR COALESCE(model, \'\') LIKE ?)');
      const pat = `%${String(query).trim()}%`;
      params.push(pat, pat, pat);
    }
    params.push(lim);
    const rows = this.db
      .prepare(
        `
        SELECT * FROM messages
        WHERE ${clauses.join(' AND ')}
        ORDER BY seq DESC
        LIMIT ?
      `
      )
      .all(...params);
    return rows.reverse().map((r) => this._hydrateMessage(r));
  }

  _hydrateInvite(row) {
    if (!row) return null;
    return {
      id: row.id,
      code: row.code,
      channelId: row.channel_id || null,
      scope: row.scope === 'hub' ? 'hub' : 'channel',
      role: row.role || 'member',
      label: row.label || '',
      defaultAuthorName: row.default_author_name || '',
      expiresAt: row.expires_at ?? null,
      maxUses: row.max_uses ?? null,
      useCount: Number(row.use_count || 0),
      revokedAt: row.revoked_at ?? null,
      createdAt: row.created_at,
    };
  }

  createInvite({
    channelId = null,
    scope = 'channel',
    role = 'member',
    label = '',
    defaultAuthorName = '',
    expiresAt = null,
    maxUses = null,
    code = null,
  } = {}) {
    const cleanScope = scope === 'hub' ? 'hub' : 'channel';
    const rawRole = String(role || 'member').trim().toLowerCase();
    const cleanRole =
      cleanScope === 'hub'
        ? ['admin', 'member', 'viewer'].includes(rawRole)
          ? rawRole
          : 'member'
        : rawRole === 'viewer'
          ? 'viewer'
          : 'member';

    let cleanChannelId = null;
    if (cleanScope === 'channel') {
      if (!channelId) throw new Error('channelId is required for channel-scoped invite');
      const ch = this.getChannel(channelId);
      if (!ch) throw new Error(`Channel not found: ${channelId}`);
      cleanChannelId = ch.id;
    }

    const cleanCode = code ? String(code).trim() : randomBytes(12).toString('base64url');
    const cleanLabel = String(label || '').trim().slice(0, 80);
    const cleanDefaultAuthor = String(defaultAuthorName || '').trim().slice(0, 48);
    const cleanExpiresAt =
      expiresAt != null && Number.isFinite(Number(expiresAt)) && Number(expiresAt) > 0
        ? Math.trunc(Number(expiresAt))
        : null;
    const cleanMaxUses =
      maxUses != null && Number.isFinite(Number(maxUses)) && Number(maxUses) > 0
        ? Math.trunc(Number(maxUses))
        : null;

    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `
        INSERT INTO channel_invites (
          id, code, channel_id, scope, role, label, default_author_name,
          expires_at, max_uses, use_count, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
      `
      )
      .run(
        id,
        cleanCode,
        cleanChannelId,
        cleanScope,
        cleanRole,
        cleanLabel,
        cleanDefaultAuthor,
        cleanExpiresAt,
        cleanMaxUses,
        now
      );
    return this.getInviteById(id);
  }

  getInviteById(id) {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM channel_invites WHERE id = ? LIMIT 1').get(id);
    return this._hydrateInvite(row);
  }

  getInviteByCode(code) {
    if (!code) return null;
    const row = this.db.prepare('SELECT * FROM channel_invites WHERE code = ? LIMIT 1').get(String(code).trim());
    return this._hydrateInvite(row);
  }

  listInvites({ channelId = null, includeRevoked = false } = {}) {
    const clauses = [];
    const params = [];
    if (channelId) {
      clauses.push('channel_id = ?');
      params.push(channelId);
    }
    if (!includeRevoked) {
      clauses.push('revoked_at IS NULL');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM channel_invites ${where} ORDER BY created_at DESC`)
      .all(...params);
    return rows.map((r) => this._hydrateInvite(r));
  }

  incrementInviteUse(id) {
    if (!id) return null;
    const now = Date.now();
    const res = this.db
      .prepare(
        `
        UPDATE channel_invites
        SET use_count = use_count + 1
        WHERE id = ?
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND (max_uses IS NULL OR use_count < max_uses)
      `
      )
      .run(id, now);
    if (!res.changes) return null;
    return this.getInviteById(id);
  }

  revokeInvite(id) {
    const cur = this.getInviteById(id);
    if (!cur) return null;
    if (!cur.revokedAt) {
      this.db.prepare('UPDATE channel_invites SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
    }
    return this.getInviteById(id);
  }

  isInviteActive(id) {
    const inv = this.getInviteById(id);
    if (!inv) return false;
    if (inv.revokedAt) return false;
    if (inv.expiresAt && inv.expiresAt <= Date.now()) return false;
    if (inv.maxUses != null && inv.useCount >= inv.maxUses) return false;
    return true;
  }

  isInviteSessionValid(id) {
    const inv = this.getInviteById(id);
    if (!inv) return false;
    if (inv.revokedAt) return false;
    if (inv.expiresAt && inv.expiresAt <= Date.now()) return false;
    return true;
  }

  getLatestModelTokenUsage(channelId, model) {
    const row = this.db
      .prepare(
        `
        SELECT token_usage_json
        FROM messages
        WHERE channel_id = ? AND model = ? AND author_kind IN ('codex', 'agy') AND status != 'streaming' AND token_usage_json IS NOT NULL
        ORDER BY seq DESC, created_at DESC
        LIMIT 1
      `
      )
      .get(channelId, model);
    if (!row?.token_usage_json) return null;
    try {
      return JSON.parse(row.token_usage_json);
    } catch {
      return null;
    }
  }

  getUsageStats({ range = 'today', tzOffsetMin = null } = {}) {
    const cleanRange = range === '7d' || range === 'all' ? range : 'today';
    let sinceMs = 0;
    if (cleanRange === 'today') {
      const parsedTz = tzOffsetMin !== null && tzOffsetMin !== undefined && tzOffsetMin !== '' ? Number(tzOffsetMin) : NaN;
      if (Number.isFinite(parsedTz) && parsedTz >= -840 && parsedTz <= 840) {
        const offsetMs = Math.trunc(parsedTz) * 60_000;
        const localNow = Date.now() - offsetMs;
        const localMidnight = localNow - (((localNow % 86_400_000) + 86_400_000) % 86_400_000);
        sinceMs = localMidnight + offsetMs;
      } else {
        const now = new Date();
        now.setHours(0, 0, 0, 0);
        sinceMs = now.getTime();
      }
    } else if (cleanRange === '7d') {
      sinceMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    }

    const emptyBucket = () => ({
      turns: 0,
      totalTokens: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      effectiveTokens: 0,
      durationMs: 0,
      durationCount: 0,
    });

    const totals = emptyBucket();
    const byProvider = {
      codex: emptyBucket(),
      gemini: emptyBucket(),
      claude: emptyBucket(),
    };
    const byModelMap = new Map();

    // Scan in chronological order so cumulative totals (both Codex and AGY) convert to exact per-turn deltas.
    const rows = this.db
      .prepare(
        `
        SELECT channel_id, author_kind, model, token_usage_json, duration_ms, created_at
        FROM messages
        WHERE author_kind IN ('codex', 'agy') AND status != 'streaming'
        ORDER BY channel_id ASC, seq ASC, created_at ASC
      `
      )
      .all();

    const prevTotals = new Map(); // `${channel_id}:${model}` -> { ...normalizedTotal, threadId }

    const classifyProvider = (authorKind, model) => {
      const m = String(model || '').toLowerCase();
      if (m.includes('claude')) return 'claude';
      if (authorKind === 'agy' || m.startsWith('agy:') || m.includes('gemini') || m.includes('orchestrator')) {
        return 'gemini';
      }
      return 'codex';
    };

    for (const r of rows) {
      const model = r.model || (r.author_kind === 'agy' ? DEFAULT_AGY_MODEL : DEFAULT_CODEX_MODEL);
      const provider = classifyProvider(r.author_kind, model);
      const isAgy = r.author_kind === 'agy';
      let usage = null;
      if (r.token_usage_json) {
        try {
          usage = JSON.parse(r.token_usage_json);
        } catch {
          usage = null;
        }
      }

      let turnTok = normalizeTokenBucket(null);
      if (usage && typeof usage === 'object') {
        const key = `${r.channel_id}:${model}`;
        const threadId = typeof usage.threadId === 'string' && usage.threadId ? usage.threadId : null;
        const curTotal = usage.total ? normalizeTokenBucket(usage.total, { isAgy }) : null;

        if (usage.turn && typeof usage.turn === 'object') {
          turnTok = normalizeTokenBucket(usage.turn, { isAgy });
          if (curTotal) prevTotals.set(key, { ...curTotal, threadId });
        } else if (curTotal) {
          const prev = prevTotals.get(key) || null;
          const sameThread = !prev || !threadId || !prev.threadId || prev.threadId === threadId;
          turnTok = sameThread ? computeTokenDelta(curTotal, prev) : { ...curTotal };
          prevTotals.set(key, { ...curTotal, threadId });
        } else {
          const src = usage.last || usage;
          turnTok = normalizeTokenBucket(src, { isAgy });
        }
      }

      if (Number(r.created_at || 0) < sinceMs) continue;

      const dur = Number(r.duration_ms || 0);
      const addTo = (b) => {
        b.turns += 1;
        b.totalTokens += turnTok.totalTokens;
        b.inputTokens += turnTok.inputTokens;
        b.uncachedInputTokens += turnTok.uncachedInputTokens;
        b.outputTokens += turnTok.outputTokens;
        b.cachedTokens += turnTok.cachedTokens;
        b.reasoningTokens += turnTok.reasoningTokens;
        b.effectiveTokens += turnTok.effectiveTokens;
        if (dur > 0) {
          b.durationMs += dur;
          b.durationCount += 1;
        }
      };

      addTo(totals);
      addTo(byProvider[provider]);

      if (!byModelMap.has(model)) {
        byModelMap.set(model, { model, provider, ...emptyBucket() });
      }
      addTo(byModelMap.get(model));
    }

    const finalize = (b) => ({
      turns: b.turns,
      totalTokens: b.totalTokens,
      inputTokens: b.inputTokens,
      uncachedInputTokens: b.uncachedInputTokens,
      outputTokens: b.outputTokens,
      cachedTokens: b.cachedTokens,
      reasoningTokens: b.reasoningTokens,
      effectiveTokens: b.effectiveTokens,
      avgDurationMs: b.durationCount > 0 ? Math.round(b.durationMs / b.durationCount) : 0,
    });

    const byModel = [...byModelMap.values()]
      .map((m) => ({ model: m.model, provider: m.provider, ...finalize(m) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns);

    return {
      range: cleanRange,
      sinceMs,
      totals: finalize(totals),
      byProvider: {
        codex: finalize(byProvider.codex),
        gemini: finalize(byProvider.gemini),
        claude: finalize(byProvider.claude),
      },
      byModel,
    };
  }
}
