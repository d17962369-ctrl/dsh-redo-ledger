/**
 * dsh-redo-ledger — a host-only DSH command plugin for explicit redo bookkeeping.
 *
 * The command is intentionally not a compactor: it records stage checks,
 * rejected attempts and a user-controlled pin flag from command/run records,
 * and sends a model-visible redo follow-up when the user asks for one.
 */

import { randomUUID } from 'node:crypto'
import { applyLedgerCommand, foldLedgerFromEvents, renderRedoPrompt } from './ledger.js'

export const name = 'redo-ledger'
export const inject = ['commands']

function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

async function handleCommand(invocation) {
  let events
  try {
    events = await invocation.agent.session.readEvents()
  } catch (error) {
    return { kind: 'error', text: `redo-ledger: 无法读取会话记录：${error instanceof Error ? error.message : String(error)}` }
  }

  let state = foldLedgerFromEvents(events)
  let result
  try {
    result = applyLedgerCommand(state, invocation.rawInput)
  } catch (error) {
    return { kind: 'error', text: `redo-ledger: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (!result.ok) return { kind: 'error', text: result.output }

  if (result.action?.type === 'redo') {
    if (invocation.signal.aborted) {
      return { kind: 'error', text: 'redo-ledger: 已记录作废，但命令已被取消；重做提示未发送。' }
    }
    const prompt = renderRedoPrompt(state)
    try {
      invocation.agent.followup(makeUserMessage(prompt))
    } catch (error) {
      return {
        kind: 'error',
        text: `${result.output}\n但重做提示发送失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return { kind: 'success', text: `${result.output}\n已把重做提示发给模型；本次不会删除任何历史。` }
  }

  return { kind: 'success', text: result.output }
}

export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    definitionId: 'dsh-redo-ledger',
    name: 'redo-ledger',
    description: '记录阶段验收清单、废案反馈和重点标记；redo 时发送显式重做提示',
    input: {
      hint: '[help|status|stage <名称>|check <要求>|tick <n>|untick <n>|accept [备注]|pin [on|off]|redo [反馈]]',
    },
    handler: handleCommand,
  }), 'redo-ledger command')
}
