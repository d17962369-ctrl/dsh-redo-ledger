import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activeStageOf,
  applyCommandEvent,
  applyLedgerCommand,
  createLedgerState,
  foldLedgerFromEvents,
  renderRedoPrompt,
  renderStatus,
} from '../ledger.js'
import { apply } from '../index.js'

function run(state, input) {
  return applyLedgerCommand(state, input)
}

test('stage, checklist, tick and accept form a closed gate', () => {
  const state = createLedgerState()

  assert.equal(run(state, 'stage 切换 Runbook').ok, true)
  assert.equal(run(state, 'check 开写前停正向复制').ok, true)
  assert.equal(run(state, 'check 写停不超过 30 分钟').ok, true)

  const pending = run(state, 'accept')
  assert.equal(pending.ok, false)
  assert.match(pending.output, /还有 2 条验收项未勾选/)

  assert.equal(run(state, 'tick 1').ok, true)
  assert.match(run(state, 'tick 2').output, /已勾选/)
  assert.equal(run(state, 'accept').ok, true)
  assert.equal(activeStageOf(state).accepted, true)

  assert.equal(run(state, 'check 验收后才添加').ok, false)
  assert.equal(run(state, 'stage 切换后观察').ok, true)
  assert.equal(state.stages.length, 2)
  assert.equal(activeStageOf(state).id, 2)
})

test('a pending stage blocks starting the next stage', () => {
  const state = createLedgerState()
  assert.equal(run(state, 'stage 设计').ok, true)
  const next = run(state, 'stage 实施')
  assert.equal(next.ok, false)
  assert.match(next.output, /还没验收/)
  assert.equal(state.stages.length, 1)
})

test('redo records feedback, resets ticks, and reopens an accepted stage', () => {
  const state = createLedgerState()
  run(state, 'stage 设计')
  run(state, 'check 要求一')
  run(state, 'tick 1')
  run(state, 'accept 初步验收')

  const first = run(state, 'redo 上一版只改了措辞')
  assert.equal(first.ok, true)
  assert.equal(first.action.type, 'redo')
  assert.deepEqual(activeStageOf(state).attempts, [{ feedback: '上一版只改了措辞' }])
  assert.equal(activeStageOf(state).accepted, false)
  assert.equal(activeStageOf(state).checks[0].done, false)

  assert.equal(run(state, 'redo').action.attempt, 2)
  assert.equal(activeStageOf(state).attempts.length, 2)
  assert.match(renderStatus(state), /第 2 次：.*没有填写反馈/)
})

test('pin toggles and marks the stage as protected from compaction', () => {
  const state = createLedgerState()
  const on = run(state, 'pin on')
  assert.equal(on.ok, true)
  assert.equal(activeStageOf(state).pinned, true)
  assert.match(on.output, /不会成为本插件的压缩候选/)

  run(state, 'pin')
  assert.equal(activeStageOf(state).pinned, false)
  run(state, 'pin off')
  assert.equal(activeStageOf(state).pinned, false)
  assert.equal(run(state, 'pin maybe').ok, false)
})

test('importance can be set and rejects unknown values', () => {
  const state = createLedgerState()
  run(state, 'stage 设计')
  assert.equal(activeStageOf(state).importance, 'normal')
  assert.equal(run(state, 'importance low').ok, true)
  assert.equal(activeStageOf(state).importance, 'low')
  assert.equal(run(state, 'importance high').ok, true)
  assert.equal(activeStageOf(state).importance, 'high')
  assert.equal(run(state, 'importance unimportant').ok, false)
  assert.equal(activeStageOf(state).importance, 'high')
})

test('invalid inputs leave the state unchanged', () => {
  const state = createLedgerState()
  run(state, 'stage 设计')
  run(state, 'check 要求一')
  const before = JSON.stringify(state)
  assert.equal(run(state, 'tick 2').ok, false)
  assert.equal(run(state, 'nonsense').ok, false)
  assert.equal(run(state, 'stage').ok, false)
  assert.equal(JSON.stringify(state), before)
})

