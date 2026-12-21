/**
 * dsh-redo-ledger v0.6-alpha host plugin.
 *
 * v0.1: ledger + checklist + redo prompt.
 * v0.6-alpha: a closed old stage with >=3 attempts can replace its earlier
 * attempts with one aligned archive, keeping the latest full attempt and the
 * acceptance context intact. Runs from `/redo-ledger compact` or from the
 * automatic agent/pre-step pressure check. The original log stays in place.
 */

import { randomUUID } from 'node:crypto'
import { activeStageOf, applyCommandEvent, foldLedgerFromEvents, renderRedoPrompt } from './ledger.js'
import {
  buildChecklistAppendix,
  buildInvariantsAppendix,
  buildAlignmentPrompt,
  buildMechanicalView,
  collectTranscriptForSeqs,
  collectStageTranscript,
  earlyAttemptCutoff,
  isStageContentEvent,
  nextStageStartSeq,
  openCompactionId,
  orderCompressibleStages,
  stageSurfaceNodes,
  VIEW_PROMPT_VERSION,
} from './v06.js'
import { defaultViewRoot, loadAlignmentView, saveAlignmentView } from './view-cache.js'
import {
  RECALL_DESCRIPTION,
  RECALL_PARAMETERS,
  RECALL_TOOL_NAME,
  recallStageText,
} from './recall.js'

export const name = 'redo-ledger'
export const inject = ['commands']

const DEFAULT_THRESHOLD_RATIO = 0.80

function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function getService(ctx, key) {
  try {
    return ctx.get?.(key)
  } catch {
    return undefined
  }
}

function createRecallTool() {
  return {
    name: RECALL_TOOL_NAME,
    description: RECALL_DESCRIPTION,
    parameters: RECALL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }],
    },
    presentCall: () => ({ card: 'generic', title: 'Recall original stage text', kind: 'read' }),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!exec?.agent?.session) throw new Error('redo-ledger recall: 当前工具调用没有绑定的会话。')
      const events = await exec.agent.session.readEvents()
      const state = foldLedgerFromEvents(events)
      const result = recallStageText(state, events, args ?? {})
      if (!result.ok) throw new Error(result.text)
      return { text: result.text }
    },
  }
}

function resolveRoute(agent) {
  const context = agent.session.requestContext?.()
  if (context?.provider && context?.model) return { provider: context.provider, model: context.model }
  const options = agent.options
  if (options?.provider && options?.model) return { provider: options.provider, model: options.model }
  const header = agent.session.requestHeader?.()
  const config = header?.header?.config
  if (config?.provider && config?.model) return { provider: config.provider, model: config.model }
  return null
}

async function generateView(ctx, agent, stage, stageIndex, transcript, signal, options = {}) {
  const llm = getService(ctx, 'llm')
  if (!llm?.stream) throw new Error('宿主没有可用的 llm 服务，无法生成对齐视图')
  const route = resolveRoute(agent)
  if (!route) throw new Error('当前会话还没有可用的 provider/model 路由，不能生成对齐视图')

  const prompt = buildAlignmentPrompt(stage, stageIndex, transcript, options)
  const chunks = llm.stream({
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: 6000,
    sessionId: agent.session.id,
    ...(signal ? { signal } : {}),
  })

  let text = ''
  let usage
  let finish
  for await (const chunk of chunks) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted' || finish.kind === 'max-tokens')) {
    const detail = finish.kind === 'max-tokens' ? '达到输出上限' : finish.failure?.message
    throw new Error(`对齐视图生成未完成：${detail || finish.kind}`)
  }
  if (!text.trim()) throw new Error('对齐视图生成器没有返回文本')
  return {
    text: `## 阶段对齐视图 #${stage.id}「${stage.name}」\n\n${text.trim()}`,
    provider: route.provider,
    model: route.model,
    usage,
  }
}

