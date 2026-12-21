import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

function commandsForOneCompleteStage() {
  // stage start=1, next stage start=10
  const a = [
    ' stage Alpha',
    ' check 要求一',
    ' check 要求二',
    ' redo 反馈一',
    ' redo 反馈二',
    ' redo 反馈三',
    ' tick 1',
    ' tick 2',
    ' accept 验收通过',
    ' stage Beta',
  ]
  return a.map((args, i) => ({ seq: i + 1, type: 'command/run', data: { name: 'redo-ledger', args, commandId: `c${i + 1}` } }))
}

function makeHarness(totalTokens = 9000) {
  let nextSeq = 100
  const events = commandsForOneCompleteStage()
  // Text messages used by restore's transcript reconstruction.
  events.push({ seq: 2.5, type: 'user/message', data: { content: [{ type: 'text', text: '测试任务' }] } })
  events.push({ seq: 3.5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '测试回答' }] } } })
  events.push({ seq: 4.5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '测试补充' }] } } })
  let surface = [2.5, 3.5, 4.5]
  const weights = new Map([[2.5, 1000], [3.5, 1000], [4.5, 1000]])
  const appends = []
  let total = totalTokens
  let commandCount = 0
  const forkCalls = []

  const session = {
    id: 's1',
    surface: { get nodes() { return surface } },
    async readEvents() { return events },
    requestContext() { return { provider: 'p', model: 'm', contextWindow: 10000 } },
    requestHeader() { return undefined },
    append(...args) {
      const [type, data, opts] = args
      const seq = nextSeq++
      appends.push({ type, data, opts, seq })
      events.push({ seq, type, data, ...(opts ?? {}) })
      if (opts?.surfaceOp?.op === 'replace') {
        const at = surface.indexOf(opts.surfaceOp.startSeq)
        const remain = surface.filter((s) => s < opts.surfaceOp.startSeq || s > opts.surfaceOp.endSeq)
        // for this test all replaced nodes are contiguous; put summary at the start position
        if (at >= 0) remain.splice(at, 0, seq)
        surface = remain
        const text = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
        weights.set(seq, Math.max(1, Math.ceil(text.length / 10)))
        total = 500
      }
      return { seq, type, data, ...(opts ?? {}) }
    },
  }
  const agent = { status: 'idle', session, options: {}, followup() {} }
  const meter = {
    measure() {
      return {
        totalTokens: total,
        surfaceTokens: total,
        nodes: surface.map((seq) => ({ seq, heuristicTokens: weights.get(seq) ?? 0 })),
      }
    },
    contextPressure() { return { pressureTokens: total, contextWindow: 10000 } },
    estimateMessage(message) {
      const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
      return Math.ceil(text.length / 10)
    },
  }
  let definition
  const ctx = {
    get(key) {
      if (key === 'tokenMeter') return meter
      if (key === 'sessionController') {
        return { async fork(request) { forkCalls.push(request); return { sessionId: 's1-forked' } } }
      }
      return undefined
    },
    effect(fn) { return fn() },
    on() { return () => {} },
    commands: { register(d) { definition = d; return () => {} } },
  }
  apply(ctx, { thresholdRatio: 0.8 })
  return {
    definition, agent, appends, session, events, forkCalls, ctx,
    invoke: (rawInput) => {
      // The real command registry appends command/run before calling the handler.
      const commandId = `cmd-${++commandCount}`
      events.push({ seq: 99, type: 'command/run', data: { name: 'redo-ledger', args: rawInput, commandId } })
      return definition.handler({ rawInput, agent, commandId, signal: new AbortController().signal })
    },
  }
}

test('compact --force 用自定义 view 做完整替换事务（不是 official compactRegion）', async () => {
  const h = makeHarness(9000)
  const inv = await h.invoke(' invariant 不得丢失已确认订单')
  assert.equal(inv.kind, 'success', inv.text)
  const result = await h.invoke(' compact --force')
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(h.appends.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])

  const start = h.appends[0].data
  const summary = h.appends[1].data
  const message = h.appends[2]
  assert.equal(start.turn, null)
  assert.equal('turn' in summary, false, 'compaction/summary must not contain turn')
  assert.deepEqual(summary.shadowedRange, { start: 2.5, end: 4.5 })
  assert.deepEqual(summary.shadowedSeqs, [2.5, 3.5, 4.5])
  assert.equal(summary.provider, 'redo-ledger/mechanical')
  assert.equal(summary.llmStreamCall, undefined)
  assert.equal(message.data.source.kind, 'compact-checkpoint')
  assert.equal(message.data.source.compactionId, summary.compactionId)
  assert.match(message.data.content[0].text, /阶段验收清单（原样保留，权威）/)
  assert.match(message.data.content[0].text, /\[x\] 要求一/)
  assert.match(message.data.content[0].text, /\[x\] 要求二/)
  assert.match(message.data.content[0].text, /永久硬约束（原文，权威）/)
  assert.match(message.data.content[0].text, /不得丢失已确认订单/)
  assert.deepEqual(message.opts.surfaceOp, { op: 'replace', startSeq: 2.5, endSeq: 4.5 })
  assert.deepEqual(message.opts.sourceEventSeqs, [100, 101, 2.5, 3.5, 4.5])
  assert.equal(h.session.surface.nodes.length, 1)
  assert.match(result.text, /9000 → 500/) // before total is harness total, after is 500
  assert.match(result.text, /mechanical/)

  // Text-level restore: replace the archived checkpoint with the original text.
  const checkpointSeq = h.session.surface.nodes[0]
  const restored = await h.invoke(' restore 1 --text')
  assert.equal(restored.kind, 'success', restored.text)
  const last = h.appends[h.appends.length - 1]
  assert.equal(last.type, 'user/message')
  assert.deepEqual(last.opts.surfaceOp, { op: 'replace', startSeq: checkpointSeq, endSeq: checkpointSeq })
  assert.match(last.data.content[0].text, /原用户\/助手文本拼回/)
  assert.match(last.data.content[0].text, /测试任务/)
  assert.match(last.data.content[0].text, /测试回答/)
})

