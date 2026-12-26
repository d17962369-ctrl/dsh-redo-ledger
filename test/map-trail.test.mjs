import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// Load the browser factory with a tiny stub and expose its pure map helpers
// to tests. Nothing here executes React or touches a document.
const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
const marker = "return { inject: ['slots', 'sessions'], apply }"
const instrumented = source.replace(marker, "return { inject: ['slots', 'sessions'], apply, __test: { buildMapModel, mapPath } }")
assert.notEqual(instrumented, source, 'client.js should expose the normal module shape')

let definition = null
vm.runInNewContext(instrumented, {
  window: { __ModuleLoader__: { load(value) { definition = value } } },
  console,
}, { filename: 'client.js' })
const { buildMapModel } = definition.factory((id) => id === 'react' || id === 'react-dom' ? {} : null).__test

function stage(id, startSeq, attempts, extra = {}) {
  return {
    id, name: `阶段${id}`, startSeq, attempts, checks: [], pinned: false,
    importance: 'normal', accepted: false, ...extra,
  }
}

test('map trail numbers every scheme from the first attempt to the latest stage', () => {
  const one = stage(1, 1, [
    { feedback: '第一次不行', startSeq: 10 },
    { feedback: '第二次不行', startSeq: 20 },
    { feedback: '第三次不行', startSeq: 30 },
  ], { accepted: true, acceptedSeq: 40 })
  const two = stage(2, 41, [{ feedback: '又不一致', startSeq: 50 }])
  const model = buildMapModel({ stages: [one, two], activeId: 2 }, [])

  const byKey = Object.fromEntries(model.nodes.map((node) => [node.key, node]))
  assert.equal(model.trailLength, 6)
  assert.deepEqual(
    ['wrong:1:0', 'wrong:1:1', 'wrong:1:2', 'correct:1', 'wrong:2:0', 'correct:2']
      .map((key) => byKey[key].trailNo),
    [1, 2, 3, 4, 5, 6],
  )
  const pairs = Array.from(model.edges, (edge) => `${edge.from.key}->${edge.to.key}`)
  assert.deepEqual(pairs, [
    'wrong:1:0->wrong:1:1',
    'wrong:1:1->wrong:1:2',
    'wrong:1:2->correct:1',
    'correct:1->wrong:2:0',
    'wrong:2:0->correct:2',
  ])
  assert.ok(model.edges.every((edge) => edge.kind === 'trail' && edge.d))
})

test('map trail uses orthogonal paths in the exact chronological direction', () => {
  const one = stage(1, 1, [
    { feedback: '一', startSeq: 10 },
    { feedback: '二', startSeq: 20 },
    { feedback: '三', startSeq: 30 },
  ], { accepted: true, acceptedSeq: 40 })
  const two = stage(2, 41, [])
  const model = buildMapModel({ stages: [one, two], activeId: 2 }, [])
  const edge = (from) => model.edges.find((candidate) => candidate.from.key === from)

  // 同阶段的相邻废案：纯水平线，从上一张右缘到下一张左缘。
  assert.match(edge('wrong:1:0').d, /^M [\d.]+ [\d.]+ H [\d.]+$/)
  assert.match(edge('wrong:1:1').d, /^M [\d.]+ [\d.]+ H [\d.]+$/)
  // 最后一次废案回到本阶段最终方案；有废案的阶段，最后一条竖向线落在正确卡底边。
  assert.match(edge('wrong:1:2').d, /^M [\d.]+ [\d.]+ V [\d.]+ H [\d.]+ V [\d.]+$/)
  // 下一阶段没有废案时才直接竖直连到下一阶段正确方案。
  assert.match(edge('correct:1').d, /^M [\d.]+ [\d.]+ L [\d.]+ [\d.]+$/)
  assert.equal(model.edges.length, 4)
})

test('map trail goes through the first attempt of the next stage before its final scheme', () => {
  const one = stage(1, 1, [], { accepted: true, acceptedSeq: 8 })
  const two = stage(2, 9, [{ feedback: '不一致', startSeq: 20 }])
  const model = buildMapModel({ stages: [one, two], activeId: 2 }, [])
  assert.deepEqual(Array.from(model.edges, (edge) => `${edge.from.key}->${edge.to.key}`), [
    'correct:1->wrong:2:0',
    'wrong:2:0->correct:2',
  ])
  // 跨阶段不能跳过第二阶段的首个方案直接连它的正确方案。
  assert.equal(model.edges.some((edge) => edge.from.key === 'correct:1' && edge.to.key === 'correct:2'), false)
  assert.match(model.edges[0].d, /^M [\d.]+ [\d.]+ V [\d.]+ H [\d.]+ V [\d.]+$/)
  assert.match(model.edges[1].d, /^M [\d.]+ [\d.]+ V [\d.]+ H [\d.]+ V [\d.]+$/)
})
