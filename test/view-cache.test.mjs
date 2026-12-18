import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadAlignmentView, saveAlignmentView, viewFilePath } from '../view-cache.js'

test('alignment view cache round-trips and checks stage identity', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'redo-ledger-view-'))
  try {
    const record = {
      sessionId: 'session-a',
      stageId: 2,
      stageName: '第二阶段',
      startSeq: 66,
      acceptedSeq: 116,
      text: '## 阶段对齐视图\n- 条目',
      provider: 'deepseek-account',
      model: 'deepseek-flash',
    }
    const file = await saveAlignmentView(root, record)
    assert.equal(file, viewFilePath(root, 'session-a', 2))
    const loaded = await loadAlignmentView(root, 'session-a', 2, { startSeq: 66, acceptedSeq: 116 })
    assert.equal(loaded.text, record.text)
    assert.equal(loaded.provider, record.provider)
    assert.equal(await loadAlignmentView(root, 'session-a', 2, { startSeq: 67 }), null)
    assert.equal(await loadAlignmentView(root, 'session-a', 3), null)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('invalid cache JSON is treated as absent, not a crash', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'redo-ledger-view-'))
  try {
    const file = viewFilePath(root, 'bad/session', 1)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{not json', 'utf8')
    assert.equal(await loadAlignmentView(root, 'bad/session', 1), null)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