function buildArchiveMessage(stage, view, early = false, state = null) {
  const preamble = [
    early
      ? 'This is a redo-ledger v0.6 early-attempt archive. It replaces only earlier rejected attempts of a closed old stage.'
      : 'This is a redo-ledger v0.6 stage archive. It replaces a closed old stage\'s earlier context.',
    early
      ? 'The latest full attempt, checklist, acceptance result and original session log are preserved; continue with the later messages.'
      : 'The original session log is preserved and this node is derived from that stage only.',
    'Treat unverified differences as unjudged, not as errors. Continue with the messages after this checkpoint.',
  ].join(' ')
  const checklistAppendix = buildChecklistAppendix(stage)
  const invariantsAppendix = buildInvariantsAppendix(state)
  const sections = [preamble, view]
  sections.push([
    '### 原始文本按需回查',
    `如果上面的归档有拿不准的地方，可调用 \`${RECALL_TOOL_NAME}\` 工具：先用 {"stage":${stage.id}} 查看可回查原文段，`
      + `再加 attempt / query / startSeq+endSeq 读取该阶段日志中的原文节选。原文仍在 append-only 日志里，不在当前 surface 中。`,
    '如果连属于哪个阶段都不清楚（归档没有提供足够线索），可省略 stage、只传 query 在全会话所有阶段原文中检索；命中会带阶段和尝试/最终段归属。',
    '若 query 同时命中多个历史版本，要读每条命中标注的归属和上下文再选择：被否的“尝试 #n”是旧稿，“最后一次 redo 之后至阶段结束（最终段）”才是最终候选；不要按第一条命中直接采用。',
  ].join('\n'))
  if (checklistAppendix) sections.push(checklistAppendix)
  if (invariantsAppendix) sections.push(invariantsAppendix)
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: sections.join('\n\n---\n\n') }],
    source: { kind: 'compact-checkpoint', compactionId: randomUUID() },
  }
}

function fail(text) {
  return { kind: 'error', text }
}

function success(text) {
  return { kind: 'success', text }
}

