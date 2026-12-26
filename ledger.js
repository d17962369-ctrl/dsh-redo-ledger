/**
 * Pure ledger rules for dsh-redo-ledger.
 *
 * The ledger is reconstructed from the user's `/redo-ledger` command/run
 * records in the Session log. This module has no DSH imports and is covered
 * by node:test.
 */

export const COMMAND_NAME = 'redo-ledger'

export const HELP_TEXT = [
  'redo-ledger · 长任务重做台账',
  '',
  '默认开启：本会话出现第一条用户消息后，自动建立阶段 #1「当前阶段」，不需要先发 /redo-ledger stage。',
  '已有阶段之前，直接发 /redo-ledger redo [反馈]、check 等命令即可使用这个默认阶段。',
  '/redo-ledger status                 查看阶段、清单和废案',
  '/redo-ledger stage <阶段名>          给尚未命名的自动阶段命名；已验收后开始新阶段',
  '/redo-ledger check <验收要求>        给当前阶段添加一条可判定的验收项',
  '/redo-ledger tick <序号>             勾选验收项',
  '/redo-ledger untick <序号>           取消勾选',
  '/redo-ledger accept [备注]           验收通过（需要清单全部已勾选）',
  '/redo-ledger pin [on|off]            标记/取消当前阶段为重点（不参与自动/手动压缩）',
  '/redo-ledger importance <low|normal|high>  设置当前阶段的重要度（用于压缩顺序）',
  '/redo-ledger invariant <要求原文>    记录永久硬约束；每次压缩后随归档原样重申',
  '/redo-ledger redo [反馈]             记录一次作废尝试，并发送重做提示',
  '/redo-ledger compact [--dry-run] [--force] [--mechanical]  对历史阶段做一次压缩检查（v0.6 alpha）',
  '/redo-ledger restore <阶段编号> [--text]  默认创建精确回滚分支；--text 只做文本拼回',
  '/redo-ledger help                    显示本说明',
  '',
  'redo 不会删除上下文；它只记录台账并发送一个显式重做提示。',
  'compact 是 v0.6 alpha 的显式压缩入口；--dry-run 只报告，--force 无条件执行；',
  '--mechanical 不调用 LLM，使用机械归档作为 masking 基线。',
  '状态来自本会话的 command/run 记录，不新增会话事件类型。',
].join('\n')

export function createLedgerState() {
  return { nextStageId: 1, stages: [], activeId: null, invariants: [] }
}

/** Return the active stage object, if any. */
export function activeStageOf(state) {
  return state.stages.find((stage) => stage.id === state.activeId) ?? null
}

function singleLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function startStage(state, name) {
  const stage = {
    id: state.nextStageId++,
    name,
    pinned: false,
    importance: 'normal',
    accepted: false,
    acceptedNote: null,
    checks: [],
    attempts: [],
  }
  state.stages.push(stage)
  state.activeId = stage.id
  return stage
}

/**
 * A session starts its ledger by default. The implicit stage begins at the
 * first real user message, but only when that message comes before the first
 * redo-ledger command. A session that explicitly starts with `/stage` keeps
 * the original boundary semantics (the command seq is the start).
 */
function autoStartUserEvent(events) {
  const firstUser = events.find((event) =>
    event?.type === 'user/message'
    && Number.isFinite(event.seq)
    && event.data?.source?.kind === 'user')
  if (firstUser === undefined) return undefined
  const firstCommand = events.find((event) =>
    event?.type === 'command/run' && event.data?.name === COMMAND_NAME)
  if (firstCommand !== undefined && firstCommand.seq < firstUser.seq) return undefined
  return firstUser
}

function ensureActive(state) {
  const active = activeStageOf(state)
  if (active !== null) return active
  return startStage(state, '当前阶段')
}

function ok(output, extra = {}) {
  return { ok: true, output, ...extra }
}

function fail(output) {
  return { ok: false, output }
}

function parseIndex(value) {
  if (!/^[1-9]\d*$/.test(value)) return null
  return Number(value)
}

function formatChecklist(stage) {
  if (stage.checks.length === 0) return ['  还没有验收项（用 /redo-ledger check <要求> 添加）']
  return stage.checks.map((item, i) => `  ${i + 1}. [${item.done ? 'x' : ' '}] ${item.text}`)
}

