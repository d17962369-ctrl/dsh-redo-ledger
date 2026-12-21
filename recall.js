/**
 * On-demand, bounded recall from the append-only session log.
 *
 * Compaction hides old nodes from the model-visible surface, but the full
 * messages remain in the log. This helper exposes small, addressable slices
 * only when the model asks for them; it never mutates the session.
 */

export const RECALL_TOOL_NAME = 'redo_ledger_recall'
export const RECALL_MAX_CHARS = 8000
export const RECALL_RESULT_LIMIT = 6
export const FUZZY_MIN_NORMALIZED_LENGTH = 3
export const FUZZY_MAX_NORMALIZED_LENGTH = 40
export const FUZZY_MIN_SIMILARITY = 0.6

export const RECALL_DESCRIPTION = [
  'Look up the original (pre-compaction) text of a redo-ledger stage only when the archived alignment view leaves you uncertain about an exact fact, wording, reason, or detail. The full original log is retained; this tool returns a bounded excerpt for the requested part and does not change the conversation or surface.',
  'Call it with just the stage (the #id shown in the phase archive, e.g. 2) to get a free index of original seq ranges: each rejected attempt, its feedback, and the final segment after the last redo.',
  'If the archive does not even make the owning stage clear, omit stage and pass only query: it searches the original text of every stage in this session. Each hit is labeled with its stage and attempt/final segment; use those labels and the surrounding text to choose, never just the first hit.',
  'Then call again with one of: attempt (1-based rejected attempt listed by the index), query (keyword search inside the original stage text), or startSeq + endSeq (inclusive raw event seq bounds from the index). Outputs are capped; narrow the range or query if truncation is reported.',
  'If a query has zero literal matches, the tool automatically retries with bounded approximate matching (normalized punctuation/case plus an edit-distance sliding window) and labels every candidate with a similarity percentage. Approximate candidates are for discovery: prefer a literal match, verify the surrounding text, and narrow with stage + startSeq/endSeq.',
  'If a query returns hits from several historical segments, compare each hit\'s attempt label and surrounding text: rejected attempts are old drafts; only the "最后一次 redo 之后至阶段结束（最终段）" segment is the final candidate. Use the final segment for questions about the final/current plan and an old attempt only when explicitly asking about that rejected version. Never pick a hit merely because it appears first.',
  'Do not call it for facts already clear from the current archive or to replace ordinary reading of messages still present in context.',
].join(' ')

export const RECALL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    stage: {
      oneOf: [{ type: 'integer' }, { type: 'string' }],
      description: 'Stage number shown in the archive (e.g. 2) or its exact name. Omit stage when giving query to search all stages of this session.',
    },
    attempt: {
      type: 'integer',
      description: '1-based rejected attempt from the stage index. Omitting every selector returns only the index.',
    },
    query: {
      type: 'string',
      description: 'Keyword or phrase to search in the original stage text. Literal match first; if zero literal hits, the tool automatically retries bounded approximate (edit-distance) matching and labels candidates with similarity.',
    },
    startSeq: {
      type: 'integer',
      description: 'Inclusive raw event seq lower bound from the index. Use with endSeq to restore one specific slice.',
    },
    endSeq: {
      type: 'integer',
      description: 'Inclusive raw event seq upper bound from the index.',
    },
    limit: {
      type: 'integer',
      description: 'Maximum number of query matches to return (1–8, default 4).',
    },
  },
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
 * Extract the readable original text from one Session event.
 * compact-checkpoint messages are summaries, so they are deliberately skipped.
 */
export function recallBlockForEvent(event) {
  if (!event || !Number.isFinite(event.seq)) return null
  if (event.type === 'user/message') {
    if (event.data?.source?.kind === 'compact-checkpoint') return null
    const text = textFromContent(event.data?.content).trim()
    return text ? { seq: event.seq, role: 'USER', text } : null
  }
  if (event.type === 'assistant/message') {
    const text = textFromContent(event.data?.message?.content).trim()
    return text ? { seq: event.seq, role: 'ASSISTANT', text } : null
  }
  if (event.type === 'tool/result') {
    const text = textFromContent(event.data?.message?.content).trim()
    return text ? { seq: event.seq, role: 'TOOL', text } : null
  }
  return null
}