async function runCompaction(ctx, invocation, state, action, config, turn = null) {
  const agent = invocation.agent
  const session = agent.session
  if (turn === null && agent.status !== undefined && agent.status !== 'idle') {
    return fail('redo-ledger: 当前 agent 正在运行；等它空闲后再 /redo-ledger compact。')
  }
  const meter = getService(ctx, 'tokenMeter')
  if (!meter?.measure) {
    return fail('redo-ledger: 当前 profile 没有 tokenMeter 服务，无法测量上下文压力。')
  }
  const preEvents = await session.readEvents()
  const openId = openCompactionId(preEvents)
  if (openId !== null) {
    return fail(`redo-ledger compact: 同一会话已有未闭合的 compaction 事务（${openId}），等它结束后再试。`)
  }

  let measure = meter.measure(session)
  let pressure = {}
  try { pressure = meter.contextPressure?.(session) ?? {} } catch { pressure = {} }
  const window = pressure.contextWindow ?? session.requestContext?.()?.contextWindow
  const ratio = Number.isFinite(config?.thresholdRatio) ? config.thresholdRatio : DEFAULT_THRESHOLD_RATIO
  const threshold = typeof window === 'number' ? Math.floor(window * ratio) : null
  const candidates = orderCompressibleStages(state)

  if (action.dryRun) {
    const lines = [
      'redo-ledger compact · dry-run',
      `totalTokens=${measure.totalTokens}, surfaceTokens=${measure.surfaceTokens}, contextWindow=${window ?? '未知'}, threshold=${threshold ?? '未知'}`,
      `候选阶段（<=2废案、pin、未验收、当前阶段不进入）：${candidates.length ? '' : '（无）'}`,
    ]
    for (const stage of candidates) {
      lines.push(`  #${stage.id}「${stage.name}」 attempts=${stage.attempts.length} importance=${stage._importance}`)
    }
    return success(lines.join('\n'))
  }

  if (!action.force) {
    if (threshold === null) {
      return success('redo-ledger compact: 尚无 contextWindow，不能判断压力；可用 --force 手动压缩。')
    }
    if (measure.totalTokens <= threshold) {
      return success(`redo-ledger compact: 压力未到阈值（${measure.totalTokens}/${window}，阈值 ${threshold}），不压缩。`)
    }
  }

  if (candidates.length === 0) {
    return success('redo-ledger compact: 没有符合条件的旧阶段（需已验收、>=3 次废案、非重点、不在当前阶段）。')
  }

  const log = []
  let currentTokens = measure.totalTokens
  const minSavingRatio = Number.isFinite(config?.minSavingRatio)
    ? Math.min(0.9, Math.max(0, config.minSavingRatio))
    : 0.10
  for (const stage of candidates) {
    if (!action.force && threshold !== null && currentTokens <= threshold) break
    const endSeq = nextStageStartSeq(state, stage.id)
    if (!Number.isFinite(endSeq)) continue
    const events = await session.readEvents()
    const eventsBySeq = new Map(events.map((event) => [event.seq, event]))
    const earlyCutoff = earlyAttemptCutoff(stage, endSeq)
    const isEarly = earlyCutoff !== undefined
    const selectEnd = isEarly ? earlyCutoff : endSeq
    const candidateSurface = stageSurfaceNodes(session.surface.nodes, stage.startSeq, selectEnd)
    const surface = candidateSurface.filter((seq) => isStageContentEvent(eventsBySeq.get(seq)))
    if (surface.length === 0) {
      log.push(`#${stage.id}: 未找到${isEarly ? '较早废案' : '原'} surface 范围（可能已压缩），跳过`)
      continue
    }
    // After an earlier compaction the surface order contains a summary at the
    // old position and a refreshed system message, so seq numbers alone are
    // not positional anymore. Only replace a verified contiguous surface run.
    const positions = surface.map((seq) => session.surface.nodes.indexOf(seq))
    if (positions.some((position, index) => index > 0 && position !== positions[index - 1] + 1)) {
      log.push(`#${stage.id}: 过滤后的节点在 surface 中不连续，拒绝替换（避免把系统或上一阶段摘要卷入）。`)
      continue
    }
    const surfaceSnapshot = session.surface.nodes.join(',')
    const before = measure
    const heuristicBySeq = new Map(before.nodes.map((node) => [node.seq, node.heuristicTokens]))
    const shadowedTokenCount = surface.reduce((sum, seq) => sum + (heuristicBySeq.get(seq) ?? 0), 0)
    const transcript = collectStageTranscript(events, stage.startSeq, selectEnd)
    const stageNumber = state.stages.findIndex((item) => item.id === stage.id) + 1
    const promptStage = isEarly ? { ...stage, attempts: stage.attempts.slice(0, -1) } : stage
    const wantedScope = isEarly ? 'early' : 'stage'

    const cacheRoot = defaultViewRoot()
    const cacheKey = {
      sessionId: session.id,
      stageId: stage.id,
      stageName: stage.name,
      startSeq: stage.startSeq,
      acceptedSeq: stage.acceptedSeq,
      scope: wantedScope,
      promptVersion: VIEW_PROMPT_VERSION,
    }
    const loaded = await loadAlignmentView(cacheRoot, session.id, stage.id, {
      startSeq: stage.startSeq,
      acceptedSeq: stage.acceptedSeq,
    })
    const cached = loaded !== null
      && (loaded.scope ?? 'stage') === wantedScope
      && loaded.promptVersion === VIEW_PROMPT_VERSION
      ? loaded
      : null
    let view
    let source = 'llm'
    if (action.mechanical === true) {
      // Deliberate zero-LLM baseline: drop old assistant text and keep only the
      // user feedback + acceptance checklist. This mirrors observation masking
      // (The Complexity Trap, 2025) without paying for a summary call.
      source = 'mechanical'
      view = {
        text: buildMechanicalView(promptStage, '', isEarly ? { early: true } : {}),
        provider: 'redo-ledger/mechanical',
        model: 'none',
        usage: undefined,
        warning: '用户指定 --mechanical（零 LLM 基线）',
      }
    } else if (cached !== null) {
      view = { text: cached.text, provider: cached.provider, model: cached.model, usage: cached.usage }
      source = 'llm-cache'
    } else {
      try {
        if (!transcript.trim()) throw new Error('阶段没有可读的文本记录')
        view = await generateView(ctx, agent, promptStage, stageNumber, transcript, invocation.signal, isEarly ? { early: true } : {})
        await saveAlignmentView(cacheRoot, { ...cacheKey, ...view })
      } catch (error) {
        // The mechanical archive is explicit about not being a semantic alignment.
        source = 'mechanical'
        view = {
          text: buildMechanicalView(promptStage, '', isEarly ? { early: true } : {}),
          provider: 'redo-ledger/mechanical',
          model: 'none',
          usage: undefined,
          warning: messageOf(error),
        }
      }
    }

    const checkpoint = buildArchiveMessage(stage, view.text, isEarly, state)
    const compactionId = checkpoint.source.compactionId
    checkpoint.source = {
      kind: 'compact-checkpoint',
      compactionId,
      ...(invocation.commandId === undefined ? {} : { sourceCommandId: invocation.commandId }),
    }
    // LLM view generation is async. Never replace a surface that changed in
    // the meantime (new user message, another compaction, etc.).
    if (session.surface.nodes.join(',') !== surfaceSnapshot) {
      log.push(`#${stage.id}: 生成对齐视图期间 surface 已变化，放弃本次替换（不写入任何 compaction 事件）。`)
      continue
    }
    if (meter.estimateMessage) {
      const estimatedAfter = meter.estimateMessage(checkpoint)
      const maxAfter = Math.floor(shadowedTokenCount * (1 - minSavingRatio))
      if (estimatedAfter >= maxAfter) {
        log.push(`#${stage.id}: 归档约 ${estimatedAfter} tokens，原文 ${shadowedTokenCount} tokens；未达到至少 ${Math.round(minSavingRatio * 100)}% 的节省门槛，未替换${source === 'mechanical' ? `（${view.warning}）` : ''}`)
        continue
      }
    }

    const start = surface[0]
    const end = surface[surface.length - 1]
    const commonData = {
      compactionId,
      ...(invocation.commandId === undefined ? {} : { sourceCommandId: invocation.commandId }),
    }
    const startData = { ...commonData, turn }
    let started = false
    let closed = false
    try {
      const startEvent = session.append('compaction/start', startData)
      started = true
      const summaryBlocks = [{ type: 'text', text: view.text }]
      const summaryEvent = session.append('compaction/summary', {
        ...commonData,
        summary: summaryBlocks,
        ...(source === 'llm' ? { rawOutput: summaryBlocks, llmStreamCall: true } : {}),
        shadowedRange: { start, end },
        shadowedSeqs: [...surface],
        shadowedTokenCount,
        provider: view.provider,
        model: view.model,
        ...(view.usage === undefined ? {} : { usage: view.usage }),
      })
      session.append('user/message', checkpoint, {
        surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...surface],
      })
      session.append('compaction/end', startData)
      closed = true
    } catch (error) {
      if (started && !closed) {
        try { session.append('compaction/end', { ...startData, error: messageOf(error) }) } catch {}
      }
      return fail(`redo-ledger: 阶段 #${stage.id} 替换失败：${messageOf(error)}`)
    }

    const after = meter.measure(session)
    currentTokens = after.totalTokens
        log.push(`#${stage.id}「${stage.name}」已压缩：${before.totalTokens} → ${after.totalTokens} tokens；原 ${surface.length} 个 surface 节点 → 1 条${isEarly ? `较早废案归档（保留最新第 ${stage.attempts.length} 次及以后全文）` : '归档'}（${source}）${source === 'mechanical' ? `；对齐视图未生成，原因：${view.warning}` : ''}。`)
  }

  if (log.length === 0) return success('redo-ledger compact: 没有可压缩的阶段。')
  return success([
    'redo-ledger compact 完成：',
    ...log,
    `当前 totalTokens=${currentTokens}${threshold === null ? '' : `（阈值 ${threshold}）`}`,
    '原文仍在会话日志中；可用 /redo-ledger restore <阶段编号>（默认 fork 精确分支；--text 做文本级恢复）。',
  ].join('\n'))
}

