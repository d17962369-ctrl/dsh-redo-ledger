/**
 * v0.6 alpha helpers: choose a closed old stage, build an alignment prompt,
 * and turn a stage into a compaction transaction. DSH-specific I/O stays in
 * index.js so the selection/transcript helpers can be tested separately.
 */

export const VIEW_PROMPT_VERSION = 3

/**
 * Explainable, conservative reference lookup: a later stage's checklist,
 * feedback or acceptance note mentions this stage by name/id. This is not a
 * model judgement; user-set importance always wins.
 */
export function referencedByLaterStage(state, stage) {
  const index = state.stages.findIndex((item) => item.id === stage.id)
  if (index < 0) return false
  const needles = [stage.name, `#${stage.id}`, `第${stage.id}阶段`, `阶段${stage.id}`]
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length >= 2)
  if (needles.length === 0) return false
  const haystack = state.stages.slice(index + 1).map((later) => [
    ...(later.checks ?? []).map((item) => item.text ?? ''),
    later.acceptedNote ?? '',
    ...(later.attempts ?? []).map((attempt) => attempt.feedback ?? ''),
  ].join('\n')).join('\n')
  return needles.some((needle) => haystack.includes(needle))
}

/** A closed, unpinned stage with >=3 rejected attempts can be aligned/compacted. */
export function orderCompressibleStages(state) {
  const rank = { low: 0, normal: 1, high: 2 }
  return state.stages
    .filter((stage) =>
      stage.id !== state.activeId
      && stage.accepted === true
      && Array.isArray(stage.attempts)
      && stage.attempts.length >= 3
      && stage.pinned !== true
      && Number.isFinite(stage.startSeq),
    )
    .map((stage) => {
      let importance = stage.importance ?? 'high'
      let reason = 'default'
      if (!stage.importanceSetByUser && importance === 'normal' && referencedByLaterStage(state, stage)) {
        importance = 'high'
        reason = 'referenced-by-later-stage'
      }
      return { ...stage, _importance: importance, _importanceReason: reason }
    })
    .sort((a, b) =>
      (rank[a._importance] ?? rank.high) - (rank[b._importance] ?? rank.high)
      || a.id - b.id,
    )
}

/**
 * Select the current-surface nodes that belong to a closed stage.
 * startSeq is the stage command seq; endSeq is the next stage command seq.
 * Filtering by numeric event seq is safe for a not-yet-compacted stage; its
 * replacement node has a later seq and is not selected for another stage.
 */
export function stageSurfaceNodes(surfaceNodes, startSeq, endSeq) {
  if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || endSeq <= startSeq) return []
  return surfaceNodes.filter((seq) => seq >= startSeq && seq < endSeq)
}

/**
 * After any prior compaction, the numeric seq window can also contain newer
 * replacement nodes: a refreshed system prompt (seq > window but at the head
 * of the surface) and a prior stage's compact-checkpoint. They are not part
 * of the candidate stage and must not be selected as shadowed content.
 */