function formatAttempts(stage) {
  if (stage.attempts.length === 0) return ['  还没有作废记录。']
  return stage.attempts.map((attempt, i) =>
    `  - 第 ${i + 1} 次：${attempt.feedback || '（用户没有填写反馈）'}`)
}

export function renderStatus(state) {
  const invariants = state.invariants ?? []
  const invariantLines = []
  if (invariants.length > 0) {
    invariantLines.push('', '永久硬约束（原文，不参与摘要）：')
    invariants.forEach((item, index) => invariantLines.push(`  ${index + 1}. ${typeof item === 'string' ? item : item.text}`))
  }
  if (state.stages.length === 0) {
    return [
      'redo-ledger · 还没有阶段。',
      '用 /redo-ledger stage <阶段名> 开始；也可以直接 /redo-ledger redo [反馈]。',
      ...invariantLines,
    ].join('\n')
  }

  const lines = ['redo-ledger · 阶段台账']
  for (const stage of state.stages) {
    const done = stage.checks.filter((item) => item.done).length
    const current = stage.id === state.activeId ? '▶' : ' '
    lines.push(
      `${current} #${stage.id} ${stage.name} · ${stage.accepted ? '已验收' : '未验收'}`
      + ` · 重要度 ${stage.importance ?? 'high'}`
      + `${stage.pinned ? ' · ★重点' : ''} · 废案 ${stage.attempts.length} · 清单 ${done}/${stage.checks.length}`,
    )
  }

  lines.push(...invariantLines)

  const stage = activeStageOf(state)
  if (stage !== null) {
    lines.push('', `当前阶段 #${stage.id}「${stage.name}」`)
    if (stage.accepted && stage.acceptedNote) lines.push(`验收备注：${stage.acceptedNote}`)
    lines.push('验收清单：', ...formatChecklist(stage))
    lines.push('被否决的尝试：', ...formatAttempts(stage))
  }
  return lines.join('\n')
}

/**
 * Apply one `/redo-ledger` input to a ledger state in place.
 *
 * Invalid input leaves the state untouched. The returned `action` lets the
 * command adapter know when a redo prompt should be injected.
 */
