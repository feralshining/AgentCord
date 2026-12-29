const VALID_PROVIDERS = new Set(['ntfy', 'webhook']);

export function defaultNotificationsConfig() {
  return {
    enabled: false,
    provider: 'ntfy',
    url: '',
    token: '',
    events: {
      handoff: true,
      done: true,
      error: true,
      reply: false,
    },
  };
}

export function normalizeNotificationUrl(rawUrl, provider = 'ntfy') {
  if (rawUrl === undefined || rawUrl === null) return '';
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid notification URL');
  }
  let candidate = trimmed;
  if (provider === 'ntfy' && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    const cleanTopic = candidate.replace(/^\/+/, '');
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cleanTopic)) {
      throw new Error('Invalid ntfy topic name (use letters, digits, -, _, . or a full https:// URL)');
    }
    candidate = `https://ntfy.sh/${cleanTopic}`;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Malformed notification URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported notification URL protocol: ${parsed.protocol}`);
  }
  return parsed.href.replace(/\/+$/, '');
}

export function normalizeNotificationsConfig(raw = {}, prev = null) {
  const base = prev ? { ...defaultNotificationsConfig(), ...prev, events: { ...defaultNotificationsConfig().events, ...(prev.events || {}) } } : defaultNotificationsConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const providerRaw = raw.provider !== undefined ? String(raw.provider).trim().toLowerCase() : base.provider;
  const provider = VALID_PROVIDERS.has(providerRaw) ? providerRaw : 'ntfy';
  const url = raw.url !== undefined ? normalizeNotificationUrl(raw.url, provider) : base.url;
  let token = base.token || '';
  if (raw.clearToken === true) {
    token = '';
  } else if (typeof raw.token === 'string') {
    const t = raw.token.trim();
    if (t) token = t;
    else if (raw.token === '' && raw.clearToken !== false) token = '';
  }
  const rawEvents = raw.events && typeof raw.events === 'object' ? raw.events : {};
  const events = {
    handoff: rawEvents.handoff !== undefined ? Boolean(rawEvents.handoff) : base.events.handoff,
    done: rawEvents.done !== undefined ? Boolean(rawEvents.done) : base.events.done,
    error: rawEvents.error !== undefined ? Boolean(rawEvents.error) : base.events.error,
    reply: rawEvents.reply !== undefined ? Boolean(rawEvents.reply) : base.events.reply,
  };
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    provider,
    url,
    token,
    events,
  };
}

export function sanitizeNotificationsForClient(cfg) {
  const norm = normalizeNotificationsConfig(cfg || {});
  return {
    enabled: norm.enabled,
    provider: norm.provider,
    url: norm.url,
    hasToken: Boolean(norm.token),
    events: norm.events,
  };
}

export function encodeHeaderValue(text) {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return 'AgentCord';
  if (/^[\x20-\x7e]+$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

export function summarizeForPush(text, maxLen = 420) {
  const clean = String(text || '')
    .replace(/<!--\s*(?:HANDOFF|DONE|GOAL_COMPLETE|GOAL_BLOCKED)\s*-->/gi, '')
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export async function sendNotification(rawCfg, payload = {}, { hubBaseUrl = '', timeoutMs = 8000 } = {}) {
  const cfg = normalizeNotificationsConfig(rawCfg || {});
  if (!cfg.url) {
    throw new Error('Notification URL / ntfy topic is not configured');
  }
  const title = String(payload.title || 'AgentCord').trim();
  const message = summarizeForPush(payload.message || title, 600) || title;
  const priority = String(payload.priority || 'default');
  const tags = String(payload.tags || 'bell');
  const event = String(payload.event || 'info');
  const channelId = payload.channelId || '';
  const channelName = payload.channelName || '';

  const base = String(hubBaseUrl || '').trim().replace(/\/+$/, '');
  const clickUrl = base ? (channelId ? `${base}/#channel=${encodeURIComponent(channelId)}` : base) : '';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    let res;
    if (cfg.provider === 'ntfy') {
      const headers = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: encodeHeaderValue(title),
        Priority: priority,
        Tags: tags,
      };
      if (clickUrl && /^https?:\/\//i.test(clickUrl)) {
        headers.Click = clickUrl;
      }
      if (cfg.token) {
        headers.Authorization = `Bearer ${cfg.token}`;
      }
      res = await fetch(cfg.url, {
        method: 'POST',
        headers,
        body: message,
        signal: controller.signal,
      });
    } else {
      const isDiscord = /discord(?:app)?\.com\/api\/webhooks\//i.test(cfg.url);
      const isSlack = /hooks\.slack\.com\/services\//i.test(cfg.url);
      let bodyObj;
      if (isDiscord) {
        bodyObj = { content: `**${title}**\n${message}${clickUrl ? `\n${clickUrl}` : ''}` };
      } else if (isSlack) {
        bodyObj = { text: `*${title}*\n${message}${clickUrl ? `\n${clickUrl}` : ''}` };
      } else {
        bodyObj = {
          event,
          title,
          message,
          channelId: channelId || null,
          channelName: channelName || null,
          url: clickUrl || null,
          timestamp: new Date().toISOString(),
        };
      }
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      res = await fetch(cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Notification HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }
    return { ok: true, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}