/** Readable original text blocks in an inclusive event seq range, in log order. */
export function collectRecallBlocks(events, startSeq, endSeq) {
  const blocks = []
  for (const event of events) {
    if (event.seq < startSeq || event.seq > endSeq) continue
    const block = recallBlockForEvent(event)
    if (block !== null) blocks.push(block)
  }
  return blocks
}

export function resolveRecallStage(state, stageArg) {
  const raw = String(stageArg ?? '').trim()
  if (!raw) return { ok: false, text: 'redo-ledger recall: stage 不能为空。' }
  if (/^\d+$/.test(raw)) {
    const stage = state.stages.find((item) => item.id === Number(raw))
    if (!stage) return { ok: false, text: `redo-ledger recall: 阶段 #${raw} 不存在。可用：${state.stages.map((item) => `#${item.id} ${item.name}`).join('、')}` }
    return { ok: true, stage }
  }
  const lower = raw.toLowerCase()
  const exact = state.stages.filter((item) => String(item.name).toLowerCase() === lower)
  if (exact.length === 1) return { ok: true, stage: exact[0] }
  const partial = state.stages.filter((item) => String(item.name).toLowerCase().includes(lower))
  if (partial.length === 1) return { ok: true, stage: partial[0] }
  if (partial.length > 1) {
    return { ok: false, text: `redo-ledger recall: 阶段名「${raw}」匹配到多个阶段，请用编号：${partial.map((item) => `#${item.id} ${item.name}`).join('、')}` }
  }
  return { ok: false, text: `redo-ledger recall: 找不到阶段「${raw}」。可用：${state.stages.map((item) => `#${item.id} ${item.name}`).join('、')}` }
}

function stageRange(state, events, stage) {
  const start = stage.startSeq
  let end
  const nextStage = state.stages.find((item) => item.id !== stage.id && Number.isFinite(item.startSeq) && item.startSeq > start)
  if (nextStage) end = nextStage.startSeq - 1
  else if (Number.isFinite(stage.acceptedSeq)) end = stage.acceptedSeq
  else end = Math.max(start, ...events.map((event) => event.seq))
  return { start, end }
}

/** Ranges for the answer rejected by each redo. Range ends at the redo command seq - 1. */
export function attemptRanges(state, events, stage) {
  const { start: stageStart, end: stageEnd } = stageRange(state, events, stage)
  return (stage.attempts ?? []).map((attempt, index) => {
    const from = index === 0 ? stageStart : stage.attempts[index - 1].startSeq
    const to = Number.isFinite(attempt.startSeq) ? attempt.startSeq - 1 : undefined
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return { index: index + 1, feedback: attempt.feedback ?? '', startSeq: from, endSeq: undefined }
    const blocks = collectRecallBlocks(events, from, to)
    return {
      index: index + 1,
      feedback: attempt.feedback ?? '',
      startSeq: from,
      endSeq: to,
      messages: blocks.length,
      chars: blocks.reduce((sum, block) => sum + block.text.length, 0),
    }
  }).concat((() => {
    const last = stage.attempts?.at(-1)
    const from = last && Number.isFinite(last.startSeq) ? last.startSeq : stageStart
    if (!Number.isFinite(from)) return []
    const blocks = collectRecallBlocks(events, from, stageEnd)
    return [{
      index: null,
      feedback: '最后一次 redo 之后至阶段结束（不是被标为废案的那一次）',
      startSeq: from,
      endSeq: stageEnd,
      messages: blocks.length,
      chars: blocks.reduce((sum, block) => sum + block.text.length, 0),
    }]
  })())
}

function fmt(n) {
  return Number(n).toLocaleString('en-US')
}

function formatBlock(block) {
  return `[seq ${block.seq} · ${block.role}]\n${block.text}`
}

function buildManifest(state, events, stage) {
  const { start, end } = stageRange(state, events, stage)
  const blocks = collectRecallBlocks(events, start, end)
  const totalChars = blocks.reduce((sum, block) => sum + block.text.length, 0)
  const lines = [
    `redo-ledger recall · 阶段 #${stage.id}「${stage.name}」`,
    `原文范围：seq ${start}..${end}（含端点）；${blocks.length} 条可读消息，约 ${fmt(totalChars)} 字符。这是 append-only 日志中的原文，不是当前上下文的摘要。`,
    '',
    '可回查的原文段（用 attempt、query 或 startSeq+endSeq）：',
  ]
  const ranges = attemptRanges(state, events, stage)
  for (const range of ranges) {
    const label = range.index === null ? 'last-redo 后至阶段结束' : `尝试 #${range.index}（被第 ${range.index} 次 redo 否决）`
    const feedback = range.feedback ? `，feedback「${String(range.feedback).replace(/\s+/g, ' ').slice(0, 120)}」` : ''
    lines.push(range.endSeq === undefined
      ? `- ${label}${feedback}：没有可用的原始 seq 边界（该次 redo 的记录可能不完整）。`
      : `- ${label}${feedback}：seq ${range.startSeq}..${range.endSeq}，${range.messages} 条，约 ${fmt(range.chars)} 字符`)
  }
  lines.push(
    '',
    '用法：{"stage":' + stage.id + ',"attempt":1} 取某次被否决尝试的原文；',
    '{"stage":' + stage.id + ',"query":"关键词"} 在阶段原文中搜；',
    '{"stage":' + stage.id + ',"startSeq":' + start + ',"endSeq":' + end + '} 取指定区间（含端点）。',
    `本工具只读日志、不修改会话；单次最多返回约 ${fmt(RECALL_MAX_CHARS)} 字符，结果会被截断并提示。`,
  )
  return { ok: true, text: lines.join('\n') }
}

function clipExcerpt(text, index, termLength) {
  const before = 260
  const after = 620
  const from = Math.max(0, index - before)
  const to = Math.min(text.length, index + termLength + after)
  const prefix = from > 0 ? `…（前省略 ${from} 字符）` : ''
  const suffix = to < text.length ? `（后省略 ${text.length - to} 字符）…` : ''
  return `${prefix}${text.slice(from, to)}${suffix}`
}

function rangeLabel(range) {
  if (!range) return '未知段'
  if (range.index === null) return '最后一次 redo 之后至阶段结束（最终段）'
  return `尝试 #${range.index}（被第 ${range.index} 次 redo 否决，旧尝试）`
}

function findQueryMatch(block, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const haystack = block.text.toLowerCase()
  let index = haystack.indexOf(query.toLowerCase())
  let term = query
  if (index < 0) {
    for (const candidate of terms) {
      const found = haystack.indexOf(candidate)
      if (found >= 0) { index = found; term = candidate; break }
    }
  }
  return index >= 0 ? { index, term } : null
}

function fuzzyCharacters(text) {
  const chars = []
  const map = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i].toLowerCase()
    if (/[\p{L}\p{N}]/u.test(ch)) {
      chars.push(ch)
      map.push(i)
    }
  }
  return { normalized: chars.join(''), map }
}

function editDistance(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0]
    previous[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const saved = previous[j]
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = saved
    }
  }
  return previous[b.length]
}

