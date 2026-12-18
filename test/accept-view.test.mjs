import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { loadAlignmentView } from '../view-cache.js'

test('accept 收口且 >=3 次废案时预生成并缓存对齐视图', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'redo-ledger-accept-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const commands = [
      ' stage 验收测试', ' check 测试通过', ' redo 废案一', ' redo 废案二',
      ' redo 废案三', ' tick 1',
    ].map((args, i) => ({ seq: i * 10 + 10, type: 'command/run', data: { name: 'redo-ledger', args, commandId: `c${i}` } }))
    const events = [
      ...commands,
      { seq: 12, type: 'user/message', data: { content: [{ type: 'text', text: '原始任务' }] } },
      { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧版回答' }] } } },
    ].sort((a, b) => a.seq - b.seq)
    // The accept event is current, and must carry an id matching invocation.
    events.push({ seq: 80, type: 'command/run', data: { name: 'redo-ledger', args: ' accept 最终', commandId: 'accept-current' } })
    const session = {
      id: 'session-accept-test',
      header: {},
      async readEvents() { return events },
      requestContext() { return { provider: 'p', model: 'm', contextWindow: 1000 } },
      requestHeader() { return undefined },
    }
    const agent = { status: 'idle', session, options: {}, followup() {} }
    const llm = {
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: '## 对齐视图\n- 对 A 的违判定' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    let definition
    const ctx = {
      get(key) { return key === 'llm' ? llm : undefined },
      effect(fn) { return fn() },
      on() { return () => {} },
      commands: { register(d) { definition = d; return () => {} } },
    }
    apply(ctx, {})
    const result = await definition.handler({
      rawInput: ' accept 最终',
      agent,
      commandId: 'accept-current',
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已预生成并缓存.*对齐视图/)
    const saved = await loadAlignmentView(path.join(root, 'redo-ledger', 'views'), 'session-accept-test', 1, { startSeq: 10, acceptedSeq: 80 })
    assert.ok(saved, 'view must be cached under the accepted event seq')
    assert.equal(saved.scope, 'early')
    assert.match(saved.text, /对 A 的违判定/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await fs.rm(root, { recursive: true, force: true })
  }
})
