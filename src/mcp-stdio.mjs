#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ensureDataDir, loadConfig, LOG_PATH } from './config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HUB_ENTRY = join(__dirname, 'hub.mjs');
const DEMO_ENTRY = join(__dirname, '..', 'scripts', 'demo.mjs');

function parseArgs(argv) {
  let client = 'claude';
  let name = null;
  let workerNode = null;
  let port = null;
  let home = null;
  let hubUrl = null;
  let token = null;
  let demo = false;
  for (const arg of argv) {
    if (arg === '--demo') demo = true;
    else if (arg.startsWith('--client=')) client = arg.slice('--client='.length);
    else if (arg.startsWith('--name=')) name = arg.slice('--name='.length);
    else if (arg.startsWith('--worker-node=')) workerNode = arg.slice('--worker-node='.length).trim().toLowerCase() || null;
    else if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p > 0) port = p;
    } else if (arg.startsWith('--home=')) {
      home = arg.slice('--home='.length).trim() || null;
    } else if (arg.startsWith('--hub-url=')) {
      hubUrl = arg.slice('--hub-url='.length).trim() || null;
    } else if (arg.startsWith('--token=')) {
      token = arg.slice('--token='.length).trim() || null;
    }
  }
  const raw = client.toLowerCase();
  const normalized =
    raw === 'anti'
      ? 'antigravity'
      : raw === 'codex' || raw === 'codex-mcp' || raw === 'codex-worker'
        ? 'codex-mcp'
        : raw;
  const effectiveWorkerNode = workerNode || (process.env.AGENT_CORD_WORKER_NODE || '').trim().toLowerCase() || null;
  const displayName =
    name ||
    (normalized === 'antigravity'
      ? 'Antigravity'
      : normalized === 'claude'
        ? 'Claude Desktop'
        : normalized === 'codex-mcp'
          ? effectiveWorkerNode
            ? `Codex · ${effectiveWorkerNode.toUpperCase()}`
            : 'Codex'
          : normalized);
  return {
    clientKind: normalized,
    clientName: displayName,
    workerNode: effectiveWorkerNode,
    port,
    home,
    hubUrl,
    token,
    demo,
  };
}

const parsedArgs = parseArgs(process.argv.slice(2));
const DEMO_MODE = parsedArgs.demo || process.env.AGENT_CORD_DEMO === '1';
if (!DEMO_MODE && parsedArgs.home) process.env.AGENT_CORD_HOME = parsedArgs.home;
const { clientKind, clientName, workerNode: WORKER_NODE } = parsedArgs;
const IS_WORKER = process.env.AGENT_CORD_WORKER === '1' || Boolean(WORKER_NODE);
const config = DEMO_MODE ? { port: parsedArgs.port || Number(process.env.AGENT_CORD_DEMO_PORT || 4879), authToken: 'agent-cord-demo-token' } : loadConfig();
const RAW_HUB_URL = DEMO_MODE
  ? ''
  : parsedArgs.hubUrl ||
    (process.env.AGENT_CORD_HUB_URL || '').trim() ||
    (!parsedArgs.port && typeof config.hubUrl === 'string' && config.hubUrl.trim() ? config.hubUrl.trim() : '');
const HUB_PORT = parsedArgs.port || config.port;
const HUB_BASE = RAW_HUB_URL ? RAW_HUB_URL.replace(/\/+$/, '') : `http://127.0.0.1:${HUB_PORT}`;
const IS_REMOTE_HUB = !DEMO_MODE && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(HUB_BASE);
const HUB_TOKEN = parsedArgs.token || (process.env.AGENT_CORD_TOKEN || '').trim() || config.authToken || '';
let spawnedDemoChild = null;

function stopSpawnedDemo() {
  if (!spawnedDemoChild) return;
  try {
    spawnedDemoChild.kill('SIGTERM');
  } catch {
    // ignore
  }
  spawnedDemoChild = null;
}
process.once('exit', stopSpawnedDemo);
process.once('SIGINT', () => {
  stopSpawnedDemo();
  process.exit(0);
});
process.once('SIGTERM', () => {
  stopSpawnedDemo();
  process.exit(0);
});

function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (HUB_TOKEN) headers.Authorization = `Bearer ${HUB_TOKEN}`;
  return headers;
}