/**
 * Bounded approximate substring search for a literal query that had no hits.
 * It is deliberately local (sliding window + edit distance), not semantic.
 * The returned index points into the ORIGINAL text so the caller can excerpt it.
 */
export function findFuzzyMatch(text, query) {
  const q = fuzzyCharacters(query).normalized
  if (q.length < FUZZY_MIN_NORMALIZED_LENGTH || q.length > FUZZY_MAX_NORMALIZED_LENGTH) return null
  const { normalized, map } = fuzzyCharacters(text)
  if (normalized.length < q.length - 2) return null
  const maxDistance = Math.max(1, Math.floor(q.length * 0.34))
  let best = null
  const minLength = Math.max(1, q.length - maxDistance)
  const maxLength = q.length + maxDistance
  for (let start = 0; start < normalized.length; start += 1) {
    for (let length = minLength; length <= maxLength && start + length <= normalized.length; length += 1) {
      const distance = editDistance(q, normalized.slice(start, start + length))
      if (distance > maxDistance) continue
      const similarity = 1 - distance / Math.max(q.length, length)
      if (similarity < FUZZY_MIN_SIMILARITY) continue
      if (best === null || distance < best.distance || (distance === best.distance && similarity > best.similarity)) {
        best = {
          index: map[start],
          term: text.slice(map[start], map[start + length - 1] + 1),
          distance,
          similarity,
        }
      }
    }
    if (best !== null && best.distance === 0) break
  }
  return best
}

