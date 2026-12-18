/**
 * Small file-backed cache for alignment views generated at stage acceptance.
 * The cache is derived data: the authoritative stage facts remain in the
 * command/run records. Missing/corrupt cache entries are simply regenerated.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export function defaultViewRoot() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'redo-ledger', 'views')
}

function safePart(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function viewFilePath(root, sessionId, stageId) {
  return path.join(root, safePart(sessionId), `${safePart(stageId)}.json`)
}

export async function saveAlignmentView(root, record) {
  const file = viewFilePath(root, record.sessionId, record.stageId)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await fs.writeFile(temp, JSON.stringify({ version: 1, ...record, savedAt: new Date().toISOString() }), 'utf8')
  await fs.rename(temp, file)
  return file
}

export async function loadAlignmentView(root, sessionId, stageId, expected = {}) {
  try {
    const raw = await fs.readFile(viewFilePath(root, sessionId, stageId), 'utf8')
    const record = JSON.parse(raw)
    if (record?.version !== 1 || record.sessionId !== sessionId || record.stageId !== stageId) return null
    if (typeof record.text !== 'string' || record.text.trim().length === 0) return null
    if (expected.startSeq !== undefined && record.startSeq !== expected.startSeq) return null
    if (expected.acceptedSeq !== undefined && record.acceptedSeq !== expected.acceptedSeq) return null
    return record
  } catch {
    return null
  }
}
