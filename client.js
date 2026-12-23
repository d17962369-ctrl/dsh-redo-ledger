/**
 * Browser half of dsh-redo-ledger: a read-only context section for the
 * built-in Session panel. It never mutates the session. Ledger state is
 * folded from command/run events; archive text comes from the checkpoint
 * nodes that are still on the current surface.
 */
window.__ModuleLoader__.load({
  id: 'dsh-redo-ledger',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const EMPTY_WINDOW = Object.freeze({ entries: [], hasMore: false, revision: 0, change: 'reset' })
    const muted = { opacity: 0.62 }
    const line = { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }
    const box = {
      border: '1px solid rgba(127,127,127,0.28)',
      borderRadius: '8px',
      padding: '7px 8px',
      background: 'rgba(127,127,127,0.055)',
    }
    const subtle = {
      border: '1px solid rgba(127,127,127,0.22)',
      borderRadius: '999px',
      padding: '0 7px',
      fontSize: '11px',
      opacity: 0.9,
    }
    const stageButton = {
      display: 'block',
      width: '100%',
      textAlign: 'left',
      color: 'inherit',
      cursor: 'pointer',
      font: 'inherit',
      padding: '7px 8px',
      borderRadius: '8px',
      border: '1px solid rgba(127,127,127,0.24)',
      background: 'transparent',
    }
    const selectedStageButton = {
      ...stageButton,
      background: 'rgba(79,140,255,0.14)',
      borderColor: 'rgba(79,140,255,0.55)',
    }
    const pre = {
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      fontSize: '11px',
      lineHeight: 1.5,
      maxHeight: '260px',
      overflow: 'auto',
      margin: '4px 0 0',
      padding: '6px',
      borderRadius: '6px',
      background: 'rgba(127,127,127,0.09)',
    }

    function textOfBlocks(blocks) {
      if (typeof blocks === 'string') return blocks
      if (!Array.isArray(blocks)) return ''
      return blocks
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
      }

    function messageText(event) {
      if (event?.type === 'user/message') return textOfBlocks(event.data?.content)
      if (event?.type === 'assistant/message') return textOfBlocks(event.data?.message?.content)
      if (event?.type === 'system/message') return textOfBlocks(event.data?.message?.content)
      return ''
    }

    // The host ledger is the source of truth for what a command means. This
    // small browser mirror only needs the state that is visible in the panel.
    function newLedger() {
      return { nextStageId: 1, stages: [], activeId: null, invariants: [] }
    }

    function activeOf(state) {
      return state.stages.find((stage) => stage.id === state.activeId) ?? null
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

    function ensureActive(state) {
      return activeOf(state) ?? startStage(state, '当前阶段')
    }

    function applyLedgerInput(state, raw) {
      const input = String(raw ?? '').trim()
      if (!input || input === 'help' || input === '?') return
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input)
      if (!match) return
      const verb = match[1].toLowerCase()
      const rawArg = (match[2] ?? '').trim()
      const argument = rawArg.replace(/\s+/g, ' ').trim()
      switch (verb) {
        case 'stage': {
          if (!argument) return
          const active = activeOf(state)
          if (active !== null && !active.accepted) return
          startStage(state, argument)
          return
        }
        case 'check': {
          const stage = ensureActive(state)
          if (stage.accepted || !argument || stage.checks.some((item) => item.text === argument)) return
          stage.checks.push({ text: argument, done: false })
          return
        }
        case 'tick':
        case 'untick': {
          const stage = activeOf(state)
          if (!stage || stage.accepted || !/^[1-9]\d*$/.test(argument)) return
          const item = stage.checks[Number(argument) - 1]
          if (item) item.done = verb === 'tick'
          return
        }
        case 'accept': {
          const stage = activeOf(state)
          if (!stage || stage.accepted || stage.checks.length === 0 || stage.checks.some((item) => !item.done)) return
          stage.accepted = true
          stage.acceptedNote = argument || null
          return
        }
        case 'redo': {
          const stage = ensureActive(state)
          stage.accepted = false
          stage.acceptedNote = null
          stage.attempts.push({ feedback: argument })
          for (const item of stage.checks) item.done = false
          return
        }
        case 'pin': {
          const stage = ensureActive(state)
          const value = argument.toLowerCase()
          if (!value || value === 'toggle') stage.pinned = !stage.pinned
          else if (['on', 'true', '1', 'yes'].includes(value)) stage.pinned = true
          else if (['off', 'false', '0', 'no'].includes(value)) stage.pinned = false
          return
        }
        case 'importance': {
          const stage = ensureActive(state)
          if (['low', 'normal', 'high'].includes(argument.toLowerCase())) stage.importance = argument.toLowerCase()
          return
        }
        case 'invariant': {
          state.invariants ??= []
          if (argument && argument.toLowerCase() !== 'list' && !state.invariants.some((item) => item.text === argument)) {
            state.invariants.push({ text: argument })
          }
        }
      }
    }

    function foldLedger(events) {
      const state = newLedger()
      for (const event of events) {
        if (event.type === 'command/run' && event.data?.name === 'redo-ledger') {
          applyLedgerInput(state, event.data.args ?? '')
        }
      }
      return state
    }

    function replaySurface(events) {
      const surface = []
      for (const event of events) {
        const op = event.surfaceOp
        if (op === 'append') surface.push(event.seq)
        else if (op && op.op === 'replace') {
          const start = surface.indexOf(op.startSeq)
          const end = surface.indexOf(op.endSeq)
          if (start >= 0 && end >= start) surface.splice(start, end - start + 1, event.seq)
        }
      }
      return surface
    }

    function checkpointTextFor(stage, checkpoints) {
      // Multiple checkpoints can belong to the same stage after restore/redo;
      // the last surface checkpoint is the current one.
      for (let i = checkpoints.length - 1; i >= 0; i -= 1) {
        const text = messageText(checkpoints[i])
        if (text.includes(`#${stage.id}「${stage.name}」`)) return text
      }
      return null
    }

    function badge(label, title) {
      return h('span', { style: subtle, title }, label)
    }

    function stageCard(stage, selected, onSelect, checkpoint) {
      const done = stage.checks.filter((item) => item.done).length
      const labels = [
        stage.id === stage._activeId ? '当前' : null,
        stage.accepted ? '已验收' : '未验收',
        stage.pinned ? '★重点' : null,
        `废案 ${stage.attempts.length}`,
        `${done}/${stage.checks.length} 项`,
      ].filter(Boolean)
      return h('div', { key: stage.id, style: { marginTop: '6px' } },
        h('button', {
          type: 'button',
          style: selected ? selectedStageButton : stageButton,
          onClick: () => onSelect(stage.id),
          'aria-pressed': selected,
        },
          h('div', { style: line },
            h('strong', null, `#${stage.id} ${stage.name}`),
            h('span', { style: muted }, labels.join(' · '))),
          h('div', { style: { ...muted, fontSize: '11px', marginTop: '2px' } },
            `重要度 ${stage.importance ?? 'high'}`)),
        // The detail contains <details>/<summary>, so it must be a sibling of
        // the select button rather than nested inside interactive content.
        selected ? stageDetail(stage, checkpoint) : null)
    }

    function stageDetail(stage, checkpoint) {
      const checks = stage.checks.length === 0
        ? h('div', { style: muted }, '暂无验收项')
        : h('ul', { style: { margin: '3px 0', paddingLeft: '18px' } },
          stage.checks.map((item, index) => h('li', {
            key: index,
            style: { textDecoration: item.done ? undefined : 'none', opacity: item.done ? 0.86 : 1 },
          }, `${item.done ? '☑' : '☐'} ${item.text}`)))
      const attempts = stage.attempts.length === 0
        ? h('div', { style: muted }, '暂无被否尝试')
        : h('ol', { style: { margin: '3px 0', paddingLeft: '18px' } },
          stage.attempts.map((attempt, index) => h('li', { key: index },
            attempt.feedback || '（未填写反馈）')))
      const checkpointBox = checkpoint === null
        ? h('div', { style: { ...muted, marginTop: '4px' } }, '本阶段原文仍在上下文中（未归档）。')
        : h('details', { style: { marginTop: '4px' }, open: false },
          h('summary', { style: { cursor: 'pointer' } }, '对齐归档 checkpoint（点击展开范围）'),
          h('pre', { style: pre }, checkpoint))
      return h('div', { style: { ...box, marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '4px' } },
        stage.acceptedNote ? h('div', null, h('strong', null, '验收备注：'), stage.acceptedNote) : null,
        h('div', null, h('strong', null, '验收清单')),
        checks,
        h('div', null, h('strong', null, '被否尝试（用户反馈）')),
        attempts,
        checkpointBox)
    }

    function apply(ctx) {
      const sessions = ctx.sessions ?? ctx.get?.('sessions') ?? null
      function RedoLedgerPanel(props) {
        const sessionId = props.sessionId ?? props.session?.id
        const [selectedId, setSelectedId] = React.useState(null)
        const subscribe = React.useCallback((listener) => {
          const binding = sessions?.binding?.(sessionId)
          if (!binding?.eventSource?.subscribe) return () => {}
          return binding.eventSource.subscribe(listener)
        }, [sessionId])
        const eventWindow = React.useSyncExternalStore(
          subscribe,
          () => sessions?.binding?.(sessionId)?.eventSource?.getSnapshot?.() ?? EMPTY_WINDOW,
          () => EMPTY_WINDOW,
        )
        const events = React.useMemo(() => (eventWindow?.entries ?? [])
          .filter((entry) => entry?.type === 'event' && entry.event)
          .map((entry) => entry.event)
          .sort((a, b) => a.seq - b.seq), [eventWindow])
        const ledger = React.useMemo(() => foldLedger(events), [events])
        const surface = React.useMemo(() => replaySurface(events), [events])
        const surfaceSet = React.useMemo(() => new Set(surface), [surface])
        const checkpoints = React.useMemo(() => events.filter((event) => event.type === 'user/message'
          && event.data?.source?.kind === 'compact-checkpoint' && surfaceSet.has(event.seq)), [events, surfaceSet])
        const byId = React.useMemo(() => new Map(ledger.stages.map((stage) => [stage.id, stage])), [ledger.stages])
        const activeStage = byId.get(ledger.activeId) ?? ledger.stages[ledger.stages.length - 1] ?? null
        const selected = byId.get(selectedId) ?? activeStage

        if (!sessions) {
          return h('div', { style: muted }, '重做台账：当前客户端没有会话服务，无法读取事件。')
        }
        const header = h('div', { style: { ...line, justifyContent: 'space-between' } },
          h('strong', null, '对齐上下文'),
          h('span', { style: muted }, `${surface.length} 个 surface 节点 · ${checkpoints.length} 个归档`))
        if (ledger.stages.length === 0) {
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', lineHeight: 1.55 } },
            header,
            h('div', { style: muted }, '还没有阶段。用 /redo-ledger stage <名称> 开始。'))
        }
        const invariants = ledger.invariants ?? []
        const timeline = ledger.stages.map((stage) => {
          const withActive = { ...stage, _activeId: ledger.activeId }
          const checkpoint = checkpointTextFor(stage, checkpoints)
          return stageCard(withActive, selected?.id === stage.id, setSelectedId, checkpoint)
        })
        const errorFrame = h('div', { style: { ...box, marginTop: '8px' } },
          h('strong', null, '错误框架'),
          h('div', { style: { ...muted, fontSize: '11px' } }, '原文证据优先：只把用户写下的反馈标为废案；没有写出的原因标「未判定」，不要补造。'),
          h('div', { style: { ...muted, fontSize: '11px' } }, '对齐归档是归纳，不是原文；需要精确字句时用 redo_ledger_recall 回查并对照 seq。'))
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', lineHeight: 1.55 } },
          header,
          eventWindow?.hasMore ? h('div', { style: muted }, '事件窗口提示 hasMore；更早的阶段需要重新加载会话或使用 recall。') : null,
          timeline,
          invariants.length > 0 ? h('details', { style: { marginTop: '4px' } },
            h('summary', null, `永久硬约束（${invariants.length}）`),
            h('ul', { style: { margin: '3px 0', paddingLeft: '18px' } },
              invariants.map((item, index) => h('li', { key: index }, item.text)))) : null,
          errorFrame)
      }

      ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
        name: 'conversation.session.panel.section',
        id: 'redo-ledger-context',
        order: 60,
        label: '重做台账 · 对齐上下文',
      }, RedoLedgerPanel))
    }

    return { inject: ['slots', 'sessions'], apply }
  },
})