/** Fuzzy candidates from already-scoped blocks, ranked by edit distance. */
export function fuzzyQueryMatches(blocks, query) {
  const found = []
  for (const block of blocks) {
    const match = findFuzzyMatch(block.text, query)
    if (match !== null) found.push({ block, ...match })
  }
  found.sort((a, b) => a.distance - b.distance || b.similarity - a.similarity || a.block.seq - b.block.seq)
  return found
}

/**
 * Search the whole session log when the model does not yet know which stage
 * owns a fact. Hits are labeled with stage + attempt/final segment so the
 * model can resolve collisions between old drafts and the accepted version.
 */
function queryAllStages(state, events, args, query) {
  const limit = Number.isInteger(Number(args.limit)) ? Math.max(1, Math.min(8, Number(args.limit))) : 4
  const entries = state.stages
    .filter((stage) => Number.isFinite(stage.startSeq))
    .map((stage) => {
      const bounds = stageRange(state, events, stage)
      return { stage, bounds, ranges: attemptRanges(state, events, stage) }
    })
  const maxSeq = Math.max(0, ...events.map((event) => Number(event.seq) || 0))
  const blocks = collectRecallBlocks(events, 0, maxSeq)
  const matches = []
  for (const block of blocks) {
    const found = findQueryMatch(block, query)
    if (found === null) continue
    const owner = entries.find((entry) => block.seq >= entry.bounds.start && block.seq <= entry.bounds.end)
    const range = owner?.ranges.find((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq)
      && block.seq >= item.startSeq && block.seq <= item.endSeq)
    matches.push({ ...found, block, owner: owner?.stage, range })
  }
  let usedFuzzy = false
  if (matches.length === 0) {
    const fuzzy = fuzzyQueryMatches(blocks, query)
    for (const found of fuzzy) {
      const owner = entries.find((entry) => found.block.seq >= entry.bounds.start && found.block.seq <= entry.bounds.end)
      const range = owner?.ranges.find((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq)
        && found.block.seq >= item.startSeq && found.block.seq <= item.endSeq)
      matches.push({ ...found, owner: owner?.stage, range })
    }
    usedFuzzy = fuzzy.length > 0
  }
  const lines = [
    'redo-ledger recall · 全阶段原文检索',
    `未指定 stage；在全会话 append-only 日志的 ${blocks.length} 条可读消息中搜索关键词「${query}」：`
      + (usedFuzzy
        ? `字面命中 0 条，已自动启动模糊匹配（忽略大小写/标点，按编辑距离找相似片段）：候选 ${matches.length} 条消息${matches.length > limit ? `（显示前 ${limit} 条）` : ''}。这是近似候选，不是字面命中；请核对阶段/尝试归属并优先看最终段。`
        : `命中 ${matches.length} 条消息${matches.length > limit ? `（显示前 ${limit} 条）` : ''}。以下是原文节选，不是当前 surface。`),
  ]
  if (matches.length === 0) {
    lines.push('没有命中：字面匹配 0 条，已自动尝试模糊匹配（忽略大小写/标点，按编辑距离）也没有足够相似的候选。可以换更短的关键词，或指定 stage 后按 attempt / startSeq+endSeq 回查。')
    return { ok: true, text: lines.join('\n') }
  }
  const shown = matches.slice(0, limit)
  for (const match of shown) {
    let where = '不在任何已登记阶段的 seq 范围（阶段开始前）'
    if (match.owner) {
      where = `阶段 #${match.owner.id}「${match.owner.name}」· ${rangeLabel(match.range)}`
    }
    const similarity = usedFuzzy ? ` · 近似 ${Math.round(match.similarity * 100)}%` : ''
    lines.push('', `[${where} · seq ${match.block.seq} · ${match.block.role}${similarity}]`, clipExcerpt(match.block.text, match.index, match.term.length))
  }
  if (shown.some((match) => match.owner && match.range?.index !== null)) {
    lines.push(
      '',
      '注意：命中可能来自旧被否尝试。请结合阶段、尝试归属和命中上下文判断；'
      + '问最终/当前方案时优先对应阶段“最后一次 redo 之后至阶段结束（最终段）”，'
      + '只有明确问某个旧版或旧阶段事实时才取旧尝试。需要更多上下文可再用 stage + startSeq/endSeq 读整段。',
    )
  }
  if (matches.length > limit) lines.push(`\n还有 ${matches.length - limit} 条未显示；可提高 limit 或改用更精确的关键词 / 指定 stage。`)
  let text = lines.join('\n')
  if (text.length > RECALL_MAX_CHARS) text = text.slice(0, RECALL_MAX_CHARS) + `\n…[结果已截断，本次上限 ${RECALL_MAX_CHARS} 字符]`
  return { ok: true, text }
}

