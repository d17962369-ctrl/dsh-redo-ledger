import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAlignmentPrompt,
  buildChecklistAppendix,
  buildInvariantsAppendix,
  buildMechanicalView,
  collectStageTranscript,
  isStageContentEvent,
  nextStageStartSeq,
  openCompactionId,
  orderCompressibleStages,
  stageSurfaceNodes,
  VIEW_PROMPT_VERSION,
} from '../v06.js'

function stage(over = {}) {
  return {
    id: 1,
    name: '设计',
    accepted: true,
    pinned: false,
    attempts: [{ feedback: '原因一' }, { feedback: '原因二' }, { feedback: '原因三' }],
    checks: [{ text: '要求一', done: true }],
    acceptedNote: '验收通过',
    startSeq: 10,
    ...over,
  }
}

test('候选过滤：<=2、pin、未验收、当前阶段均不在候选', () => {
  const state = {
    activeId: 5,
    stages: [
      stage({ id: 1 }),
      stage({ id: 2, attempts: [{}, {}] }),
      stage({ id: 3, pinned: true }),
      stage({ id: 4, accepted: false }),
      stage({ id: 5 }),
    ],
  }
  assert.deepEqual(orderCompressibleStages(state).map((s) => s.id), [1])
})

test('候选排序：低重要度在前；同重要度旧阶段在前；默认重要度未知按 high', () => {
  const state = {
    activeId: 99,
    stages: [
      stage({ id: 1, importance: 'high' }),
      stage({ id: 2, importance: 'low' }),
      stage({ id: 3, importance: 'normal' }),
      stage({ id: 4 }),
    ],
  }
  const order = orderCompressibleStages(state)
  assert.deepEqual(order.map((s) => s.id), [2, 3, 1, 4])
  assert.equal(order.at(-1)._importance, 'high')
})

test('surface 选择只包含该阶段在原 seq 范围中的节点', () => {
  // Example after prior replacement: 800 is a summary node from stage 1.
  const nodes = [1, 800, 20, 21, 30, 31, 900, 40]
  assert.deepEqual(stageSurfaceNodes(nodes, 20, 40), [20, 21, 30, 31])
  assert.deepEqual(stageSurfaceNodes(nodes, 20, 20), [])
})

test('之前的 system 刷新与 compact-checkpoint 摘要不算该阶段内容', () => {
  assert.equal(isStageContentEvent({ type: 'system/message' }), false)
  assert.equal(isStageContentEvent({ type: 'user/message', data: { source: { kind: 'compact-checkpoint' } } }), false)
  assert.equal(isStageContentEvent({ type: 'user/message', data: { source: { kind: 'user' } } }), true)
  assert.equal(isStageContentEvent({ type: 'assistant/message' }), true)
  assert.equal(isStageContentEvent({ type: 'tool/result' }), true)
})

test('nextStageStartSeq uses the following stage boundary', () => {
  const state = {
    stages: [stage({ id: 1, startSeq: 10 }), stage({ id: 2, startSeq: 50 })],
  }
  assert.equal(nextStageStartSeq(state, 1), 50)
  assert.equal(nextStageStartSeq(state, 2), undefined)
  assert.equal(nextStageStartSeq(state, 99), undefined)
})

test('stage transcript collects user and assistant text, skipping thinking and tools', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '任务' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [
      { type: 'reasoning', text: '不要读' },
      { type: 'text', text: '回答一' },
    ] } } },
    { seq: 3, type: 'tool/result', data: {} },
    { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: '反馈' }] } },
    { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回答二' }] } } },
  ]
  assert.equal(collectStageTranscript(events, 1, 5), 'USER:\n任务\n\nASSISTANT:\n回答一\n\nUSER:\n反馈')
})

