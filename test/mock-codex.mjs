#!/usr/bin/env node
/**
 * Mock `codex app-server --listen stdio://` speaking the exact v2 JSON-RPC protocol
 * with full concurrent multi-thread / multi-model turn support for end-to-end tests.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

let seq = 0;
let transientFailOnceCount = 0;
let criticRejectOnceCount = 0;
const threadModels = new Map();
const threadTiers = new Map();
const threadCwds = new Map();
const activeTurnsByThread = new Map();
const pendingApprovals = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingApprovals.get(msg.id);
    if (waiter) {
      pendingApprovals.delete(msg.id);
      waiter(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex/0.2.0', platformOs: process.platform } });
    return;
  }
  if (method === 'initialized') return;

  if (method === 'model/list') {
    const extraRetired =
      process.env.MOCK_INCLUDE_RETIRED_MODELS === '1'
        ? [
            { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true, hidden: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
            { id: 'gpt-6-sol', displayName: 'GPT-6-Sol', isDefault: false, hidden: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
            { id: 'gpt-reserve', displayName: 'GPT-Reserve', isDefault: false, hidden: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
            { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: false, hidden: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
            { id: 'gpt-5.6-terra', displayName: 'GPT-5.6-Terra', isDefault: false, hidden: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
            { id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: false, hidden: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
            { id: 'gpt-daybreak-blue-latest', displayName: 'Daybreak Blue', isDefault: false, hidden: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
            { id: 'codex-auto-review', displayName: 'Codex Auto Review', isDefault: false, hidden: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
          ]
        : [];
    send({
      jsonrpc: '2.0',
      id,
      result: {
        data: [
          ...extraRetired,
          {
            id: 'gpt-5.3-codex',
            displayName: 'GPT-5.3-Codex',
            isDefault: true,
            defaultReasoningEffort: 'medium',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map((e) => ({
              reasoningEffort: e,
            })),
          },
          {
            id: 'gpt-5.2-codex',
            displayName: 'GPT-5.2-Codex',
            isDefault: false,
            defaultReasoningEffort: 'low',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((e) => ({
              reasoningEffort: e,
            })),
          },
          {
            id: 'gpt-5.1-codex',
            displayName: 'GPT-5.1-Codex',
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((e) => ({ reasoningEffort: e })),
          },
          {
            id: 'gpt-5-codex',
            displayName: 'GPT-5-Codex',
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
          },
          {
            id: 'gpt-5',
            displayName: 'GPT-5',
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
          },
          {
            id: 'gpt-5-mini',
            displayName: 'GPT-5 Mini',
            isDefault: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: ['low', 'medium'].map((e) => ({ reasoningEffort: e })),
          },
          {
            id: 'o3',
            displayName: 'o3',
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'].map((e) => ({
              reasoningEffort: e,
            })),
          },
          {
            id: 'o4-mini',
            displayName: 'o4-mini',
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (method === 'account/rateLimits/read') {
    const nowSec = Math.floor(Date.now() / 1000);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        ordinaryUsageAllowed: true,
        rateLimitResetCredits: { availableCount: 1 },
        rateLimits: {
          limitId: 'codex',
          planType: 'prolite',
          spendControlReached: false,
          primary: {
            usedPercent: 24,
            windowDurationMins: 300,
            resetsAt: nowSec + 4 * 3600 + 20 * 60,
          },
          secondary: {
            usedPercent: 69,
            windowDurationMins: 10080,
            resetsAt: nowSec + 5 * 86400 + 3 * 3600,
          },
          credits: { hasCredits: false, unlimited: false, balance: '0' },
        },
      },
    });
    return;
  }

  if (method === 'account/read') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        account: {
          type: 'chatgpt',
          email: 'owner@agentcord.test',
          planType: 'prolite',
        },
      },
    });
    return;
  }

  if (method === 'thread/start') {
    const threadId = `thr-${++seq}`;
    const model = params.model || 'gpt-5.3-codex';
    threadModels.set(threadId, model);
    threadTiers.set(threadId, params.serviceTier || 'none');
    if (params.cwd) threadCwds.set(threadId, params.cwd);
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId }, model, serviceTier: params.serviceTier || null } });
    return;
  }

  if (method === 'thread/resume') {
    const model = params.model || threadModels.get(params.threadId) || 'gpt-5.3-codex';
    threadModels.set(params.threadId, model);
    if (params.serviceTier !== undefined) threadTiers.set(params.threadId, params.serviceTier || 'none');
    send({ jsonrpc: '2.0', id, result: { thread: { id: params.threadId }, model, serviceTier: params.serviceTier || null } });
    return;
  }

  if (method === 'turn/start') {
    const threadId = params.threadId;
    const model = params.model || threadModels.get(threadId) || 'gpt-5.3-codex';
    const effort = params.effort || 'medium';
    const turnId = `turn-${++seq}`;
    const promptText = params.input?.[0]?.text || '';
    const turn = { threadId, turnId, model, effort, steered: [], interrupted: false };
    activeTurnsByThread.set(threadId, turn);

    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });

    const run = async () => {
      // Test helper: emit an explicit @node mention + effort tag to test 1-hop orchestrator autoDispatch & per-role effort
      const dispMatch = promptText.match(/MOCK_DISPATCH_NODE:([a-z0-9_-]+)/i);
      if (dispMatch && !promptText.includes('[Orchestrator (')) {
        const outText = `@${dispMatch[1]} run assigned slice (effort=${effort})`;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `msg-${turnId}`, delta: outText } });
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: outText } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
        activeTurnsByThread.delete(threadId);
        return;
      }
      if (promptText.includes('[Orchestrator (')) {
        const outText = `worker-ack (effort=${effort})`;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `msg-${turnId}`, delta: outText } });
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: outText } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
        activeTurnsByThread.delete(threadId);
        return;
      }

      // Handle Hub's read-only ephemeral context compression turns
      if (promptText.includes('[CONTEXT COMPRESSION HANDOFF')) {
        const compressed = [
          '### 🎯 원래 목표 & 진행 현황',
          '- 압축 인계 테스트 목표 요약',
          '- [x] 1단계 분석 완료',
          '- [ ] 2단계 최종 검증 대기',
          '',
          '### 📌 확정된 사실 · 핵심 증거',
          '- COMPRESSED_FACT_TOKEN_8842 (from AI compressor)',
          '',
          '### 🚫 실패한 시도 · 배제된 가설',
          '- 특이사항 없음',
          '',
          '### ➡️ 다음 세션에서 즉시 이어할 작업',
          '1. 2단계 최종 검증을 바로 실행하세요.',
        ].join('\n');
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: compressed },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: compressed } },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: turn.interrupted ? 'interrupted' : 'completed', items: [] } },
        });
        activeTurnsByThread.delete(threadId);
        return;
      }

      // Handle Hub's read-only independent adversarial Critic gate turns
      if (promptText.includes('[GOAL VERIFIER GATE')) {
        let verdictText = 'VERDICT: PASS\nAll requirements verified.';
        if (promptText.includes('CRITIC_REJECT_ONCE')) {
          criticRejectOnceCount += 1;
          if (criticRejectOnceCount === 1) {
            verdictText = 'VERDICT: RETRY\n1. Run final integration verification and include concrete evidence.';
          } else {
            verdictText = 'VERDICT: PASS\nFinal integration verification confirmed.';
          }
        } else if (promptText.includes('CRITIC_BLOCKED')) {
          verdictText = 'VERDICT: BLOCKED\nExternal login or permission is required.';
        }
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: verdictText },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: verdictText } },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: turn.interrupted ? 'interrupted' : 'completed', items: [] } },
        });
        activeTurnsByThread.delete(threadId);
        return;
      }

      const isZeroActionDeferralR1 =
        promptText.includes('ZERO_ACTION_DEFERRAL_ONCE') && promptText.includes('Round 1/');

      send({
        jsonrpc: '2.0',
        method: 'item/reasoning/summaryTextDelta',
        params: { threadId, turnId, itemId: `rs-${turnId}`, delta: `[${model}/${effort}] Analyzing...`, summaryIndex: 0 },
      });

      const cmdId = `cmd-${turnId}`;
      if (!isZeroActionDeferralR1) {
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { type: 'commandExecution', id: cmdId, command: `echo ${model}`, cwd: params.cwd || '/', status: 'inProgress' },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/commandExecution/outputDelta',
          params: { threadId, turnId, itemId: cmdId, delta: `${model}\n` },
        });
      }

      if (promptText.includes('TRIGGER_APPROVAL')) {
        const reqId = `srv-req-${++seq}`;
        const decision = await new Promise((resolve) => {
          pendingApprovals.set(reqId, resolve);
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'item/commandExecution/requestApproval',
            params: {
              kind: 'command',
              threadId,
              turnId,
              itemId: cmdId,
              startedAtMs: Date.now(),
              command: 'rm -rf ./tmp-cache',
              cwd: params.cwd || '/',
              reason: 'Clean temporary cache',
            },
          });
        });
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: `Approval decision=${decision?.decision}. ` },
        });
      }

      if (promptText.includes('TRIGGER_MODEL_NOT_FOUND')) {
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: turnId,
              status: 'failed',
              error: {
                message: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
                codexErrorInfo: 'modelNotFound',
              },
              items: [],
            },
          },
        });
        activeTurnsByThread.delete(threadId);
        return;
      }

      if (promptText.includes('TRIGGER_CYBER_POLICY')) {
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: 'Partial analysis before policy stop' },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: turnId,
              status: 'failed',
              error: {
                message: 'This content cannot be shown under cyber_policy (Daybreak).',
                codexErrorInfo: 'cyberPolicy',
              },
              items: [],
            },
          },
        });
        activeTurnsByThread.delete(threadId);
        return;
      }

      if (promptText.includes('TRIGGER_TRANSIENT_ONCE') && transientFailOnceCount === 0) {
        transientFailOnceCount += 1;
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: 'Partial before network drop' },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: turnId,
              status: 'failed',
              error: {
                message: 'Response stream disconnected unexpectedly',
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
              },
              items: [],
            },
          },
        });
        activeTurnsByThread.delete(threadId);
        return;
      }

      if (promptText.includes('WAIT_FOR_STEER_WITH_PRETEXT')) {
        const preId = `msg-pre-${turnId}`;
        const preText = '개입 이전 작업 설명입니다.';
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: preId, delta: preText },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', id: preId, text: preText } },
        });
        await new Promise((r) => setTimeout(r, 350));
      } else if (promptText.includes('WAIT_FOR_STEER')) {
        await new Promise((r) => setTimeout(r, 350));
      }

      if (promptText.includes('MULTI_ITEM')) {
        const firstId = `msg-part1-${turnId}`;
        const firstText = '첫 번째 중간 보고입니다.';
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: firstId, delta: firstText },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', id: firstId, text: firstText } },
        });
      }

      if (!isZeroActionDeferralR1) {
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: {
              type: 'commandExecution',
              id: cmdId,
              command: `echo ${model}`,
              cwd: params.cwd || '/',
              status: 'completed',
              exitCode: 0,
              durationMs: 12,
              aggregatedOutput: `${model}\n`,
            },
          },
        });
      }

      if (promptText.includes('VERIFY_CREATE_FILE_ON_ROUND_2') && promptText.includes('Round 2/')) {
        const cwd = params.cwd || threadCwds.get(threadId);
        if (cwd) {
          try {
            writeFileSync(join(cwd, 'verify-ok.txt'), 'ok\n');
          } catch {
            // ignore
          }
        }
      }

      const steerNote = turn.steered.length ? ` [steered: ${turn.steered.join('; ')}]` : '';
      const sbNote = promptText.includes('ECHO_SANDBOX') ? ` [sandbox=${params.sandboxPolicy?.type || 'unknown'}]` : '';
      const tierNote = promptText.includes('ECHO_TIER')
        ? ` [tier=${params.serviceTier || 'none'}|threadTier=${threadTiers.get(threadId) || 'none'}]`
        : '';
      let goalSuffix = '';
      let isStructuredGoalTest = false;
      if (promptText.includes('TRIGGER_GOAL_BLOCKED')) {
        isStructuredGoalTest = true;
        goalSuffix = '\n외부 계정 로그인이 필요합니다.\n<!-- GOAL_BLOCKED -->';
      } else if (promptText.includes('UNCHECKED_CLAIM_ONCE')) {
        isStructuredGoalTest = true;
        goalSuffix = promptText.includes('Round 1/')
          ? '\n- [x] 1단계 완료\n- [ ] 2단계 미완료\n<!-- GOAL_COMPLETE -->'
          : '\n- [x] 1단계 완료\n- [x] 2단계 완료\n<!-- GOAL_COMPLETE -->';
      } else if (promptText.includes('ZERO_ACTION_DEFERRAL_ONCE')) {
        isStructuredGoalTest = true;
        goalSuffix = promptText.includes('Round 1/')
          ? '\n계획을 정리했습니다. 이대로 진행할까요?\n<!-- GOAL_COMPLETE -->'
          : '\n- [x] 직접 실행 및 검증 완료\n<!-- GOAL_COMPLETE -->';
      } else if (promptText.includes('CRITIC_REJECT_ONCE')) {
        isStructuredGoalTest = true;
        goalSuffix = '\n- [x] 구현 및 검증 완료\n<!-- GOAL_COMPLETE -->';
      } else if (promptText.includes('VERIFY_CREATE_FILE_ON_ROUND_2')) {
        isStructuredGoalTest = true;
        goalSuffix = '\n- [x] 작업 완료\n<!-- GOAL_COMPLETE -->';
      } else if (promptText.includes('FINISH_ON_ROUND_2') && promptText.includes('Round 2/')) {
        goalSuffix = '\n<!-- GOAL_COMPLETE -->';
      }
      const relayMarker =
        promptText.includes('FINISH_RELAY_2') && promptText.includes('Turn 2/') ? '\n<!-- RELAY_DONE -->' : '';
      const echoPrompt = isStructuredGoalTest ? promptText.replace(/\r?\n/g, ' | ') : promptText;
      const finalText = `[${model}|effort=${effort}]${sbNote}${tierNote} MockCodex reply to "${echoPrompt}"${steerNote}${goalSuffix}${relayMarker}`;
      for (const ch of [finalText.slice(0, 18), finalText.slice(18)]) {
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `msg-${turnId}`, delta: ch },
        });
      }
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: { type: 'agentMessage', id: `msg-${turnId}`, text: finalText },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: turn.interrupted ? 'interrupted' : 'completed', items: [] } },
      });
      activeTurnsByThread.delete(threadId);
    };

    run().catch(() => {});
    return;
  }

  if (method === 'turn/steer') {
    const turn = activeTurnsByThread.get(params.threadId);
    if (turn && turn.turnId === params.expectedTurnId) {
      turn.steered.push(params.input?.[0]?.text || '');
      send({ jsonrpc: '2.0', id, result: { turnId: turn.turnId } });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'No matching active turn' } });
    }
    return;
  }

  if (method === 'turn/interrupt') {
    const turn = activeTurnsByThread.get(params.threadId);
    if (turn) turn.interrupted = true;
    if (method === 'review/start') {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Mock review/start unsupported' } });
    return;
  }

  if (method === 'thread/fork') {
    const newId = `thread-fork-${++seq}`;
    threadModels.set(newId, threadModels.get(params.threadId) || 'gpt-5.3-codex');
    send({ jsonrpc: '2.0', id, result: { thread: { id: newId } } });
    return;
  }

  if (method === 'thread/compact/start' || method === 'thread/revert' || method === 'thread/goal/set' || method === 'thread/goal/clear') {
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }

  if (method === 'skills/list') {
    send({ jsonrpc: '2.0', id, result: { data: [] } });
    return;
  }

  send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'review/start') {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Mock review/start unsupported' } });
    return;
  }

  if (method === 'thread/fork') {
    const newId = `thread-fork-${++seq}`;
    threadModels.set(newId, threadModels.get(params.threadId) || 'gpt-5.3-codex');
    send({ jsonrpc: '2.0', id, result: { thread: { id: newId } } });
    return;
  }

  if (method === 'thread/compact/start' || method === 'thread/revert' || method === 'thread/goal/set' || method === 'thread/goal/clear') {
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }

  if (method === 'skills/list') {
    send({ jsonrpc: '2.0', id, result: { data: [] } });
    return;
  }

  send({ jsonrpc: '2.0', id, result: {} });
});