export function applyLedgerCommand(state, rawInput) {
  const input = String(rawInput ?? '').trim()
  if (!input || input === 'help' || input === '?') return ok(HELP_TEXT)

  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input)
  const verb = match[1].toLowerCase()
  const argument = (match[2] ?? '').trim()
  const argumentLine = singleLine(argument)

  switch (verb) {
    case 'status':
      return ok(renderStatus(state))

    case 'stage': {
      const name = argumentLine
      if (!name) return fail('用法：/redo-ledger stage <阶段名>')
      const active = activeStageOf(state)
      if (active !== null && !active.accepted) {
        if (active.autoStarted && active.attempts.length === 0 && active.checks.length === 0) {
          active.name = name
          active.autoStarted = false
          return ok(`已把自动开启的默认阶段 #${active.id} 命名为「${name}」，并沿用从本会话第一条用户消息开始的记录。`)
        }
        return fail(
          `当前阶段 #${active.id}「${active.name}」还没验收。`
          + '先 /redo-ledger accept [备注] 验收，或继续当前阶段。',
        )
      }
      const stage = startStage(state, name)
      return ok(`已开始阶段 #${stage.id}「${stage.name}」。接下来用 /redo-ledger check <验收要求> 添加验收项。`)
    }

    case 'check': {
      const stage = ensureActive(state)
      if (stage.accepted) return fail('当前阶段已验收；如果要重做，请先 /redo-ledger redo [反馈]。')
      if (!argumentLine) return fail('用法：/redo-ledger check <一条可判定的验收要求>')
      if (stage.checks.some((item) => item.text === argumentLine)) {
        return fail('这条验收要求已经在清单里。')
      }
      stage.checks.push({ text: argumentLine, done: false })
      return ok(`已添加验收项 #${stage.checks.length}：${argumentLine}`)
    }

    case 'tick':
    case 'untick': {
      const stage = activeStageOf(state)
      if (stage === null) return fail('还没有阶段；先 /redo-ledger stage <阶段名>。')
      if (stage.accepted) return fail('当前阶段已验收；先 /redo-ledger redo [反馈] 才能修改验收项。')
      const index = parseIndex(argument)
      if (index === null || index > stage.checks.length) {
        return fail(`用法：/redo-ledger ${verb} <验收项序号>；当前有 ${stage.checks.length} 项。`)
      }
      const item = stage.checks[index - 1]
      const next = verb === 'tick'
      if (item.done === next) return ok(`验收项 #${index} 已经是${next ? '已勾选' : '未勾选'}状态。`)
      item.done = next
      return ok(`验收项 #${index} 已${next ? '勾选' : '取消勾选'}：${item.text}`)
    }

    case 'accept': {
      const stage = activeStageOf(state)
      if (stage === null) return fail('还没有阶段；先 /redo-ledger stage <阶段名>。')
      if (stage.accepted) return ok(`阶段 #${stage.id}「${stage.name}」已经验收过了。`)
      if (stage.checks.length === 0) {
        return fail('还没有验收清单。先用 /redo-ledger check <验收要求> 添加至少一条。')
      }
      const pending = stage.checks.filter((item) => !item.done).length
      if (pending > 0) return fail(`还有 ${pending} 条验收项未勾选；全部 tick 后再 accept。`)
      stage.accepted = true
      stage.acceptedNote = argumentLine || null
      return ok(`阶段 #${stage.id}「${stage.name}」已验收。现在可以 /redo-ledger stage <下一阶段名>。`)
    }

    case 'pin': {
      const stage = ensureActive(state)
      let next
      if (!argumentLine || argumentLine.toLowerCase() === 'toggle') next = !stage.pinned
      else if (['on', 'true', '1', 'yes'].includes(argumentLine.toLowerCase())) next = true
      else if (['off', 'false', '0', 'no'].includes(argumentLine.toLowerCase())) next = false
      else return fail('用法：/redo-ledger pin [on|off]')
      stage.pinned = next
      return ok(`阶段 #${stage.id}「${stage.name}」${next ? '已标记为 ★重点' : '已取消重点标记'}。`
        + '（pin 阶段不会成为本插件的压缩候选。）')
    }

    case 'importance': {
      const stage = ensureActive(state)
      const value = argumentLine.toLowerCase()
      if (!['low', 'normal', 'high'].includes(value)) {
        return fail('用法：/redo-ledger importance <low|normal|high>')
      }
      stage.importance = value
      stage.importanceSetByUser = true
      return ok(`阶段 #${stage.id}「${stage.name}」的重要度已设为 ${value}。压缩候选会按 low → normal → high 排序；pin 仍是独立硬保护。`)
    }

    case 'invariant': {
      state.invariants ??= []
      if (!argumentLine || argumentLine.toLowerCase() === 'list') {
        const lines = ['永久硬约束（原文，不参与摘要）：']
        if (state.invariants.length === 0) lines.push('（还没有。用 /redo-ledger invariant <要求原文> 添加）')
        else state.invariants.forEach((item, index) => lines.push(`${index + 1}. ${item.text}`))
        return ok(lines.join('\n'))
      }
      if (state.invariants.some((item) => item.text === argumentLine)) {
        return fail('这条永久硬约束已经记录过了。')
      }
      state.invariants.push({ text: argumentLine })
      return ok(`已记录永久硬约束 #${state.invariants.length}：${argumentLine}（原文保存；每次压缩后的归档都会重申它）。`)
    }

    case 'redo': {
      const stage = ensureActive(state)
      const feedback = argumentLine
      const wasAccepted = stage.accepted
      if (wasAccepted) {
        stage.accepted = false
        stage.acceptedNote = null
      }
      stage.attempts.push({ feedback })
      for (const item of stage.checks) item.done = false
      return ok(
        `${wasAccepted ? '已重新打开已验收阶段；' : ''}`
        + `已记录阶段 #${stage.id}「${stage.name}」第 ${stage.attempts.length} 次作废。`
        + (feedback ? `反馈：${feedback}` : '用户没有填写反馈。'),
        { action: { type: 'redo', stageId: stage.id, attempt: stage.attempts.length } },
      )
    }

    case 'compact':
      return ok('compact 请求已接收。', {
        action: {
          type: 'compact',
          dryRun: /\s--dry-run(?:\s|$)/.test(` ${argumentLine} `),
          force: /\s--force(?:\s|$)/.test(` ${argumentLine} `),
          mechanical: /\s--mechanical(?:\s|$)/.test(` ${argumentLine} `),
        },
      })

    case 'restore': {
      const tokens = argument.trim().split(/\s+/).filter(Boolean)
      const stageId = parseIndex(tokens[0] ?? '')
      if (stageId === null) return fail('用法：/redo-ledger restore <阶段编号>')
      if (tokens.length > 1 && !(tokens.length === 2 && tokens[1] === '--text')) {
        return fail('用法：/redo-ledger restore <阶段编号> [--text]')
      }
      return ok(`restore 请求已接收：阶段 #${stageId}。`, {
        action: { type: 'restore', stageId, textOnly: tokens.includes('--text') },
      })
    }

    default:
      return fail(`未知子命令：${verb}\n\n${HELP_TEXT}`)
  }
}