test('foldLedgerFromEvents ignores other events and commands', () => {
  const events = [
    { type: 'command/run', data: { name: 'compact', args: '' } },
    { type: 'command/run', data: { name: 'redo-ledger', args: ' stage 设计' } },
    { type: 'user/message', data: {} },
    { type: 'command/run', data: { name: 'redo-ledger', args: ' check 要求一' } },
    { type: 'command/run', data: { name: 'redo-ledger', args: ' redo 上次先写后验' } },
  ]
  const state = foldLedgerFromEvents(events)
  assert.equal(state.stages.length, 1)
  assert.equal(activeStageOf(state).name, '设计')
  assert.equal(activeStageOf(state).checks.length, 1)
  assert.deepEqual(activeStageOf(state).attempts, [{ feedback: '上次先写后验' }])
})

test('the redo prompt carries feedback, checklist and non-clear semantics', () => {
  const state = createLedgerState()
  run(state, 'stage 设计')
  run(state, 'check 验证全部序列')
  run(state, 'redo 漏了订单之外的序列')
  const prompt = renderRedoPrompt(state)
  assert.match(prompt, /用户明确要求整版重做/)
  assert.match(prompt, /漏了订单之外的序列/)
  assert.match(prompt, /验证全部序列/)
  assert.match(prompt, /不表示已清空或摘要历史/)
  assert.match(prompt, /不要把自己的推断写成用户说过的话/)
})