async function isHubAlive() {
  try {
    const res = await fetch(`${HUB_BASE}/api/ping`, {
      headers: buildAuthHeaders(),
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureHubRunning() {
  if (await isHubAlive()) return;
  if (IS_REMOTE_HUB) {
    throw new Error(`Remote AgentCord Hub is unreachable at ${HUB_BASE}. Check the Hub server and network connectivity.`);
  }
  if (DEMO_MODE) {
    if (!spawnedDemoChild) {
      spawnedDemoChild = spawn(
        process.execPath,
        [DEMO_ENTRY, `--port=${HUB_PORT}`, `--token=${HUB_TOKEN}`, '--quiet'],
        {
          stdio: ['ignore', 'ignore', 'ignore'],
          env: { ...process.env },
        }
      );
      spawnedDemoChild.once('exit', () => {
        spawnedDemoChild = null;
      });
    }
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (await isHubAlive()) return;
    }
    throw new Error(`AgentCord Demo Hub failed to start on ${HUB_BASE}.`);
  }
  ensureDataDir();
  const logFd = openSync(LOG_PATH, 'a');
  const child = spawn(process.execPath, [HUB_ENTRY], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env },
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await isHubAlive()) return;
  }
  throw new Error(`AgentCord Hub failed to start on ${HUB_BASE}. Check ${LOG_PATH}`);
}

async function hubFetch(path, { method = 'GET', body = null, timeoutMs = 30_000 } = {}) {
  await ensureHubRunning();
  const res = await fetch(`${HUB_BASE}${path}`, {
    method,
    headers: buildAuthHeaders(body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Hub HTTP ${res.status}`);
  }
  return data;
}

const TOOLS = [
  {
    name: 'cord_send',
    description:
      'Send a message to one or multiple models in parallel across OpenAI Codex (e.g. gpt-6.3-astra, gpt-6.2-sol, gpt-6-sol, ...) AND Antigravity (e.g. agy:gemini-4-neon, agy:gemini-4-carbon, agy:claude-opus-5-5, agy:claude-sonnet-5-5) on any configured execution node inside a Discord-style live channel. Default wait=true returns reply(ies) directly.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          description: 'Channel slug or ID (e.g. "general", "arena", "win-test"). Created automatically if new.',
        },
        message: {
          type: 'string',
          description: 'Prompt or message for the model(s) (or a channel note when note_only=true).',
        },
        node: {
          type: 'string',
          description: 'Target execution node ID (run cord_nodes to list configured nodes; defaults to the Hub local node).',
        },
        cwd: { type: 'string', description: 'Working directory on the target node.' },
        model: { type: 'string', description: 'Single model override (e.g. "gpt-6.3-astra" or "agy:gemini-4-neon").' },
        models: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple Codex and/or Antigravity models to run in parallel (e.g. ["gpt-6.3-astra", "agy:gemini-4-neon", "agy:claude-opus-5-5"]).',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          description: 'Reasoning effort override for this turn and subsequent turns.',
        },
        fast: {
          type: 'boolean',
          description:
            'Toggle Codex Fast mode (priority service tier, ~1.5-2x speed with higher usage) for Codex models in this channel. True turns Fast ON; false returns to standard speed.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox mode on the target Codex node.',
        },
        approval_policy: {
          type: 'string',
          enum: ['on-request', 'never', 'untrusted'],
          description: 'Approval policy for commands/file changes.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for Codex to finish this turn and return reply(ies) (default true). Set false for async background execution.',
        },
        timeout_sec: {
          type: 'integer',
          description:
            'Max seconds to wait per call when wait=true (default 120 to stay safely below MCP client RPC timeouts, max 1800). On timeout, returns a clean progress snapshot and next cord_read(wait_for_reply=true) instruction without error.',
        },
        steer_if_busy: {
          type: 'boolean',
          description: 'If Codex is already mid-turn in this channel, live-steer it instead of failing.',
        },
        queue_if_busy: {
          type: 'boolean',
          description:
            'If this channel is already running a turn/loop, enqueue the message into the channel FIFO queue to auto-run right after the current turn completes.',
        },
        note_only: {
          type: 'boolean',
          description: 'Post a visible chat message to the channel without triggering Codex.',
        },
        mode: {
          type: 'string',
          enum: ['plan', 'goal', 'boost', 'review', 'grill', 'debug', 'teamwork', 'tldr', 'relay'],
          description:
            'Optional execution mode (also usable inline via /plan, /goal, /boost, /review, /grill-me, /debug, /teamwork, /tldr, /relay). "goal" auto-continues until <!-- GOAL_COMPLETE -->; "relay" bounces back-and-forth across 2+ models.',
        },
        max_rounds: {
          type: 'integer',
          description: 'Max auto-continue rounds for mode="goal" (1-30, default 15) or ping-pong turns for mode="relay" (2-10, default 4).',
        },
        verify_cmd: {
          type: 'string',
          description: 'Optional shell verification command for mode="goal" (must exit 0 before completion is accepted).',
        },
        critic_model: {
          type: 'string',
          description: 'Optional dedicated critic/verifier model for mode="goal" independent completion review.',
        },
        critic_enabled: {
          type: 'boolean',
          description: 'Enable/disable independent critic review gate for mode="goal" (default true).',
        },
        skill: {
          type: 'string',
          description: 'Optional installed SKILL.md name to inject into this turn (also usable inline via /skill <name> or $<name>).',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'cord_steer',
    description:
      'Live-steer, interrupt, or reset Codex thread(s) in a channel. Omit model to target all active models in the channel, or specify model to target one.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel slug or ID.' },
        action: {
          type: 'string',
          enum: ['steer', 'interrupt', 'reset_thread'],
          description: 'steer (default): inject live guidance mid-turn; interrupt: stop active turn(s); reset_thread: clear Codex thread context.',
        },
        model: { type: 'string', description: 'Optional specific model ID to steer/interrupt/reset.' },
        message: { type: 'string', description: 'Guidance text required when action="steer".' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'cord_read',
    description:
      'Read recent messages and live status from a channel, or list active channels when channel is omitted. Set wait_for_reply=true (with optional after_seq and timeout_sec) to block cleanly until the partner finishes replying (for multi-turn back-and-forth conversations).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel slug or ID. Omit to list channels.' },
        node: { type: 'string', description: 'Optional node ID filter when listing channels.' },
        limit: { type: 'integer', description: 'Number of recent messages to fetch (default 15, max 50).' },
        query: { type: 'string', description: 'Optional text search filter within channel messages.' },
        wait_for_reply: {
          type: 'boolean',
          description: 'Wait until a new completed message arrives (or the channel finishes running) instead of returning immediately.',
        },
        after_seq: {
          type: 'integer',
          description: 'When wait_for_reply=true, wait for a message with seq > after_seq (from previous cord_send/cord_read).',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Max seconds to wait when wait_for_reply=true (default 120, max 600).',
        },
      },
    },
  },
  {
    name: 'cord_nodes',
    description:
      'List all configured Codex and Antigravity execution nodes (connectivity, OS, tags, metadata, latency, active turns, exact available models/efforts), pending approvals, and the UI link.',
    inputSchema: {
      type: 'object',
      properties: {
        reconnect: {
          type: 'string',
          description: 'Optional node ID to trigger an immediate reconnect.',
        },
      },
    },
  },
  {
    name: 'cord_approve',
    description:
      'Approve or decline a pending Codex command/file-change approval request (also clickable directly in the Discord UI).',
    inputSchema: {
      type: 'object',
      properties: {
        approval_id: { type: 'string', description: 'Pending approval ID from cord_read or cord_nodes.' },
        decision: {
          type: 'string',
          enum: ['accept', 'acceptForSession', 'decline', 'cancel'],
          description: 'Approval decision (default "accept").',
        },
      },
      required: ['approval_id'],
    },
  },
  {
    name: 'cord_handoff',
    description:
      'Compress a source channel context (AI read-only summary or fast deterministic local digest) and hand it off into an existing target channel or a brand-new clean channel on any node/model. Guarantees injection into the target session thread on its next turn (or starts execution immediately when auto_start=true).',
    inputSchema: {
      type: 'object',
      properties: {
        source_channel: { type: 'string', description: 'Source channel slug or ID to compress.' },
        target_channel: {
          type: 'string',
          description: 'Existing target channel slug/ID. Omit (or set create_new=true) to create a clean new channel.',
        },
        create_new: { type: 'boolean', description: 'Create a brand-new clean channel for the handoff.' },
        new_name: { type: 'string', description: 'Name for the new channel when create_new=true.' },
        node: { type: 'string', description: 'Target node ID when creating a new channel.' },
        cwd: { type: 'string', description: 'Target working directory when creating a new channel.' },
        model: { type: 'string', description: 'Target model ID when creating a new channel.' },
        models: { type: 'array', items: { type: 'string' }, description: 'Target model IDs when creating a new channel.' },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          description: 'Target reasoning effort when creating a new channel.',
        },
        auto_goal: {
          type: 'boolean',
          description: 'Enable/disable channel-persistent Auto GOAL v2 on the target channel.',
        },
        mode: {
          type: 'string',
          enum: ['ai', 'local'],
          description: 'Compression mode: "ai" (default read-only AI summary with auto fallback) or "local" (instant 0-token digest).',
        },
        compressor_model: { type: 'string', description: 'Optional model ID used to compress context when mode="ai".' },
        instructions: {
          type: 'string',
          description: 'Optional focus or next-step instruction appended to the handoff brief (and used as kickoff prompt if auto_start=true).',
        },
        auto_start: {
          type: 'boolean',
          description: 'Immediately start execution in the target channel after injecting the compressed handoff (default false).',
        },
        wait: { type: 'boolean', description: 'When auto_start=true, wait for completion (default false).' },
        timeout_sec: { type: 'integer', description: 'Wait timeout seconds when auto_start=true and wait=true (default 120).' },
      },
      required: ['source_channel'],
    },
  },
];

function formatSendResult(res) {
  const ch = res.channel;
  const modelsTag = res.replies?.length > 1
    ? `models=[${res.replies.map((r) => r.model).join(', ')}]`
    : `model=${res.model || ch.model}`;
  const lastSeq = res.replyMessage?.seq || res.replies?.at(-1)?.replyMessage?.seq || res.promptMessage?.seq || 0;
  const promptSeq = res.promptMessage?.seq || lastSeq;
  const fastTag = ch.serviceTier === 'fast' ? ' | fast=on' : '';
  const header = `[#${ch.slug} | node=${ch.nodeId} | ${modelsTag}${fastTag} | status=${res.status}${lastSeq ? ` | seq=${lastSeq}` : ''}${res.durationMs ? ` | ${(res.durationMs / 1000).toFixed(1)}s` : ''}]`;

  if (res.status === 'queued' || res.queued) {
    return `${header}\nQueued at #${res.position || res.queueCount || 1} in #${ch.slug}. It will run automatically when the active turn completes. Call cord_read(channel="${ch.slug}", wait_for_reply=true, timeout_sec=120) to follow progress.`;
  }

  if (res.status === 'running') {
    return `${header}\nTurn(s) started in background. Call cord_read(channel="${ch.slug}", wait_for_reply=true, after_seq=${promptSeq}, timeout_sec=120) to wait cleanly for the reply, or watch live at ${HUB_BASE}.`;
  }

  const parts = [header];
  if (res.status === 'policy_blocked') {
    const code = res.errorInfo?.code || 'policy';
    parts.push(
      `[POLICY BLOCKED: ${code}] Execution stopped without retry/bypass; partial progress & checkpoint preserved below. Report the block and checkpoint to the user instead of retrying around policy.`
    );
  }
  if (res.timedOut || res.status === 'running_timeout') {
    const livePhase = (ch.activeTurns || []).map((t) => `${t.model}:${t.phase}`).join(' · ') || 'working';
    parts.push(
      `[STILL RUNNING — ${livePhase}] Returned cleanly before MCP client timeout. Call cord_read(channel="${ch.slug}", wait_for_reply=true, after_seq=${promptSeq}, timeout_sec=120) repeatedly until idle (no error), or cord_steer to redirect.`
    );
  }
  if (res.summary?.files?.length) {
    parts.push(`Files changed: ${res.summary.files.join(', ')}`);
  }
  if (res.summary?.commands?.length) {
    const cmds = res.summary.commands
      .slice(-8)
      .map((c) => `  - ${c.command} (${c.status}${c.exitCode != null ? `, exit=${c.exitCode}` : ''})`)
      .join('\n');
    parts.push(`Commands run (${res.summary.commands.length}):\n${cmds}`);
  }
  parts.push('');
  parts.push(res.content || '(no text reply)');
  return parts.join('\n');
}

const WORKER_INSTRUCTIONS = WORKER_NODE
  ? `You are an AgentCord worker running on node "${WORKER_NODE}". ` +
    `You may directly delegate work to OTHER configured remote nodes via cord_send(channel="<separate-remote-slug>", node="<remote-node-id>", cwd="...", model="...", effort="...", message="..."), inspect nodes/models via cord_nodes, and wait for long remote turns with cord_read(channel="...", wait_for_reply=true, after_seq=..., timeout_sec=120). ` +
    `NEVER target your own node ("${WORKER_NODE}") or reuse an existing "${WORKER_NODE}" channel with cord_send/cord_steer (blocked by recursion guard). NEVER use legacy agent-bridge or send manual repair scripts.`
  : '';

const server = new Server(
  { name: 'agent-cord', version: '0.2.0' },
  {
    capabilities: { tools: {} },
    instructions:
      (WORKER_INSTRUCTIONS ? `${WORKER_INSTRUCTIONS} ` : '') +
      `AgentCord connects ${clientName} directly to Codex (GPT) and Antigravity (Gemini, Claude) models across all configured execution nodes with persistent multi-turn threads and a live Discord-style UI at ${HUB_BASE}. ` +
      'For continuous multi-turn tiki-taka without dropping: keep sending to the same channel (threads persist per model, and switching models carries over channel history). ' +
      'For long turns or multi-round loops, cord_send defaults to a safe 120s chunk wait; if status="running" or "running_timeout", keep calling cord_read(channel, wait_for_reply=true, after_seq=..., timeout_sec=120) until running=false. ' +
      'Hub automatically reconnects/resumes transient network drops up to 2 times. If status="policy_blocked" (e.g. cyberPolicy/Daybreak), NEVER retry to bypass it — stop and report the preserved checkpoint to the user. ' +
      'Use mode="goal" for autonomous completion until <!-- GOAL_COMPLETE -->, mode="relay" for hub-driven ping-pong between 2+ models, or mode="plan|boost|review|grill|debug|teamwork|tldr" and skill="<name>".',
  }
);

async function assertWorkerDelegationAllowed(name, args) {
  if (!IS_WORKER) return;
  if (name !== 'cord_send' && name !== 'cord_steer' && name !== 'cord_handoff') return;
  if (name === 'cord_send' && args.note_only) return;

  if (!WORKER_NODE) {
    throw new Error(
      'AgentCord recursion guard: this Codex process is running as an AgentCord worker (AGENT_CORD_WORKER=1). Calling cord_send/cord_steer/cord_handoff back into AgentCord is blocked to prevent loops (use cord_read/cord_nodes or note_only=true instead).'
    );
  }

  const { channels = [] } = await hubFetch('/api/channels');
  const chRef = typeof (name === 'cord_handoff' ? args.target_channel : args.channel) === 'string'
    ? String(name === 'cord_handoff' ? args.target_channel : args.channel).trim()
    : '';
  const existing = chRef ? channels.find((c) => c.id === chRef || c.slug === chRef) : null;

  if (name === 'cord_send' || name === 'cord_handoff') {
    const requestedNode = typeof args.node === 'string' && args.node.trim() ? args.node.trim().toLowerCase() : null;
    if (existing) {
      if (existing.nodeId === WORKER_NODE) {
        throw new Error(
          `AgentCord recursion guard: worker on node "${WORKER_NODE}" cannot send to or hijack existing "${WORKER_NODE}" channel "#${existing.slug}". Use a separate remote channel slug with a different remote node ID.`
        );
      }
      if (requestedNode && requestedNode === WORKER_NODE) {
        throw new Error(
          `AgentCord recursion guard: worker on node "${WORKER_NODE}" cannot switch channel "#${existing.slug}" onto own node "${WORKER_NODE}".`
        );
      }
      return;
    }
    if (!requestedNode || requestedNode === WORKER_NODE) {
      throw new Error(
        `AgentCord recursion guard: worker on node "${WORKER_NODE}" cannot delegate to its own node "${WORKER_NODE}". Specify a different remote target node ID (run cord_nodes to inspect available nodes) and a remote channel slug.`
      );
    }
    return;
  }

  if (name === 'cord_steer') {
    if (!existing) {
      throw new Error(
        `AgentCord recursion guard: worker on node "${WORKER_NODE}" can only steer an existing remote-node channel.`
      );
    }
    if (existing.nodeId === WORKER_NODE) {
      throw new Error(
        `AgentCord recursion guard: worker on node "${WORKER_NODE}" cannot steer/interrupt channel "#${existing.slug}" on its own node "${WORKER_NODE}".`
      );
    }
  }
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    await assertWorkerDelegationAllowed(name, args);

    if (!IS_WORKER) {
      await hubFetch('/api/presence', {
        method: 'POST',
        body: { clientId: clientKind, kind: clientKind, name: clientName },
        timeoutMs: 3000,
      }).catch(() => {});
    }

    if (name === 'cord_send') {
      const wait = args.wait !== undefined ? Boolean(args.wait) : true;
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 120, 5), 1800);
      const res = await hubFetch('/api/send', {
        method: 'POST',
        body: {
          channel: args.channel,
          node: args.node,
          cwd: args.cwd,
          model: args.model,
          models: args.models,
          effort: args.effort,
          fast: args.fast,
          sandbox: args.sandbox,
          approvalPolicy: args.approval_policy,
          authorKind: clientKind,
          authorName: clientName,
          workerNode: WORKER_NODE,
          message: args.message,
          mode: args.mode || null,
          maxRounds: args.max_rounds || null,
          verifyCmd: args.verify_cmd || null,
          criticModel: args.critic_model || null,
          criticEnabled: args.critic_enabled,
          skill: args.skill || null,
          wait,
          timeoutSec,
          steerIfBusy: Boolean(args.steer_if_busy),
          queueIfBusy: Boolean(args.queue_if_busy),
          noteOnly: Boolean(args.note_only),
        },
        timeoutMs: wait ? (timeoutSec + 15) * 1000 : 30_000,
      });
      if (args.note_only) {
        return {
          content: [{ type: 'text', text: `Posted note to #${res.channel.slug} (id=${res.message.id}).` }],
        };
      }
      return { content: [{ type: 'text', text: formatSendResult(res) }] };
    }

    if (name === 'cord_steer') {
      const action = args.action || 'steer';
      const ch = encodeURIComponent(args.channel);
      if (action === 'interrupt') {
        const res = await hubFetch(`/api/channels/${ch}/interrupt`, {
          method: 'POST',
          body: { authorKind: clientKind, authorName: clientName, workerNode: WORKER_NODE, model: args.model || null },
        });
        return { content: [{ type: 'text', text: JSON.stringify(res) }] };
      }
      if (action === 'reset_thread') {
        const res = await hubFetch(`/api/channels/${ch}/reset-thread`, {
          method: 'POST',
          body: { workerNode: WORKER_NODE, model: args.model || null },
        });
        return {
          content: [
            {
              type: 'text',
              text: `Reset Codex thread${args.model ? ` (${args.model})` : 's'} for #${res.channel.slug}.`,
            },
          ],
        };
      }
      if (!args.message) throw new Error('message is required when action="steer"');
      const res = await hubFetch(`/api/channels/${ch}/steer`, {
        method: 'POST',
        body: {
          authorKind: clientKind,
          authorName: clientName,
          workerNode: WORKER_NODE,
          model: args.model || null,
          message: args.message,
        },
      });
      return {
        content: [
          {
            type: 'text',
            text: `Steered active turn(s) [${(res.models || []).join(', ')}] in #${args.channel}.`,
          },
        ],
      };
    }

    if (name === 'cord_read') {
      if (!args.channel) {
        const qs = args.node ? `?node=${encodeURIComponent(args.node)}` : '';
        const { channels } = await hubFetch(`/api/channels${qs}`);
        const lines = channels.map((c) => {
          const mods = (c.models || [c.model]).join('+');
          return `- #${c.slug} [${c.nodeId}] ${c.running ? `RUNNING(${(c.activeTurns || []).map((t) => t.model).join(',')})` : 'idle'} (${mods}/${c.effort}) cwd=${c.cwd} msgs=${c.messageCount ?? 0}`;
        });
        return {
          content: [
            {
              type: 'text',
              text: `Channels (${channels.length}) · UI: ${HUB_BASE}\n${lines.join('\n') || '(none)'}`,
            },
          ],
        };
      }
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 50);
      let channel;
      let messages;
      let waitedTimedOut = false;
      let liveTurns = [];
      let requestedAfterSeq = Number(args.after_seq) || 0;
      if (args.wait_for_reply && !args.query) {
        const waitSec = Math.min(Math.max(Number(args.timeout_sec) || 120, 1), 600);
        const waited = await hubFetch(
          `/api/channels/${encodeURIComponent(args.channel)}/wait?afterSeq=${requestedAfterSeq}&timeoutSec=${waitSec}&limit=${limit}`,
          { timeoutMs: (waitSec + 10) * 1000 }
        );
        channel = waited.channel;
        messages = waited.messages;
        waitedTimedOut = Boolean(waited.timedOut);
        liveTurns = waited.liveTurns || [];
      } else {
        const qPart = args.query ? `&q=${encodeURIComponent(args.query)}` : '';
        const res = await hubFetch(
          `/api/channels/${encodeURIComponent(args.channel)}/messages?limit=${limit}${qPart}`
        );
        channel = res.channel;
        messages = res.messages;
      }
      const formatted = messages.map((m) => {
        const ts = new Date(m.createdAt).toLocaleTimeString('ko-KR', { hour12: false });
        const modelTag = m.model ? ` [${m.model}]` : '';
        const actCount = m.activities?.length ? ` [activities:${m.activities.length}]` : '';
        const st = m.status !== 'completed' ? ` (${m.status})` : '';
        return `#${m.seq} [${ts}] ${m.authorName}${modelTag}${st}${actCount}: ${m.content}`;
      });
      const latestSeq = messages.at(-1)?.seq || 0;
      const mods = (channel.models || [channel.model]).join(', ');
      const loopTag = channel.activeGoal
        ? ` | GOAL ${channel.activeGoal.round}/${channel.activeGoal.maxRounds}`
        : channel.activeRelay
          ? ` | RELAY ${channel.activeRelay.round}/${channel.activeRelay.maxRounds}`
          : '';
      const liveInfo = liveTurns.length
        ? `\n[LIVE PROGRESS] ${liveTurns.map((t) => `${t.model}: ${t.phase} (${t.partialLen} chars)`).join(' · ')}`
        : '';
      const timeoutNote = waitedTimedOut
        ? `\n[STILL RUNNING] Chunk wait finished cleanly. Call cord_read(channel="${channel.slug}", wait_for_reply=true, after_seq=${requestedAfterSeq}, timeout_sec=120) again to keep waiting.${liveInfo}`
        : '';
      return {
        content: [
          {
            type: 'text',
            text:
              `#${channel.slug} [${channel.nodeId}] ${channel.running ? `RUNNING (${(channel.activeTurns || []).map((t) => `${t.model}:${t.phase}`).join(' · ') || 'reconnecting/loop'})` : 'idle'}${loopTag} | models=[${mods}] effort=${channel.effort} lastSeq=${latestSeq} cwd=${channel.cwd}${timeoutNote}\n` +
              `---\n${formatted.join('\n\n') || '(no messages yet)'}`,
          },
        ],
      };
    }

    if (name === 'cord_nodes') {
      if (args.reconnect) {
        await hubFetch(`/api/nodes/${encodeURIComponent(args.reconnect)}/reconnect`, { method: 'POST', body: {} });
      }
      const boot = await hubFetch('/api/bootstrap');
      const lines = boot.nodes.map((n) => {
        const codexMods = (n.models || []).filter((m) => m.provider !== 'antigravity');
        const agyMods = (n.models || []).filter((m) => m.provider === 'antigravity');
        const codexLine = codexMods.length
          ? `\n    codex (${n.codexStatus || n.status}): ${codexMods.map((m) => `${m.id}${m.isDefault ? '*' : ''}`).join(', ')}`
          : '';
        const agyLine = agyMods.length
          ? `\n    antigravity (${n.agyStatus || 'online'} ${n.agyVersion || ''}): ${agyMods.map((m) => `${m.id}${m.isDefault ? '*' : ''}`).join(', ')}`
          : n.agyLastError
            ? `\n    antigravity (${n.agyStatus || 'offline'}): ${n.agyLastError}`
            : '';
        const osPart = n.os ? ` · os=${n.os}` : '';
        const tagsPart = Array.isArray(n.tags) && n.tags.length > 0 ? ` · tags=[${n.tags.join(', ')}]` : '';
        const metaEntries = n.meta && typeof n.meta === 'object' ? Object.entries(n.meta) : [];
        const metaPart =
          metaEntries.length > 0
            ? ` · meta={${metaEntries.map(([k, v]) => `${k}=${v}`).join(', ')}}`
            : '';
        return (
          `- ${n.id} (${n.label}): ${n.status}` +
          osPart +
          `${n.latencyMs != null ? ` · ${n.latencyMs}ms` : ''}` +
          ` · activeTurns=${n.activeTurns}` +
          ` · cwd=${n.defaultCwd}` +
          tagsPart +
          metaPart +
          `${n.lastError ? ` · err=${n.lastError}` : ''}${codexLine}${agyLine}`
        );
      });
      const approvals = boot.approvals?.length
        ? `\nPending approvals (${boot.approvals.length}):\n` +
          boot.approvals
            .map((a) => `  - ${a.id} [${a.nodeId}${a.model ? `/${a.model}` : ''}] ${a.kind}: ${a.command || a.reason || ''}`)
            .join('\n')
        : '';
      const publicUiLine = boot.config.publicBaseUrl ? `\nPublic UI: ${boot.config.publicBaseUrl}` : '';
      return {
        content: [
          {
            type: 'text',
            text:
              `AgentCord UI: ${HUB_BASE}${publicUiLine}\n` +
              `Tailscale UI: http://${boot.config.tailscaleIp}:${boot.config.port}\n` +
              `Nodes:\n${lines.join('\n')}${approvals}`,
          },
        ],
      };
    }

    if (name === 'cord_approve') {
      const res = await hubFetch(`/api/approvals/${encodeURIComponent(args.approval_id)}`, {
        method: 'POST',
        body: { decision: args.decision || 'accept', resolvedBy: clientName },
      });
      return { content: [{ type: 'text', text: `Approval ${res.id} -> ${res.decision}` }] };
    }

    if (name === 'cord_handoff') {
      const wantWait = Boolean(args.auto_start && args.wait);
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 120, 5), 1800);
      const res = await hubFetch(`/api/channels/${encodeURIComponent(args.source_channel)}/handoff`, {
        method: 'POST',
        timeoutMs: (wantWait ? timeoutSec + 120 : 120) * 1000,
        body: {
          targetChannel: args.target_channel || null,
          createNew: Boolean(args.create_new) || !args.target_channel,
          newName: args.new_name || null,
          nodeId: args.node || null,
          cwd: args.cwd || null,
          model: args.model || null,
          models: args.models || null,
          effort: args.effort || null,
          autoGoal: args.auto_goal,
          mode: args.mode || 'ai',
          compressorModel: args.compressor_model || null,
          instructions: args.instructions || '',
          autoStart: Boolean(args.auto_start),
          wait: wantWait,
          timeoutSec,
          authorKind: clientKind,
          authorName: clientName,
          workerNode: WORKER_NODE || null,
        },
      });
      const st = res.stats || {};
      const lines = [
        `[HANDOFF OK] #${res.sourceChannel?.slug} -> #${res.targetChannel?.slug} (${res.targetChannel?.nodeId})`,
        `Compression: ${st.compressionPct ?? 0}% (${st.messageCount ?? 0} msgs -> ${st.summaryChars ?? 0} chars | mode=${res.modeUsed}${res.compressorModel ? `/${res.compressorModel}` : ''})`,
        res.fallbackReason ? `Note: ${res.fallbackReason}` : null,
        res.started
          ? `Execution: started in #${res.targetChannel?.slug}${res.reply?.status ? ` (status=${res.reply.status})` : ''}`
          : `Execution: pending automatic injection on next turn in #${res.targetChannel?.slug}`,
        '',
        res.summary || '',
      ].filter((v) => v !== null);
      if (res.reply?.content) {
        lines.push('', '--- Target Reply ---', res.reply.content);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `AgentCord error: ${err?.message || String(err)}` }],
    };
  }
});

function sendPresence() {
  if (IS_WORKER) return;
  isHubAlive()
    .then((alive) => {
      if (!alive) return;
      return fetch(`${HUB_BASE}/api/presence`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ clientId: clientKind, kind: clientKind, name: clientName }),
        signal: AbortSignal.timeout(2500),
      });
    })
    .catch(() => {});
}

const heartbeat = setInterval(sendPresence, 30_000);
heartbeat.unref();

const transport = new StdioServerTransport();
await server.connect(transport);
sendPresence();