export function isStageContentEvent(event) {
  if (!event) return false
  if (event.type === 'system/message' || event.type === 'developer/message') return false
  if (event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint') return false
  return true
}

/**
 * Return the id of a compaction/start that has no matching compaction/end.
 * The shared transaction log is the lock between our compaction and DSH's
 * built-in compaction service; if any transaction is open, we must not start
 * another one on the same session.
 */
export function openCompactionId(events) {
  const started = new Set()
  const ended = new Set()
  for (const event of events) {
    if (event.type === 'compaction/start' && event.data?.compactionId !== undefined) started.add(event.data.compactionId)
    if (event.type === 'compaction/end' && event.data?.compactionId !== undefined) ended.add(event.data.compactionId)
  }
  for (const id of started) if (!ended.has(id)) return id
  return null
}

export function nextStageStartSeq(state, stageId) {
  const index = state.stages.findIndex((stage) => stage.id === stageId)
  if (index < 0 || index + 1 >= state.stages.length) return undefined
  const next = state.stages[index + 1]
  return Number.isFinite(next.startSeq) ? next.startSeq : undefined
}

/**
 * Start seq of the latest rejected attempt. Compaction replaces only the
 * earlier attempts, keeping everything from this seq onward (the latest full
 * attempt and the acceptance/checklist messages) on the surface.
 */
export function earlyAttemptCutoff(stage, endSeq) {
  const last = stage.attempts?.at(-1)
  if (!last || !Number.isFinite(last.startSeq) || !Number.isFinite(stage.startSeq) || !Number.isFinite(endSeq)) return undefined
  if (last.startSeq <= stage.startSeq || last.startSeq >= endSeq) return undefined
  return last.startSeq
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Build a plain-text view of the stage's user/assistant messages.
 * Tool messages are intentionally omitted; feedback ledgers carry the
 * concrete constraints that mattered during acceptance.
 */
export function collectStageTranscript(events, startSeq, endSeq) {
  return collectTranscriptForSeqs(
    events,
    new Set(events.filter((event) => event.seq >= startSeq && event.seq < endSeq).map((event) => event.seq)),
  )
}

/** Collect user/assistant text for an exact set of surface seqs. */
export function collectTranscriptForSeqs(events, seqs) {
  const included = seqs instanceof Set ? seqs : new Set(seqs)
  const parts = []
  for (const event of events) {
    if (!included.has(event.seq)) continue
    if (event.type === 'user/message') {
      const text = textFromContent(event.data?.content).trim()
      if (text) parts.push(`USER:\n${text}`)
    } else if (event.type === 'assistant/message') {
      const text = textFromContent(event.data?.message?.content).trim()
      if (text) parts.push(`ASSISTANT:\n${text}`)
    }
  }
  return parts.join('\n\n')
}

function feedbackLines(stage) {
  if (!stage.attempts.length) return '（没有用户反馈）'
  return stage.attempts.map((attempt, i) => `${i + 1}. ${attempt.feedback || '（用户没有填写反馈）'}`).join('\n')
}

function checkLines(stage) {
  if (!stage.checks?.length) return '（没有验收清单）'
  return stage.checks.map((item, i) => `${i + 1}. [${item.done ? 'x' : ' '}] ${item.text}`).join('\n')
}

/**
 * Prompt for the stage alignment view. It uses only the stage transcript,
 * user feedback, and checklist; it forbids inventing reasons.
 */
export function buildAlignmentPrompt(stage, stageIndex, transcript, options = {}) {
  const early = options.early === true
  const clipped = transcript.length > 32000
    ? `${transcript.slice(0, 32000)}\n\n[transcript truncated at 32000 chars]`
    : transcript
  return [
    early
      ? '你是 redo-ledger 的较早废案归档器。请把下面这段旧阶段中较早被否决的尝试整理成一份“阶段对齐视图”，用于替换这些较早废案；最新一份尝试全文、验收结论和验收清单会原样保留。'
      : '你是 redo-ledger 的阶段归档器。请把下面这个已验收结束的旧阶段整理成一份“阶段对齐视图”，用于在上下文紧张时替换该旧阶段原有的长对话。',
    '请只输出 Markdown 正文，不超过 1800 个汉字，不要调用工具。',
    '',
    '必须遵守：',
    '1. 按决策槽位/主题分组，不是按段落号；所有版本对称出现，不要拿 v1 当基准。',
    '2. 相同的做法只写一次，并标明出现在哪些版本；不同的做法按版本并列。',
    '3. 每个“违”和“共同错误”都必须附可核对的证据，写作“证据：用户反馈第 N 条：<原话或可定位的编号>”或“证据：验收清单第 N 条：<要求原文>”。不可只写结论或只写“违”。',
    '4. 共同只表示去重，不代表正确；不要把多版本互斥做法写成同时要求。',
    '5. 只根据提供的对话和反馈；不要编造原因，不要把模型推测当作用户的话。',
    '6. 找不到用户反馈或验收清单中的直接证据时，不得标“违”或“共同错误”，只能标“未判定”；不得编造证据。',
    early
      ? '7. 只包含：被否决尝试与原因（分点）、仍生效的硬约束、未判定项。不要编造“已验收成功方案”或验收结论——它们不在本输入内。'
      : '7. 包含：已验收成功方案（客观总结）、被否决尝试与原因（分点）、仍生效的硬约束、未判定项。',
    '8. 每个方案、做法或“违”的结论都必须带「适用：<版本或阶段范围>」和「前提/例外：<原文条件>」；原文中的时间、数字、否定词和限定语（例如“同一 T0”“不得重计”“仅在某条件下”）必须保留，不能为了简短而只留下命令式结论。没有直接证据时写“未判定”，不要补造前提。',
    '9. 最后一节必须叫“## 适用边界与未判定”，列出：只适用于旧版本的做法、相互冲突的说法、缺少证据的前提。若某项对所有版本无条件成立，也明确写“适用：全部版本；前提/例外：未记录”。',
    '',
    `阶段编号：${stage.id}`,
    `阶段名：${stage.name}`,
    `验收备注：${early ? '（本视图不含验收结论）' : (stage.acceptedNote || '（无）')}`,
    '',
    '用户反馈记录：',
    feedbackLines(stage),
    '',
    '验收清单（会在视图后由系统原样保留；判断“违”时可引用其编号作证据，正文不必逐条重复）：',
    checkLines(stage),
    '',
    '阶段原始记录（节选）：',
    clipped,
  ].join('\n')
}

/**
 * Fallback view used if model generation is unavailable. It is explicitly
 * labelled as a mechanical archive (not a semantic alignment table).
 */
export function buildMechanicalView(stage, lastAssistantText = '', options = {}) {
  const early = options.early === true
  const lines = [
    early
      ? `## 较早废案归档 #${stage.id}「${stage.name}」（机械归档，不是语义对齐）`
      : `## 阶段归档 #${stage.id}「${stage.name}」（机械归档，不是语义对齐）`,
    early
      ? '范围：仅较早废案；最新一份尝试、验收结论和清单保留在原 surface。'
      : `已验收：是${stage.acceptedNote ? `（${stage.acceptedNote}）` : ''}`,
    '',
    '### 用户否决反馈（分点）',
    ...stage.attempts.map((attempt, i) => `- 第 ${i + 1} 次：${attempt.feedback || '（用户没有填写反馈）'}`),
    '',
    '### 适用边界与未判定',
    '- 未判定：本机械归档只摘录用户反馈原文，不推导各做法的前提、例外或版本适用范围。',
  ]
  if (early) return lines.join('\n')
  if (lastAssistantText.trim()) {
    lines.push('', '### 最后一份回答（节选）', lastAssistantText.trim().slice(0, 6000))
  }
  return lines.join('\n')
}

/**
 * The checklist is kept verbatim as an appendix to every archive/checkpoint,
 * independent of the LLM view. This makes user-approved hard constraints
 * authoritative and avoids depending on whether the summarizer copied them.
 */
export function buildChecklistAppendix(stage) {
  const checks = Array.isArray(stage.checks) ? stage.checks : []
  if (checks.length === 0) return ''
  return [
    '## 阶段验收清单（原样保留，权威）',
    ...checks.map((item, i) => `${i + 1}. [${item.done ? 'x' : ' '}] ${item.text}`),
    '',
    '以上清单是阶段验收时用户批准的硬约束，未做摘要改写；若与上面的对齐视图或概括冲突，以本清单原文为准。',
  ].join('\n')
}

/**
 * Permanent hard constraints are stored separately from stage checklists and
 * are replayed verbatim in every archive checkpoint. They must never depend
 * on an LLM summary; this is the "always restated invariant" register.
 */
export function buildInvariantsAppendix(state) {
  const invariants = Array.isArray(state?.invariants) ? state.invariants : []
  const texts = invariants
    .map((item) => (typeof item === 'string' ? item : item?.text))
    .filter((text) => typeof text === 'string' && text.trim().length > 0)
  if (texts.length === 0) return ''
  return [
    '## 永久硬约束（原文，权威）',
    ...texts.map((text, index) => `${index + 1}. ${text}`),
    '',
    '以上是用户设为永久的硬约束，每次压缩后的归档都会原样重申；不是模型摘要。若与上面的对齐视图或概括冲突，以本段原文为准。',
  ].join('\n')
}