function autoThreshold(measure, window, config) {
  const ratio = Number.isFinite(config?.thresholdRatio) ? config.thresholdRatio : DEFAULT_THRESHOLD_RATIO
  return typeof window === 'number' ? Math.floor(window * ratio) : null
}

async function maybeAutoCompact(ctx, payload, config) {
  if (config?.auto === false) return
  const agent = payload.agent
  const header = agent.session.header
  // v0.6 is for the primary work session only, not subagents.
  if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) return

  const events = await agent.session.readEvents()
  const state = foldLedgerFromEvents(events)
  if (orderCompressibleStages(state).length === 0) return
  const meter = getService(ctx, 'tokenMeter')
  if (!meter?.measure) return
  const measure = meter.measure(agent.session)
  let pressure = {}
  try { pressure = meter.contextPressure?.(agent.session) ?? {} } catch { pressure = {} }
  const window = pressure.contextWindow ?? agent.session.requestContext?.()?.contextWindow
  const threshold = autoThreshold(measure, window, config)
  if (threshold === null || measure.totalTokens <= threshold) return

  const result = await runCompaction(
    ctx,
    { agent, signal: payload.signal, commandId: undefined },
    state,
    { dryRun: false, force: false },
    config,
    payload.turn,
  )
  if (!result.ok) ctx.logger?.warn?.(`redo-ledger: auto compact skipped: ${result.text}`)
  else ctx.logger?.info?.(`redo-ledger: auto compact: ${result.text.split('\n').slice(0, 4).join(' / ')}`)
}

