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
  events.push({ seq: 4.5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '测试回答' }] } } })
  let surface = [2, 3, 4]
  const weights = new Map([[2, 1000], [3, 1000], [4, 1000]])
  const appends = []
  let total = totalTokens
  let commandCount = 0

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
    get(key) { return key === 'tokenMeter' ? meter : undefined },
    effect(fn) { return fn() },
    on() { return () => {} },
    commands: { register(d) { definition = d; return () => {} } },
  }
  apply(ctx, { thresholdRatio: 0.8 })
  return {
    definition, agent, appends, session, events,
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
  const result = await h.invoke(' compact --force')
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(h.appends.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])

  const start = h.appends[0].data
  const summary = h.appends[1].data
  const message = h.appends[2]
  assert.equal(start.turn, null)
  assert.equal('turn' in summary, false, 'compaction/summary must not contain turn')
  assert.deepEqual(summary.shadowedRange, { start: 2, end: 4 })
  assert.deepEqual(summary.shadowedSeqs, [2, 3, 4])
  assert.equal(summary.provider, 'redo-ledger/mechanical')
  assert.equal(summary.llmStreamCall, undefined)
  assert.equal(message.data.source.kind, 'compact-checkpoint')
  assert.equal(message.data.source.compactionId, summary.compactionId)
  assert.deepEqual(message.opts.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 4 })
  assert.deepEqual(message.opts.sourceEventSeqs, [100, 101, 2, 3, 4])
  assert.equal(h.session.surface.nodes.length, 1)
  assert.match(result.text, /9000 → 500/) // before total is harness total, after is 500
  assert.match(result.text, /mechanical/)

  // Text-level restore: replace the archived checkpoint with the original text.
  const checkpointSeq = h.session.surface.nodes[0]
  const restored = await h.invoke(' restore 1')
  assert.equal(restored.kind, 'success', restored.text)
  const last = h.appends[h.appends.length - 1]
  assert.equal(last.type, 'user/message')
  assert.deepEqual(last.opts.surfaceOp, { op: 'replace', startSeq: checkpointSeq, endSeq: checkpointSeq })
  assert.match(last.data.content[0].text, /原始的用户\/助手文本拼回/)
  assert.match(last.data.content[0].text, /测试任务/)
  assert.match(last.data.content[0].text, /测试回答/)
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