test('compact --mechanical 是不调用 LLM 的确定性 masking 基线', async () => {
  const h = makeHarness(9000)
  const originalGet = h.ctx.get
  let llmCalls = 0
  h.ctx.get = (key) => key === 'llm'
    ? { stream() { llmCalls += 1; throw new Error('must not be called') } }
    : originalGet(key)
  const result = await h.invoke(' compact --force --mechanical')
  assert.equal(result.kind, 'success', result.text)
  assert.equal(llmCalls, 0)
  assert.equal(h.appends[1].data.provider, 'redo-ledger/mechanical')
  assert.match(h.appends[2].data.content[0].text, /适用边界与未判定/)
  assert.match(result.text, /mechanical/)
})

test('压缩节省不足默认 10% 时跳过，不写任何 compaction 事件', async () => {
  const h = makeHarness(9000)
  const huge = '硬'.repeat(30000)
  const inv = await h.invoke(` invariant ${huge}`)
  assert.equal(inv.kind, 'success', inv.text)
  const result = await h.invoke(' compact --force --mechanical')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /未达到至少 10% 的节省门槛/)
  assert.equal(h.appends.length, 0)
})

test('restore 默认走 sessionController.fork，创建精确回滚分支而不改当前 surface', async () => {
  const h = makeHarness(9000)
  await h.invoke(' compact --force')
  const startSeq = h.appends[0].seq
  const surfaceBefore = [...h.session.surface.nodes]
  const appendCount = h.appends.length
  const result = await h.invoke(' restore 1')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /精确回滚分支 s1-forked/)
  assert.deepEqual(h.forkCalls, [{ sessionId: 's1', atSeq: startSeq - 2 }])
  assert.deepEqual(h.session.surface.nodes, surfaceBefore)
  assert.equal(h.appends.length, appendCount)
  assert.equal(h.events.at(-1).type, 'command/run')
})

test('同一会话有未闭合的 compaction 事务时 compact 拒绝并发写入', async () => {
  const h = makeHarness(9000)
  h.events.push({ seq: 88, type: 'compaction/start', data: { compactionId: 'other-running' } })
  const result = await h.invoke(' compact --force')
  assert.equal(result.kind, 'error', result.text)
  assert.match(result.text, /未闭合的 compaction 事务/)
  assert.equal(h.appends.length, 0)
})

test('compact 在阈值未到且无 --force 时不写任何事件', async () => {
  const h = makeHarness(5000)
  // harness returns total 5000 but contextWindow is 10000; threshold=8000 → no compaction.
  const result = await h.invoke(' compact')
  assert.equal(result.kind, 'success', result.text)
  assert.equal(h.appends.length, 0)
  assert.match(result.text, /压力未到阈值/)
})

test('compact dry-run 只报告候选，不调用 LLM 也不写事件', async () => {
  const h = makeHarness(9000)
  const result = await h.invoke(' compact --dry-run')
  assert.equal(result.kind, 'success', result.text)
  assert.equal(h.appends.length, 0)
  assert.match(result.text, /候选阶段/)
  assert.match(result.text, /#1「Alpha」/)
})

test('逐废案早段压缩：只替换最新一次尝试之前的内容，保留最新回答', async () => {
  const h = makeHarness(9000)
  // A node that belongs to the latest attempt / accepted state and must stay.
  h.session.surface.nodes.push(7.5)
  h.events.push({ seq: 7.5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最新尝试全文' }] } } })

  const result = await h.invoke(' compact --force')
  assert.equal(result.kind, 'success', result.text)
  const summary = h.appends[1].data
  assert.deepEqual(summary.shadowedSeqs, [2.5, 3.5, 4.5])
  assert.deepEqual(summary.shadowedRange, { start: 2.5, end: 4.5 })
  assert.ok(h.session.surface.nodes.includes(7.5), '最新回答 node 不能从 surface 删除')
  assert.equal(h.session.surface.nodes.length, 2)
  assert.match(h.appends[2].data.content[0].text, /反馈一/)
  assert.match(h.appends[2].data.content[0].text, /反馈二/)
  assert.doesNotMatch(h.appends[2].data.content[0].text, /反馈三/)
  assert.match(result.text, /保留最新第 3 次/)

  const appendCount = h.appends.length
  const again = await h.invoke(' compact --force')
  assert.equal(again.kind, 'success', again.text)
  assert.equal(h.appends.length, appendCount, '第二次 compact 不能继续压缩留存的最后一份尝试')
  assert.match(again.text, /较早废案 surface 范围/)
  assert.ok(h.session.surface.nodes.includes(7.5))
})