function findCurrentStageCheckpoint(events, session, stage) {
  const surface = new Set(session.surface.nodes)
  const summaries = events.filter((event) => event.type === 'compaction/summary')
  let found = null
  for (const event of events) {
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'compact-checkpoint') continue
    if (!surface.has(event.seq)) continue
    const summary = summaries.find((item) => item.data?.compactionId === event.data.source.compactionId)
    if (!summary) continue
    const text = (summary.data.summary ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (text.includes(`#${stage.id}「${stage.name}」`)) found = { checkpointSeq: event.seq, summary }
  }
  return found
}

async function runRestore(ctx, invocation, state, action) {
  const agent = invocation.agent
  const session = agent.session
  if (agent.status !== undefined && agent.status !== 'idle') {
    return fail('redo-ledger restore: 当前 agent 正在运行；等它空闲后再执行。')
  }
  const stage = state.stages.find((item) => item.id === action.stageId)
  if (!stage) return fail(`redo-ledger restore: 阶段 #${action.stageId} 不存在。`)
  if (!stage.accepted) return fail(`redo-ledger restore: 阶段 #${action.stageId} 尚未验收，不能恢复。`)

  const events = await session.readEvents()
  const found = findCurrentStageCheckpoint(events, session, stage)
  if (!found) {
    return fail(`redo-ledger restore: 没有找到阶段 #${stage.id}「${stage.name}」在当前 surface 上的归档 checkpoint（可能未压缩或已恢复）。`)
  }
  let forkNotice = ''
  if (action.textOnly !== true) {
    const controller = getService(ctx, 'sessionController')
    if (controller && typeof controller.fork === 'function') {
      const start = events.find((event) => event.type === 'compaction/start'
        && event.data?.compactionId === found.summary.data?.compactionId)
      if (start && start.seq > 0) {
        try {
          let boundary = start.seq - 1
          if (start.data?.sourceCommandId !== undefined) {
            const command = events.find((event) => event.type === 'command/run'
              && event.data?.commandId === start.data.sourceCommandId)
            if (command && command.seq > 0) boundary = command.seq - 1
          }
          const forked = await controller.fork({ sessionId: session.id, atSeq: boundary })
          if (forked?.sessionId) {
            return success([
              `redo-ledger restore: 已为阶段 #${stage.id}「${stage.name}」创建精确回滚分支 ${forked.sessionId}（文件级 fork，atSeq=${boundary}）。`,
              '该分支保留压缩前的逐条消息、角色与工具输出；当前会话不变。请到会话列表打开这个新分支继续。',
              `如果只需要把原文拼回当前会话，可用 /redo-ledger restore ${stage.id} --text。`,
            ].join('\n'))
          }
        } catch (error) {
          forkNotice = `（fork 恢复不可用，已退回文本级恢复：${messageOf(error)}）\n`
        }
      }
    }
  }
  const shadowedSeqs = found.summary.data?.shadowedSeqs
  const transcript = Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0
    ? collectTranscriptForSeqs(events, shadowedSeqs)
    : collectStageTranscript(events, stage.startSeq, nextStageStartSeq(state, stage.id) ?? stage.acceptedSeq)
  if (!transcript.trim()) return fail('redo-ledger restore: 原始阶段的文本记录为空。')

  const restoreText = [
    `[redo-ledger restore] 用户要求取消阶段 #${stage.id}「${stage.name}」的压缩。`,
    '下面把该 checkpoint 遮蔽的原用户/助手文本拼回成一条消息；这不是原始消息序列的逐条恢复，工具输出等未包含在内。',
    '归档摘要仍留在 append-only 日志中；本消息替换当前 surface 上的那个 checkpoint。',
    '',
    transcript,
  ].join('\n')
  const restoreMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: restoreText }],
    source: { kind: 'user' },
  }
  session.append('user/message', restoreMessage, {
    surfaceOp: { op: 'replace', startSeq: found.checkpointSeq, endSeq: found.checkpointSeq },
    sourceEventSeqs: [found.checkpointSeq],
  })
  return success(`${forkNotice}redo-ledger restore: 已把阶段 #${stage.id}「${stage.name}」的原始文本拼回，替换了 checkpoint seq ${found.checkpointSeq}。这是文本级恢复，不是逐条消息撤销。`)
}