test('apply registers a command and redo calls agent.followup', async () => {
  let definition
  const ctx = {
    effect(callback) {
      return callback()
    },
    on() { return () => {} },
    commands: {
      register(input) {
        definition = input
        return () => {}
      },
    },
  }
  apply(ctx)
  assert.equal(definition.name, 'redo-ledger')
  assert.equal(definition.input.hint.startsWith('[help|status'), true)

  let followed = null
  const events = [
    { type: 'command/run', data: { name: 'redo-ledger', args: ' stage 设计' } },
    { type: 'command/run', data: { name: 'redo-ledger', args: ' redo 别再漏字段' } },
  ]
  const agent = {
    session: { readEvents: async () => events },
    followup(message) {
      followed = message
    },
  }
  const result = await definition.handler({
    rawInput: ' redo 别再漏字段',
    agent,
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  assert.equal(followed.role, 'user')
  assert.equal(followed.source.kind, 'user')
  assert.match(followed.content[0].text, /别再漏字段/)
  assert.equal(followed.content[0].text.split('别再漏字段').length - 1, 1,
    'the current command must be folded once, not twice')
  assert.match(result.text, /不会删除任何历史/)
})

test('a handler error result uses kind:error without following up', async () => {
  let definition
  apply({
    effect(callback) { return callback() },
    on() { return () => {} },
    commands: { register(input) { definition = input; return () => {} } },
  })
  let followed = false
  const result = await definition.handler({
    rawInput: ' tick 99',
    agent: {
      session: { readEvents: async () => [{ type: 'command/run', data: { name: 'redo-ledger', args: ' stage 设计' } }] },
      followup() { followed = true },
    },
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'error')
  assert.equal(followed, false)
})

test('fold records the seq of each redo so early-attempt compaction can keep the latest', () => {
  const state = foldLedgerFromEvents([
    { seq: 3, type: 'command/run', data: { name: 'redo-ledger', args: ' stage 设计' } },
    { seq: 7, type: 'command/run', data: { name: 'redo-ledger', args: ' redo 一' } },
    { seq: 11, type: 'command/run', data: { name: 'redo-ledger', args: ' redo 二' } },
  ])
  const s = activeStageOf(state)
  assert.equal(s.startSeq, 3)
  assert.deepEqual(s.attempts.map((a) => a.startSeq), [7, 11])
})

test('invariants are stored verbatim, shown, deduplicated, and survive fold', () => {
  const state = createLedgerState()
  const added = run(state, 'invariant 写停不得超过同一 T0 的 30 分钟硬上限')
  assert.equal(added.ok, true)
  assert.equal(state.invariants.length, 1)
  assert.match(renderStatus(state), /永久硬约束/)
  assert.match(renderStatus(state), /同一 T0 的 30 分钟硬上限/)
  assert.equal(run(state, 'invariant 写停不得超过同一 T0 的 30 分钟硬上限').ok, false)
  assert.match(run(state, 'invariant list').output, /同一 T0/)
  run(state, 'stage 设计')
  assert.match(renderRedoPrompt(state), /永久硬约束（原文，不参与摘要；任何阶段都必须遵守）/)
  assert.match(renderRedoPrompt(state), /同一 T0 的 30 分钟硬上限/)

  const folded = foldLedgerFromEvents([
    { seq: 3, type: 'command/run', data: { name: 'redo-ledger', args: ' invariant 不得丢失已确认订单' } },
  ])
  assert.deepEqual(folded.invariants, [{ text: '不得丢失已确认订单' }])
})

test('default-on ledger: first real user message opens stage #1 without a command', () => {
  const state = foldLedgerFromEvents([
    { seq: 4, type: 'user/message', data: { role: 'user', source: { kind: 'user' } } },
    { seq: 5, type: 'assistant/message', data: {} },
  ])

  assert.equal(state.stages.length, 1)
  assert.equal(state.activeId, 1)
  assert.equal(activeStageOf(state).name, '当前阶段')
  assert.equal(activeStageOf(state).startSeq, 4)
  assert.equal(activeStageOf(state).autoStarted, true)
})

test('default-on ledger: check and redo work on the automatic stage', () => {
  const state = foldLedgerFromEvents([
    { seq: 4, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 7, type: 'command/run', data: { name: 'redo-ledger', args: ' check 可回退' } },
    { seq: 9, type: 'command/run', data: { name: 'redo-ledger', args: ' redo 只改了措辞' } },
  ])
  const stage = activeStageOf(state)
  assert.equal(stage.id, 1)
  assert.equal(stage.checks[0].text, '可回退')
  assert.deepEqual(stage.attempts, [{ feedback: '只改了措辞', startSeq: 9 }])
  assert.equal(stage.startSeq, 4)
})

test('default-on ledger: a later stage command names the untouched automatic stage', () => {
  const state = foldLedgerFromEvents([
    { seq: 4, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 8, type: 'command/run', data: { name: 'redo-ledger', args: ' stage 接口设计' } },
  ])
  const stage = activeStageOf(state)
  assert.equal(state.stages.length, 1)
  assert.equal(stage.name, '接口设计')
  assert.equal(stage.autoStarted, false)
  assert.equal(stage.startSeq, 4)

  const viaState = foldLedgerFromEvents([{ seq: 4, type: 'user/message', data: { source: { kind: 'user' } } }])
  const viaApply = applyCommandEvent(viaState, ' stage 接口设计', 8)
  assert.equal(viaApply.ok, true)
  assert.equal(viaApply.action, undefined)
  assert.equal(activeStageOf(viaState).name, '接口设计')
  assert.equal(activeStageOf(viaState).startSeq, 4)
})

test('default-on ledger does not invent a stage from context events or before an explicit stage', () => {
  const contextOnly = foldLedgerFromEvents([
    { seq: 1, type: 'user/message', data: { source: { kind: 'runtime-context' } } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'time-context' } } },
  ])
  assert.equal(contextOnly.stages.length, 0)

  const explicitFirst = foldLedgerFromEvents([
    { seq: 1, type: 'command/run', data: { name: 'redo-ledger', args: ' stage 先立阶段' } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'user' } } },
  ])
  assert.equal(activeStageOf(explicitFirst).name, '先立阶段')
  assert.equal(activeStageOf(explicitFirst).startSeq, 1)
  assert.equal(activeStageOf(explicitFirst).autoStarted, undefined)
})