test('alignment prompt includes feedback, checklist, transcript, and no-invention rule', () => {
  const prompt = buildAlignmentPrompt(stage(), 1, 'raw transcript')
  assert.match(prompt, /阶段对齐视图/)
  assert.match(prompt, /原因一/)
  assert.match(prompt, /要求一/)
  assert.match(prompt, /raw transcript/)
  assert.match(prompt, /未判定/)
  assert.match(prompt, /不要编造原因/)
  assert.match(prompt, /每个“违”和“共同错误”都必须附可核对的证据/)
  assert.match(prompt, /证据：用户反馈第 N 条/)
  assert.match(prompt, /适用：<版本或阶段范围>/)
  assert.match(prompt, /前提\/例外：<原文条件>/)
  assert.match(prompt, /## 适用边界与未判定/)
  assert.equal(VIEW_PROMPT_VERSION, 3)
})

test('mechanical view is explicitly not semantic alignment', () => {
  const view = buildMechanicalView(stage(), '最后的答案')
  assert.match(view, /不是语义对齐/)
  assert.match(view, /第 1 次：原因一/)
  assert.match(view, /最后的答案/)
  assert.match(view, /适用边界与未判定/)
})

test('early-attempt prompt keeps checklist and excludes the kept latest attempt or acceptance', () => {
  const base = stage()
  const earlyStage = { ...base, attempts: base.attempts.slice(0, 2), accepted: false, acceptedNote: null }
  const prompt = buildAlignmentPrompt(earlyStage, 1, 'early transcript', { early: true })
  assert.match(prompt, /较早废案归档器/)
  assert.match(prompt, /最新一份尝试全文/)
  assert.match(prompt, /不要编造“已验收成功方案”/)
  assert.match(prompt, /验收清单（会在视图后由系统原样保留/)
  assert.match(prompt, /要求一/)
  const view = buildMechanicalView(earlyStage, '', { early: true })
  assert.match(view, /较早废案归档/)
  assert.match(view, /第 2 次：原因二/)
  assert.doesNotMatch(view, /原因三/)
  assert.doesNotMatch(view, /验收清单/)
  const appendix = buildChecklistAppendix(earlyStage)
  assert.match(appendix, /阶段验收清单（原样保留，权威）/)
  assert.match(appendix, /要求一/)
  assert.equal(buildChecklistAppendix({ ...earlyStage, checks: [] }), '')
})

test('later checklist reference raises normal importance to high, but a user override wins', () => {
  const referenced = stage({ id: 1, name: '认证方案', importance: 'normal' })
  const state = {
    activeId: 99,
    stages: [
      referenced,
      stage({ id: 2, name: '实施', checks: [{ text: '实施前核对认证方案', done: true }] }),
    ],
  }
  let order = orderCompressibleStages(state)
  assert.equal(order.find((s) => s.id === 1)._importance, 'high')
  assert.equal(order.find((s) => s.id === 1)._importanceReason, 'referenced-by-later-stage')

  state.stages[0] = { ...referenced, importance: 'low', importanceSetByUser: true }
  order = orderCompressibleStages(state)
  assert.equal(order.find((s) => s.id === 1)._importance, 'low')
})

test('an open compaction transaction blocks another compaction until its end', () => {
  assert.equal(openCompactionId([
    { type: 'compaction/start', data: { compactionId: 'a' } },
    { type: 'compaction/end', data: { compactionId: 'a' } },
  ]), null)
  assert.equal(openCompactionId([
    { type: 'compaction/start', data: { compactionId: 'a' } },
    { type: 'compaction/end', data: { compactionId: 'a' } },
    { type: 'compaction/start', data: { compactionId: 'b' } },
  ]), 'b')
})

test('permanent invariants are replayed verbatim in the archive appendix', () => {
  assert.equal(buildInvariantsAppendix({ invariants: [] }), '')
  const appendix = buildInvariantsAppendix({ invariants: [
    { text: '写停不得超过同一 T0 的 30 分钟硬上限' },
    { text: '不得丢失任何已确认订单' },
  ] })
  assert.match(appendix, /## 永久硬约束（原文，权威）/)
  assert.match(appendix, /写停不得超过同一 T0 的 30 分钟硬上限/)
  assert.match(appendix, /不得丢失任何已确认订单/)
  assert.match(appendix, /不是模型摘要/)
})
