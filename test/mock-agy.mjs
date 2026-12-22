#!/usr/bin/env node
/**
 * Mock `agy` CLI implementing `--version`, `models`, and
 * `--input-format stream-json --output-format stream-json` warm multi-turn streaming.
 */
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('1.5.32-mock\n');
  process.exit(0);
}

if (args[0] === 'usage') {
  const in5h = new Date(Date.now() + 4 * 3600_000 + 48 * 60_000).toISOString();
  const in5d = new Date(Date.now() + 5 * 86400_000 + 2 * 3600_000).toISOString();
  const in2d = new Date(Date.now() + 2 * 86400_000 + 6 * 3600_000).toISOString();
  if (args.includes('--json')) {
    process.stdout.write(
      JSON.stringify({
        response: '',
        command: {
          name: 'usage',
          data: {
            description: 'Antigravity model quota summary',
            groups: [
              {
                name: 'Gemini Models',
                description: 'Gemini 2.5 Pro / Flash / Flash Lite',
                buckets: [
                  { id: 'gemini-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.94, reset_time: in5h },
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.26, reset_time: in5d },
                ],
              },
              {
                name: 'Claude and GPT models',
                description: 'Claude Opus 4.6 / Sonnet 4.6 / Haiku 4.5',
                buckets: [
                  { id: '3p-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.82, reset_time: in5h },
                  { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.14, reset_time: in2d },
                ],
              },
            ],
          },
        },
      }) + '\n'
    );
  } else {
    process.stdout.write(
      [
        `Gemini Models\tFive hour\t94%\t${in5h}`,
        `Gemini Models\tWeekly\t26%\t${in5d}`,
        `Claude and GPT models\tFive hour\t82%\t${in5h}`,
        `Claude and GPT models\tWeekly\t14%\t${in2d}`,
      ].join('\n') + '\n'
    );
  }
  process.exit(0);
}

if (args[0] === 'models') {
  process.stdout.write(
    '\r⠋ Fetching available models...\r' +
      [
        'gemini-2.5-pro-low             Gemini 2.5 Pro (Low)',
        'gemini-2.5-pro-medium          Gemini 2.5 Pro (Medium)',
        'gemini-2.5-pro-high            Gemini 2.5 Pro (High)',
        'gemini-2.5-pro-xhigh           Gemini 2.5 Pro (XHigh)',
        'gemini-2.5-flash-low           Gemini 2.5 Flash (Low)',
        'gemini-2.5-flash-medium        Gemini 2.5 Flash (Medium)',
        'gemini-2.5-flash-high          Gemini 2.5 Flash (High)',
        'gemini-2.5-flash-lite-low      Gemini 2.5 Flash Lite (Low)',
        'gemini-2.5-flash-lite-medium   Gemini 2.5 Flash Lite (Medium)',
        'gemini-pro-orchestrator        Orchestrator',
        'claude-opus-4-6-low            Claude Opus 4.6 (Low)',
        'claude-opus-4-6-medium         Claude Opus 4.6 (Medium)',
        'claude-opus-4-6-high           Claude Opus 4.6 (High)',
        'claude-sonnet-4-6-low          Claude Sonnet 4.6 (Low)',
        'claude-sonnet-4-6-medium       Claude Sonnet 4.6 (Medium)',
        'claude-sonnet-4-6-high         Claude Sonnet 4.6 (High)',
        'claude-haiku-4-5-low           Claude Haiku 4.5 (Low)',
        'claude-haiku-4-5-medium        Claude Haiku 4.5 (Medium)',
      ].join('\n') +
      '\n'
  );
  process.exit(0);
}

if (args[0] === 'usage') {
  const in5h = new Date(Date.now() + 4 * 3600_000 + 48 * 60_000).toISOString();
  const in5d = new Date(Date.now() + 5 * 86400_000 + 2 * 3600_000).toISOString();
  const in2d = new Date(Date.now() + 2 * 86400_000 + 6 * 3600_000).toISOString();
  if (args.includes('--json')) {
    process.stdout.write(
      JSON.stringify({
        response: '',
        command: {
          name: 'usage',
          data: {
            description: 'Antigravity model quota summary',
            groups: [
              {
                name: 'Gemini Models',
                description: 'Gemini 2.5 Pro / Flash / Flash Lite',
                buckets: [
                  { id: 'gemini-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.94, reset_time: in5h },
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.26, reset_time: in5d },
                ],
              },
              {
                name: 'Claude and GPT models',
                description: 'Claude Opus 4.6 / Sonnet 4.6 / Haiku 4.5',
                buckets: [
                  { id: '3p-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.82, reset_time: in5h },
                  { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.14, reset_time: in2d },
                ],
              },
            ],
          },
        },
      }) + '\n'
    );
  } else {
    process.stdout.write(
      [
        `Gemini Models\tFive hour\t94%\t${in5h}`,
        `Gemini Models\tWeekly\t26%\t${in5d}`,
        `Claude and GPT models\tFive hour\t82%\t${in5h}`,
        `Claude and GPT models\tWeekly\t14%\t${in2d}`,
      ].join('\n') + '\n'
    );
  }
  process.exit(0);
}

function getFlag(name, fallback = '') {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const model = getFlag('--model', 'gemini-2.5-pro-medium');
const convId = getFlag('--conversation', `agy-conv-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
let turnCount = 0;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

emit({
  event: 'init',
  conversation_id: convId,
  init: { model, cwd: process.cwd(), tools: ['run_command', 'view_file'], permission_mode: 'always-proceed' },
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (ev.event !== 'user') return;
  turnCount += 1;
  const promptText = typeof ev.message?.content === 'string' ? ev.message.content : JSON.stringify(ev.message?.content);

  emit({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: turnCount * 10, state: 'DONE', step_type: 'user_input' },
  });

  // Simulate a tool call step
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: turnCount * 10 + 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      duration_seconds: 0.04,
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: `echo ${model}` },
        output: `${model}\n`,
      },
    },
  });

  const reply = `[AGY:${model}|turn=${turnCount}] Reply to "${promptText}"`;
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: turnCount * 10 + 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: reply.slice(0, 20),
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: turnCount * 10 + 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: reply.slice(20),
      duration_seconds: 0.12,
      usage: { input_tokens: 1200, output_tokens: 45, thinking_tokens: 15, cache_read_tokens: 800, total_tokens: 1245 },
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: reply,
      duration_seconds: 0.15,
      num_turns: turnCount,
      usage: { input_tokens: 1200, output_tokens: 45, thinking_tokens: 15, cache_read_tokens: 800, total_tokens: 1245 },
    },
  });
});