async function handleCommand(ctx, invocation, config) {
  let events
  try {
    events = await invocation.agent.session.readEvents()
  } catch (error) {
    return fail(`redo-ledger: 无法读取会话记录：${messageOf(error)}`)
  }

  // command/run is appended before the handler is invoked. Fold the history
  // before the current record, then apply the current record exactly once.
  // (Applying it both through the fold and directly used to double every redo.)
  const commandEvents = events.filter((event) =>
    event?.type === 'command/run' && event.data?.name === 'redo-ledger')
  const currentEvent = commandEvents.find((event) =>
    invocation.commandId !== undefined && event.data?.commandId === invocation.commandId)
    ?? commandEvents[commandEvents.length - 1]
  const priorEvents = currentEvent === undefined
    ? events
    : events.filter((event) => event !== currentEvent)
  const state = foldLedgerFromEvents(priorEvents)
  let result
  try {
    result = applyCommandEvent(state, invocation.rawInput, currentEvent?.seq)
  } catch (error) {
    return fail(`redo-ledger: ${messageOf(error)}`)
  }

  if (!result.ok) return fail(result.output)

  if (result.action?.type === 'redo') {
    if (invocation.signal.aborted) {
      return fail('redo-ledger: 已记录作废，但命令已被取消；重做提示未发送。')
    }
    const prompt = renderRedoPrompt(state)
    try {
      invocation.agent.followup(makeUserMessage(prompt))
    } catch (error) {
      return fail(`${result.output}\n但重做提示发送失败：${messageOf(error)}`)
    }
    return success(`${result.output}\n已把重做提示发给模型；本次不会删除任何历史。`)
  }

  if (result.action?.type === 'compact') {
    try {
      return await runCompaction(ctx, invocation, state, result.action, config)
    } catch (error) {
      return fail(`redo-ledger compact: ${messageOf(error)}`)
    }
  }

  if (result.action?.type === 'restore') {
    try {
      return await runRestore(ctx, invocation, state, result.action)
    } catch (error) {
      return fail(`redo-ledger restore: ${messageOf(error)}`)
    }
  }

  if (
    /^\s*accept(?:\s|$)/.test(invocation.rawInput ?? '')
    && currentEvent !== undefined
  ) {
    const stage = activeStageOf(state)
    if (stage?.accepted && stage.acceptedSeq === currentEvent.seq && stage.attempts.length >= 3) {
      const cutoff = earlyAttemptCutoff(stage, stage.acceptedSeq)
      const isEarly = cutoff !== undefined
      const wantedScope = isEarly ? 'early' : 'stage'
      const promptStage = isEarly ? { ...stage, attempts: stage.attempts.slice(0, -1) } : stage
      const cacheRoot = defaultViewRoot()
      const saved = await loadAlignmentView(cacheRoot, invocation.agent.session.id, stage.id, {
        startSeq: stage.startSeq,
        acceptedSeq: stage.acceptedSeq,
      })
      if (saved && (saved.scope ?? 'stage') === wantedScope && saved.promptVersion === VIEW_PROMPT_VERSION) {
        return success(`${result.output}\n阶段收口：对齐视图已有缓存。`)
      }
      try {
        const transcript = collectStageTranscript(events, stage.startSeq, isEarly ? cutoff : stage.acceptedSeq)
        if (!transcript.trim()) throw new Error('阶段没有可读的文本记录')
        const stageNumber = state.stages.findIndex((item) => item.id === stage.id) + 1
        const view = await generateView(ctx, invocation.agent, promptStage, stageNumber, transcript, invocation.signal, isEarly ? { early: true } : {})
        await saveAlignmentView(cacheRoot, {
          sessionId: invocation.agent.session.id,
          stageId: stage.id,
          stageName: stage.name,
          startSeq: stage.startSeq,
          acceptedSeq: stage.acceptedSeq,
          scope: wantedScope,
          promptVersion: VIEW_PROMPT_VERSION,
          ...view,
        })
        return success(`${result.output}\n阶段收口：已预生成并缓存${isEarly ? '较早废案' : '阶段'}对齐视图（${view.provider}/${view.model}）。`)
      } catch (error) {
        return success(`${result.output}\n阶段收口：对齐视图预生成失败，compact 时会重试：${messageOf(error)}`)
      }
    }
  }

  return success(result.output)
}