/**
 * Apply one already-logged `/redo-ledger` command and attach its event
 * boundary metadata. The command/run record is appended BEFORE its handler
 * runs, so a handler must fold the log with the current record removed and
 * then call this exactly once. This prevents the same command being applied
 * twice (e.g. one redo incrementing attempts by two).
 */
export function applyCommandEvent(state, rawInput, eventSeq) {
  const raw = String(rawInput ?? '')
  const result = applyLedgerCommand(state, raw)
  if (!result.ok) return result
  const stage = activeStageOf(state)
  if (stage !== null && stage.startSeq === undefined && eventSeq !== undefined) {
    stage.startSeq = eventSeq
  }
  if (stage !== null && /^\s*redo(?:\s|$)/.test(raw) && eventSeq !== undefined) {
    const attempt = stage.attempts.at(-1)
    if (attempt !== undefined && attempt.startSeq === undefined) attempt.startSeq = eventSeq
  }
  if (stage !== null && /^\s*accept(?:\s|$)/.test(raw) && eventSeq !== undefined) {
    stage.acceptedSeq = eventSeq
  }
  return result
}

/**
 * Fold all `/redo-ledger` command/run args in a session log.
 * Other commands and event types are ignored.
 */
export function foldLedgerFromEvents(events) {
  const state = createLedgerState()
  const autoUser = autoStartUserEvent(events)
  if (autoUser !== undefined) {
    const stage = startStage(state, '当前阶段')
    stage.startSeq = autoUser.seq
    stage.autoStarted = true
  }
  for (const event of events) {
    if (event?.type !== 'command/run') continue
    if (event.data?.name !== COMMAND_NAME) continue
    applyCommandEvent(state, event.data.args ?? '', event.seq)
  }
  return state
}

/**
 * Build the model-visible follow-up message used by `redo`.
 * The prompt deliberately keeps the original context: it never asks to delete
 * or rewrite history, and it labels unprovided reasons instead of inventing them.
 */
export function renderRedoPrompt(state) {
  const stage = activeStageOf(state)
  if (stage === null) {
    throw new Error('redo-ledger: no active stage to render')
  }

  const lines = [
    '【redo-ledger】用户明确要求整版重做当前阶段。请给出一个完整的新版本，不要只修改措辞或局部补丁。',
    `当前阶段：#${stage.id}「${stage.name}」`,
  ]

  const accepted = state.stages.filter((item) => item.accepted && item.id !== stage.id)
  if (accepted.length > 0) {
    lines.push(`此前已验收的阶段：${accepted.map((item) => `#${item.id}「${item.name}」`).join('、')}`)
  }

  if (stage.attempts.length > 0) {
    lines.push('', '已被用户否决的尝试（只按用户提供的反馈记录，不要自行补造原因）：')
    stage.attempts.forEach((attempt, index) => {
      lines.push(`${index + 1}. ${attempt.feedback || '（用户未说明原因）'}`)
    })
  }

  if ((state.invariants ?? []).length > 0) {
    lines.push('', '永久硬约束（原文，不参与摘要；任何阶段都必须遵守）：')
    state.invariants.forEach((item, index) => lines.push(`${index + 1}. ${item.text}`))
  }

  lines.push('', '当前生效的验收清单：')
  if (stage.checks.length === 0) lines.push('（尚未记录验收项。请先依据已有要求工作，不要编造用户要求。）')
  else stage.checks.forEach((item, index) => lines.push(`${index + 1}. [${item.done ? 'x' : ' '}] ${item.text}`))

  lines.push(
    '',
    '执行约束：',
    '- 这是显式重做请求，不表示已清空或摘要历史；继续参考原始任务、已验收成果和仍有效的约束。',
    '- 不要再次采用上面已被用户否决的做法；若某条反馈不够明确，只问关键问题。',
    '- 不要把自己的推断写成用户说过的话，也不要把“未判定”的差异当成错误。',
    '- 完成后逐条说明验收清单对应的证据。',
  )
  return lines.join('\n')
}
