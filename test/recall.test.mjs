import assert from 'node:assert/strict'
import test from 'node:test'
import { foldLedgerFromEvents } from '../ledger.js'
import { attemptRanges, findFuzzyMatch, recallBlockForEvent, recallStageText } from '../recall.js'

function command(seq, args) {
  return { seq, type: 'command/run', data: { name: 'redo-ledger', args, commandId: `c${seq}` } }
}

function user(seq, text) {
  return { seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }
}

function assistant(seq, text) {
  return { seq, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } } }
}

const events = [
  command(1, ' stage 阶段一'),
  command(2, ' check 要求一'),
  user(3, '原始问题：数据库怎么切？'),
  assistant(4, '回答一：先切库再停写'),
  command(5, ' redo 反馈一：方案错误'),
  user(6, '重做提示：请给出完整新版'),
  assistant(7, '回答二：先停写再切库'),
  command(8, ' redo 反馈二：不完整'),
  assistant(9, '回答三：带校验的切换'),
  command(10, ' redo 反馈三：少回退'),
  command(11, ' tick 1'),
  command(12, ' accept 验收通过'),
  command(13, ' stage 阶段二'),
]
const state = foldLedgerFromEvents(events)

test('index manifest lists the three rejected-attempt ranges and the final segment', () => {
  const ranges = attemptRanges(state, events, state.stages[0])
  assert.deepEqual(ranges.slice(0, 3).map((range) => [range.startSeq, range.endSeq]), [[1, 4], [5, 7], [8, 9]])
  assert.deepEqual(ranges[3], { index: null, feedback: '最后一次 redo 之后至阶段结束（不是被标为废案的那一次）', startSeq: 10, endSeq: 12, messages: 0, chars: 0 })

  const result = recallStageText(state, events, { stage: 1 })
  assert.equal(result.ok, true)
  assert.match(result.text, /原文范围：seq 1\.\.12/)
  assert.match(result.text, /尝试 #1.*反馈一：方案错误.*seq 1\.\.4/)
  assert.match(result.text, /尝试 #2.*seq 5\.\.7/)
  assert.match(result.text, /尝试 #3.*seq 8\.\.9/)
  assert.match(result.text, /不修改会话/)
})

test('attempt returns the rejected answer, not the current archive or another attempt', () => {
  const first = recallStageText(state, events, { stage: 1, attempt: 1 })
  assert.equal(first.ok, true)
  assert.match(first.text, /回答一：先切库再停写/)
  assert.doesNotMatch(first.text, /回答二/)
  const second = recallStageText(state, events, { stage: '阶段一', attempt: 2 })
  assert.match(second.text, /回答二：先停写再切库/)
  assert.doesNotMatch(second.text, /回答一/)
  assert.doesNotMatch(second.text, /回答三/)
})

test('query and explicit seq ranges recall targeted excerpts from the log', () => {
  const found = recallStageText(state, events, { stage: 1, query: '回答三' })
  assert.equal(found.ok, true)
  assert.match(found.text, /命中 1 条/)
  assert.match(found.text, /seq 9 · ASSISTANT/)
  assert.match(found.text, /回答三：带校验的切换/)

  const missing = recallStageText(state, events, { stage: 1, query: '不存在的词' })
  assert.match(missing.text, /没有命中/)

  const exact = recallStageText(state, events, { stage: 1, startSeq: 7, endSeq: 7 })
  assert.match(exact.text, /回答二：先停写再切库/)
  assert.doesNotMatch(exact.text, /原始问题/)
})

test('invalid stage, attempt or out-of-stage range is rejected without side effects', () => {
  assert.equal(recallStageText(state, events, { stage: 99 }).ok, false)
  assert.equal(recallStageText(state, events, { stage: 1, attempt: 9 }).ok, false)
  assert.equal(recallStageText(state, events, { stage: 1, startSeq: 99, endSeq: 100 }).ok, false)
  const second = recallStageText(state, events, { stage: 2 })
  assert.equal(second.ok, true)
  assert.match(second.text, /阶段 #2「阶段二」/)
})

test('compact-checkpoint summary nodes are not treated as original text', () => {
  const event = {
    seq: 4,
    type: 'user/message',
    data: { source: { kind: 'compact-checkpoint', compactionId: 'x' }, content: [{ type: 'text', text: 'summary' }] },
  }
  assert.equal(recallBlockForEvent(event), null)
  assert.equal(recallBlockForEvent(events[2]).text, '原始问题：数据库怎么切？')
})

test('query labels hits from every attempt and warns when a keyword matches several versions', () => {
  const multiEvents = [
    command(1, ' stage 阶段一'),
    command(2, ' check 要求一'),
    user(3, '旧稿：只读点验安排在 00:30。'),
    assistant(4, '旧稿回答，没有关键词。'),
    command(5, ' redo 反馈一：旧稿被否'),
    user(6, '重做提示'),
    assistant(7, '过渡稿：只读点验在 00:45。'),
    command(8, ' redo 反馈二：过渡稿被否'),
    command(9, ' redo 反馈三：再过一次'),
    assistant(10, '最终稿：只读点验在 00:30–00:59。'),
    command(11, ' tick 1'),
    command(12, ' accept 验收通过'),
    command(13, ' stage 阶段二'),
  ]
  const multiState = foldLedgerFromEvents(multiEvents)
  const found = recallStageText(multiState, multiEvents, { stage: 1, query: '只读点验' })
  assert.equal(found.ok, true)
  assert.match(found.text, /命中 3 条消息/)
  assert.match(found.text, /\[seq 3 · USER · 尝试 #1（被第 1 次 redo 否决，旧尝试）\]/)
  assert.match(found.text, /\[seq 7 · ASSISTANT · 尝试 #2（被第 2 次 redo 否决，旧尝试）\]/)
  assert.match(found.text, /\[seq 10 · ASSISTANT · 最后一次 redo 之后至阶段结束（最终段）\]/)
  assert.match(found.text, /这些命中来自多个历史段/)
  assert.match(found.text, /问最终\/当前方案时优先“最后一次 redo 之后至阶段结束（最终段）”/)
})

test('query without stage searches all stages and labels each hit with stage + segment', () => {
  const withStageTwo = [...events, user(14, '阶段二的新回答：继续补全。')]
  const found = recallStageText(state, withStageTwo, { query: '回答' })
  assert.equal(found.ok, true)
  assert.match(found.text, /全阶段原文检索/)
  assert.match(found.text, /命中 4 条消息/)
  assert.match(found.text, /阶段 #1「阶段一」.*尝试 #1/)
  assert.match(found.text, /阶段 #2「阶段二」.*最后一次 redo 之后至阶段结束（最终段）/)
  assert.match(found.text, /seq 14 · USER/)

  const missing = recallStageText(state, withStageTwo, { query: '完全不存在的词组' })
  assert.equal(missing.ok, true)
  assert.match(missing.text, /没有命中/)

  const noSelector = recallStageText(state, withStageTwo, {})
  assert.equal(noSelector.ok, false)
  assert.match(noSelector.text, /可只传 query 在全会话原文中检索/)
})

test('zero literal hits trigger bounded fuzzy fallback and mark candidates as approximate', () => {
  const fuzzyEvents = [
    command(1, ' stage 阶段一'),
    user(3, '旧稿：只读点验安排在 00:30。'),
  ]
  const fuzzyState = foldLedgerFromEvents(fuzzyEvents)
  assert.ok(findFuzzyMatch('旧稿：只读点验安排在 00:30。', '只读点检').similarity >= 0.6)

  const scoped = recallStageText(fuzzyState, fuzzyEvents, { stage: 1, query: '只读点检' })
  assert.equal(scoped.ok, true)
  assert.match(scoped.text, /字面命中 0 条，已自动启动模糊匹配/)
  assert.match(scoped.text, /近似 \d+%/)
  assert.match(scoped.text, /只读点验/)

  const all = recallStageText(fuzzyState, fuzzyEvents, { query: '只读点检' })
  assert.equal(all.ok, true)
  assert.match(all.text, /全阶段原文检索/)
  assert.match(all.text, /已自动启动模糊匹配/)
  assert.match(all.text, /阶段 #1「阶段一」/)
  assert.match(all.text, /近似 \d+%/)

  const literal = recallStageText(fuzzyState, fuzzyEvents, { stage: 1, query: '只读点验' })
  assert.doesNotMatch(literal.text, /模糊匹配/)
  assert.doesNotMatch(literal.text, /近似 \d+%/)
})