export function apply(ctx, config = {}) {
  ctx.effect(() => ctx.commands.register({
    definitionId: 'dsh-redo-ledger',
    name: 'redo-ledger',
    description: '记录阶段验收清单、废案反馈和重点标记；redo 时发送显式重做提示，compact 时做 v0.6 阶段归档压缩',
    input: {
      hint: '[help|status|stage <名称>|check <要求>|tick <n>|untick <n>|accept [备注]|pin [on|off]|importance <low|normal|high>|invariant <要求原文>|redo [反馈]|compact [--dry-run] [--force] [--mechanical]|restore <阶段编号>]',
    },
    handler: (invocation) => handleCommand(ctx, invocation, config),
  }), 'redo-ledger command')

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      await maybeAutoCompact(ctx, payload, config)
    } catch (error) {
      ctx.logger?.warn?.(`redo-ledger: auto compact failed: ${messageOf(error)}`)
    }
    return next()
  })

  ctx.effect(() => {
    const disposers = new Map()
    const agents = getService(ctx, 'agents')
    const registerFor = (agent) => {
      if (!agent || disposers.has(agent)) return
      if (typeof agents?.roots === 'function' && !agents.roots().includes(agent)) return
      const tools = agent.ctx?.tools
      if (!tools?.register) return
      try {
        disposers.set(agent, tools.register(createRecallTool()))
      } catch (error) {
        ctx.logger?.warn?.(`redo-ledger: could not register recall tool: ${messageOf(error)}`)
      }
    }
    const offCreated = ctx.on?.('agent/created', (payload) => registerFor(payload?.agent))
    for (const agent of agents?.roots?.() ?? []) registerFor(agent)
    return () => {
      try { offCreated?.() } catch {}
      for (const dispose of disposers.values()) {
        try { dispose?.() } catch {}
      }
    }
  }, 'redo-ledger recall tool')
}