function normalizeRange(start, end, stageStart, stageEnd) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  const clippedStart = Math.max(stageStart, Math.floor(start))
  const clippedEnd = Math.min(stageEnd, Math.floor(end))
  if (clippedStart > clippedEnd) return null
  return { start: clippedStart, end: clippedEnd }
}

/**
 * Main pure entry: state = foldLedgerFromEvents(events), args = tool arguments.
 * Returns {ok, text}; text is the model-facing bounded result.
 */
export function recallStageText(state, events, args = {}) {
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  const hasStageArg = args.stage !== undefined && args.stage !== null && String(args.stage).trim() !== ''
  if (!hasStageArg) {
    if (!query) {
      return { ok: false, text: 'redo-ledger recall: 回查单个阶段需要 stage；不确定信息属于哪个阶段时，可只传 query 在全会话原文中检索。' }
    }
    return queryAllStages(state, events, args, query)
  }
  const resolved = resolveRecallStage(state, args.stage)
  if (!resolved.ok) return resolved
  const stage = resolved.stage
  if (!Number.isFinite(stage.startSeq)) return { ok: false, text: `redo-ledger recall: 阶段 #${stage.id} 没有原始起始 seq，无法回查。` }
  const bounds = stageRange(state, events, stage)
  if (bounds.start > bounds.end) return { ok: false, text: `redo-ledger recall: 阶段 #${stage.id} 的原文范围为空。` }

  const hasAttempt = args.attempt !== undefined && args.attempt !== null
  const hasStart = args.startSeq !== undefined && args.startSeq !== null
  const hasEnd = args.endSeq !== undefined && args.endSeq !== null
  if (!hasAttempt && !hasStart && !hasEnd && !query) return buildManifest(state, events, stage)

  let from = bounds.start
  let to = bounds.end
  let scope = '整个阶段'
  if (hasAttempt) {
    const n = Number(args.attempt)
    if (!Number.isInteger(n) || n < 1 || n > stage.attempts.length) {
      return { ok: false, text: `redo-ledger recall: 阶段 #${stage.id} 的 attempt 应为 1..${stage.attempts.length} 的整数。` }
    }
    const ranges = attemptRanges(state, events, stage).find((range) => range.index === n)
    if (!ranges || ranges.endSeq === undefined) return { ok: false, text: `redo-ledger recall: 第 ${n} 次尝试缺少可用的原始 seq 边界。` }
    from = ranges.startSeq
    to = ranges.endSeq
    scope = `尝试 #${n}`
  }
  if (hasStart) from = Number(args.startSeq)
  if (hasEnd) to = Number(args.endSeq)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { ok: false, text: 'redo-ledger recall: startSeq / endSeq 必须是整数。' }
  const range = normalizeRange(from, to, bounds.start, bounds.end)
  if (range === null) return { ok: false, text: `redo-ledger recall: 请求的范围 ${from}..${to} 与阶段原文 ${bounds.start}..${bounds.end} 不相交。` }
  const blocks = collectRecallBlocks(events, range.start, range.end)

  if (query) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const matches = []
    const allRanges = attemptRanges(state, events, stage)
    for (const block of blocks) {
      const haystack = block.text.toLowerCase()
      let index = haystack.indexOf(query.toLowerCase())
      let term = query
      if (index < 0) {
        for (const candidate of terms) {
          const found = haystack.indexOf(candidate)
          if (found >= 0) { index = found; term = candidate; break }
        }
      }
      if (index >= 0) {
        const range = allRanges.find((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq)
          && block.seq >= item.startSeq && block.seq <= item.endSeq)
        matches.push({ block, index, term, range })
      }
    }
    let usedFuzzy = false
    if (matches.length === 0) {
      const fuzzy = fuzzyQueryMatches(blocks, query)
      for (const found of fuzzy) {
        const range = allRanges.find((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq)
          && found.block.seq >= item.startSeq && found.block.seq <= item.endSeq)
        matches.push({ ...found, range })
      }
      usedFuzzy = fuzzy.length > 0
    }
    const limit = Number.isInteger(Number(args.limit)) ? Math.max(1, Math.min(8, Number(args.limit))) : 4
    const lines = [
      `redo-ledger recall · 阶段 #${stage.id}「${stage.name}」 · 原文检索`,
      `范围 ${scope}：seq ${range.start}..${range.end}；关键词「${query}」`
        + (usedFuzzy
          ? `字面命中 0 条，已自动启动模糊匹配（忽略大小写/标点，按编辑距离找相似片段）：候选 ${matches.length} 条消息${matches.length > limit ? `（显示前 ${limit} 条）` : ''}。这是近似候选，不是字面命中；请核对上下文。`
          : `命中 ${matches.length} 条消息${matches.length > limit ? `（显示前 ${limit} 条）` : ''}。以下是日志原文节选，不是当前 surface。`),
    ]
    if (matches.length === 0) {
      lines.push('没有命中：字面匹配 0 条，已自动尝试模糊匹配（忽略大小写/标点，按编辑距离）也没有足够相似的候选。可先只传 stage 查看可回查的原文段，或改用更短的关键词 / attempt / seq 范围。')
      return { ok: true, text: lines.join('\n') }
    }
    const shown = matches.slice(0, limit)
    for (const match of shown) {
      const label = match.range ? ` · ${rangeLabel(match.range)}` : ''
      const similarity = usedFuzzy ? ` · 近似 ${Math.round(match.similarity * 100)}%` : ''
      lines.push('', `[seq ${match.block.seq} · ${match.block.role}${label}${similarity}]`, clipExcerpt(match.block.text, match.index, match.term.length))
    }
    const labels = [...new Set(shown.map((match) => rangeLabel(match.range)))]
    if (labels.length > 1) {
      lines.push(
        '',
        `注意：这些命中来自多个历史段（${labels.join('；')}）。被否尝试是旧稿，不是最终版本。`
        + '请结合每条命中的归属与上下文判断：问最终/当前方案时优先“最后一次 redo 之后至阶段结束（最终段）”；'
        + '只有明确问某个被否旧稿时，才采用对应的“尝试 #n”。不要只按 seq 顺序或取第一条命中。',
      )
    }
    if (matches.length > limit) lines.push(`\n还有 ${matches.length - limit} 条未显示；可提高 limit 或缩小范围。`)
    let text = lines.join('\n')
    if (text.length > RECALL_MAX_CHARS) text = text.slice(0, RECALL_MAX_CHARS) + `\n…[结果已截断，本次上限 ${RECALL_MAX_CHARS} 字符]`
    return { ok: true, text }
  }

  const header = `redo-ledger recall · 阶段 #${stage.id}「${stage.name}」 · 原文节选`
  const body = blocks.length === 0
    ? '该范围内没有可读文本消息。'
    : blocks.map(formatBlock).join('\n\n')
  const text = `${header}\n范围 ${scope}：seq ${range.start}..${range.end}（含端点），${blocks.length} 条消息。以下是 append-only 日志中的原文，不是当前 surface。\n\n${body}`
  if (text.length <= RECALL_MAX_CHARS) return { ok: true, text }
  return {
    ok: true,
    text: text.slice(0, RECALL_MAX_CHARS) + `\n\n…[达到本次 ${RECALL_MAX_CHARS} 字符上限，结果已截断；请用 query 或更窄的 startSeq/endSeq 再查。]`,
  }
}
