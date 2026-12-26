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
    const ReactDOM = require('react-dom')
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

    function applyLedgerInput(state, raw, seq) {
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
          if (active !== null && !active.accepted) {
            if (active.autoStarted && active.attempts.length === 0 && active.checks.length === 0) {
              active.name = argument
              active.autoStarted = false
            }
            return
          }
          const stage = startStage(state, argument)
          if (Number.isFinite(seq)) stage.startSeq = seq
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
          if (Number.isFinite(seq)) stage.acceptedSeq = seq
          return
        }
        case 'redo': {
          const stage = ensureActive(state)
          stage.accepted = false
          stage.acceptedNote = null
          stage.attempts.push({ feedback: argument, ...(Number.isFinite(seq) ? { startSeq: seq } : {}) })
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
      const firstUser = events.find((event) =>
        event?.type === 'user/message'
        && Number.isFinite(event.seq)
        && event.data?.source?.kind === 'user')
      const firstCommand = events.find((event) =>
        event?.type === 'command/run' && event.data?.name === 'redo-ledger')
      if (firstUser && (!firstCommand || !(firstCommand.seq < firstUser.seq))) {
        const stage = startStage(state, '当前阶段')
        stage.startSeq = firstUser.seq
        stage.autoStarted = true
      }
      for (const event of events) {
        if (event.type === 'command/run' && event.data?.name === 'redo-ledger') {
          applyLedgerInput(state, event.data.args ?? '', event.seq)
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

    function plainOutcome(text) {
      return String(text ?? '')
        .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, ''))
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/^\s*[-*]\s+/gm, '')
        .replace(/^\s*\d+[.)、]\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    function clipOutcome(text, max) {
      const limit = Math.max(16, max)
      return text.length <= limit ? text : `${text.slice(0, limit).replace(/\s+\S*$/, '')}…`
    }

    // The card is for "what did this stage actually deliver?", not for the
    // checklist or the rejected-attempt ledger. Use the last assistant
    // delivery before the stage boundary and keep only its leading summary.
    function describeStageOutcome(stage, events, stages) {
      if (!Number.isFinite(stage.startSeq)) return ''
      const next = stages.find((item) => item.id !== stage.id
        && Number.isFinite(item.startSeq) && item.startSeq > stage.startSeq)
      const end = Number.isFinite(stage.acceptedSeq)
        ? stage.acceptedSeq
        : next ? next.startSeq - 1 : Number.POSITIVE_INFINITY
      const answers = events
        .filter((event) => event.type === 'assistant/message'
          && event.seq >= stage.startSeq && event.seq <= end)
        .map((event) => messageText(event))
        .filter((text) => text.trim().length > 0)
      if (answers.length === 0) return ''
      const paragraphs = answers[answers.length - 1]
        .split(/\n\s*\n/)
        .map(plainOutcome)
        .filter(Boolean)
      if (paragraphs.length === 0) return ''
      return clipOutcome(paragraphs.find((paragraph) => paragraph.length >= 20) ?? paragraphs[0], 420)
    }

    // Cards follow the same two-segment shape and --dsw-* skin tokens as
    // dsh-better-sidebar's task/subagent cards: identity block on top, a 22px
    // state bar at the bottom. The stylesheet is tiny and injected once.
    const CARD_CSS = `
.rdl-root { display:flex; flex-direction:column; gap:8px; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-primary); padding-bottom:8px; }
.rdl-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 2px; }
.rdl-titleWrap { display:flex; align-items:center; gap:5px; min-width:0; }
.rdl-glyph { color:var(--dsw-alias-state-business-primary); font-size:11px; line-height:1; }
.rdl-title { font-size:12px; font-weight:600; }
.rdl-counts { font-family:var(--ds-font-family-code,monospace); font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.rdl-card { display:block; width:100%; padding:0; overflow:hidden; text-align:left; color:inherit; font:inherit; cursor:pointer; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.rdl-overview { cursor:default; }
.rdl-card:hover { border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2)); }
.rdl-card.is-selected { border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,var(--dsw-alias-border-l2)); }
.rdl-card:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }
.rdl-cardTop { display:flex; flex-direction:column; gap:2px; min-width:0; padding:7px 9px 6px; background:var(--dsw-alias-bg-layer-1); background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1)); }
.rdl-overview .rdl-cardTop { background:var(--dsw-alias-bg-layer-1); background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-layer-1)); }
.rdl-card.is-selected .rdl-cardTop { background:var(--dsw-alias-bg-layer-1); background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,var(--dsw-alias-bg-layer-1)); }
.rdl-cardBadges { display:flex; flex-wrap:wrap; align-items:center; gap:4px; min-width:0; }
.rdl-badge { flex:none; display:inline-flex; align-items:center; padding:0 4px; border:1px solid var(--dsw-alias-border-l2); border-radius:2px; font-size:11px; line-height:16px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.rdl-badge.rdl-ok { color:var(--dsw-alias-state-business-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-border-l2)); }
.rdl-badge.rdl-live { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 40%,transparent); }
.rdl-badge.rdl-pin { color:var(--dsw-alias-state-business-primary); }
.rdl-badge.rdl-chip { border-color:transparent; padding-left:0; color:var(--dsw-alias-label-secondary); }
.rdl-badge.rdl-bad { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l2)); }
.rdl-cardName { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; margin-top:1px; font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.rdl-cardText { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; margin-top:1px; font-size:10px; line-height:1.35; color:var(--dsw-alias-label-secondary); }
.rdl-cardMeta { font-family:var(--ds-font-family-code,monospace); font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.rdl-cardBar { display:flex; align-items:center; gap:5px; height:22px; padding:0 6px 0 8px; overflow:hidden; border-top:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); font-size:11px; color:var(--dsw-alias-label-secondary); }
.rdl-dot { flex:none; width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-border-l2); }
.rdl-dot.is-live { background:var(--dsw-alias-state-business-primary); }
.rdl-dot.is-ok { background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 58%,var(--dsw-alias-border-l2)); }
.rdl-dot.is-error { background:var(--dsw-alias-state-error-primary); }
.rdl-barState { flex:none; }
.rdl-barActivity { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-state-business-primary); }
.rdl-stage { display:flex; flex-direction:column; }
.rdl-detail { display:flex; flex-direction:column; gap:4px; margin:6px 0 0 12px; padding:8px 9px 9px; border-left:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2)); border-radius:0 8px 8px 0; background:var(--dsw-alias-bg-layer-1); background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 4%,var(--dsw-alias-bg-layer-1)); }
.rdl-outcomeLabel { font-size:10px; font-weight:600; letter-spacing:.02em; color:var(--dsw-alias-state-business-primary); }
.rdl-outcomeText { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; line-height:1.65; color:var(--dsw-alias-label-primary); }
.rdl-outcomeHint { font-size:10px; line-height:1.45; color:var(--dsw-alias-label-secondary); }
.rdl-process { margin-top:4px; }
.rdl-process > summary { display:inline-block; margin-top:2px; padding:2px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:5px; cursor:pointer; list-style:none; font-size:11px; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-1); }
.rdl-process > summary::-webkit-details-marker { display:none; }
.rdl-process > summary:hover { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-state-business-primary); }
.rdl-process > summary:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-2px; }
.rdl-processBody { display:flex; flex-direction:column; gap:4px; margin-top:6px; }
.rdl-note { display:flex; gap:6px; font-size:11px; }
.rdl-noteLabel { flex:none; color:var(--dsw-alias-label-secondary); }
.rdl-subhead { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:4px; font-size:11px; font-weight:600; }
.rdl-count { font-family:var(--ds-font-family-code,monospace); font-size:10px; font-weight:400; color:var(--dsw-alias-label-secondary); }
.rdl-list { display:flex; flex-direction:column; gap:2px; margin:0; padding:0; list-style:none; }
.rdl-checkList li { display:flex; gap:5px; overflow-wrap:anywhere; font-size:11px; line-height:1.45; }
.rdl-checkList li.is-done { color:var(--dsw-alias-label-secondary); }
.rdl-checkMark { flex:none; width:13px; font-family:var(--ds-font-family-code,monospace); color:var(--dsw-alias-label-secondary); }
.rdl-checkList li.is-done .rdl-checkMark { color:var(--dsw-alias-state-business-primary); }
.rdl-attempt { display:flex; gap:5px; overflow-wrap:anywhere; font-size:11px; line-height:1.45; }
.rdl-attemptNo { flex:none; padding-top:1px; font-family:var(--ds-font-family-code,monospace); font-size:10px; color:var(--dsw-alias-label-secondary); }
.rdl-empty { font-size:11px; color:var(--dsw-alias-label-secondary); }
.rdl-keep { margin-top:4px; }
.rdl-archive { margin-top:4px; overflow:hidden; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background:var(--dsw-alias-bg-base); }
.rdl-archive > summary { cursor:pointer; padding:4px 6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.rdl-archive > summary:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-2px; }
.rdl-pre { margin:0; padding:6px; max-height:260px; overflow:auto; border-top:1px solid var(--dsw-alias-border-l2); border-radius:0; background:var(--dsw-alias-bg-layer-1); white-space:pre-wrap; overflow-wrap:anywhere; font-size:11px; line-height:1.5; }
.rdl-invariants { border:1px solid var(--dsw-alias-border-l2); border-radius:6px; padding:3px 6px; font-size:11px; }
.rdl-invariants > summary { cursor:pointer; color:var(--dsw-alias-label-secondary); }
.rdl-invariants ul { margin:3px 0; padding-left:18px; }
.rdl-callout { padding:6px 8px; border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l2)); border-left:3px solid var(--dsw-alias-state-error-primary); border-radius:6px; background:var(--dsw-alias-bg-layer-1); font-size:11px; }
.rdl-calloutTitle { font-weight:600; }
.rdl-calloutLine { color:var(--dsw-alias-label-secondary); }
.rdl-headRight { display:flex; align-items:center; justify-content:flex-end; flex-wrap:wrap; gap:5px; }
.rdl-mapBtn { flex:none; padding:2px 7px; border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2)); border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-state-business-primary); font:inherit; font-size:11px; font-weight:600; cursor:pointer; }
.rdl-mapBtn:hover { border-color:var(--dsw-alias-state-business-primary); }
.rdl-mapBtn:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.rdl-mapBtn:disabled { opacity:.42; cursor:default; }
.rdl-cardWrap { position:relative; }
.rdl-stage .rdl-cardBadges { padding-right:37px; }
.rdl-openMapBtn { position:absolute; top:5px; right:6px; z-index:2; padding:1px 6px; border:1px solid var(--dsw-alias-border-l2); border-radius:5px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; line-height:16px; cursor:pointer; }
.rdl-openMapBtn:hover { color:var(--dsw-alias-state-business-primary); border-color:var(--dsw-alias-state-business-primary); }
.rdl-openMapBtn:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.rdl-mapOverlay { position:fixed; inset:0; z-index:2147483000; display:flex; flex-direction:column; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); -webkit-backdrop-filter:blur(26px) saturate(1.1); backdrop-filter:blur(26px) saturate(1.1); font-size:13px; line-height:1.5; -webkit-app-region:no-drag; }
.rdl-mapHeader { flex:none; display:flex; align-items:center; gap:12px; padding:14px 20px; border-bottom:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); }
.rdl-mapHeaderMark { flex:none; color:var(--dsw-alias-state-business-primary); font-size:20px; line-height:1; }
.rdl-mapHeading { min-width:0; display:flex; flex-direction:column; gap:1px; }
.rdl-mapTitle { margin:0; font-size:15px; font-weight:700; color:var(--dsw-alias-label-primary); }
.rdl-mapSub { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; color:var(--dsw-alias-label-secondary); }
.rdl-mapHeaderRight { margin-left:auto; flex:none; display:flex; align-items:center; gap:8px; }
.rdl-mapStat { padding:1px 7px; border:1px solid var(--dsw-alias-border-l2); border-radius:999px; font-family:var(--ds-font-family-code,monospace); font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.rdl-mapClose { padding:4px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; cursor:pointer; }
.rdl-mapClose:hover { border-color:var(--dsw-alias-state-business-primary); color:var(--dsw-alias-state-business-primary); }
.rdl-mapClose:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.rdl-mapBody { position:relative; flex:1; min-height:0; }
.rdl-mapScroll { position:absolute; inset:0; overflow:auto; cursor:grab; background-color:var(--dsw-alias-bg-base); background-image:radial-gradient(circle,var(--dsw-alias-border-l1) 0.6px,transparent 0.6px); background-size:16px 16px; }
.rdl-mapScroll.is-dragging { cursor:grabbing; user-select:none; }
.rdl-mapContent { position:relative; }
.rdl-mapCanvas { position:absolute; }
.rdl-mapSvg { position:absolute; top:0; left:0; overflow:visible; pointer-events:none; }
.rdl-mapEdge { fill:none; stroke:var(--dsw-alias-label-tertiary); stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round; }
.rdl-mapEdge.is-wrong { stroke:color-mix(in srgb,var(--dsw-alias-state-error-primary) 67%,var(--dsw-alias-label-tertiary)); stroke-width:1.25; stroke-dasharray:3 3; opacity:.76; }
.rdl-mapEdge.is-trail { stroke:color-mix(in srgb,var(--dsw-alias-state-business-primary) 58%,var(--dsw-alias-label-tertiary)); stroke-width:1.5; opacity:.9; }
.rdl-mapNode { position:absolute; box-sizing:border-box; display:flex; flex-direction:column; padding:0; overflow:hidden; text-align:left; color:var(--dsw-alias-label-primary); font:inherit; cursor:pointer; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.rdl-mapNode:hover { border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2)); }
.rdl-mapNode.is-correct { border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 56%,var(--dsw-alias-border-l2)); }
.rdl-mapNode.is-wrong { border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 36%,var(--dsw-alias-border-l2)); }
.rdl-mapNode.is-current { border-color:var(--dsw-alias-state-business-primary); border-width:2px; }
.rdl-mapNode.is-open { outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent); outline-offset:2px; }
.rdl-mapNode.is-wrong.is-open { outline-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 64%,transparent); }
.rdl-mapNode:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }
.rdl-mapNodeTop { flex:1; min-height:0; display:flex; flex-direction:column; gap:2px; padding:7px 9px 5px; background:var(--dsw-alias-bg-layer-1); background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1)); }
.rdl-mapNode.is-wrong .rdl-mapNodeTop { background-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 4.5%,var(--dsw-alias-bg-layer-1)); }
.rdl-mapBadges { display:flex; flex-wrap:wrap; align-items:center; gap:4px; min-width:0; }
.rdl-mapName { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; font-size:12px; font-weight:600; line-height:1.35; color:var(--dsw-alias-label-primary); }
.rdl-mapReasonLabel { margin-top:1px; font-size:10px; font-weight:600; letter-spacing:.01em; color:var(--dsw-alias-state-business-primary); }
.rdl-mapNode.is-wrong .rdl-mapReasonLabel { color:var(--dsw-alias-state-error-primary); }
.rdl-mapText { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:4; overflow:hidden; overflow-wrap:anywhere; font-size:10.5px; line-height:1.4; color:var(--dsw-alias-label-secondary); }
.rdl-mapNode.is-correct .rdl-mapText { -webkit-line-clamp:3; }
.rdl-mapNodeBar { flex:none; display:flex; align-items:center; gap:5px; height:23px; padding:0 5px 0 8px; overflow:hidden; border-top:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); font-size:10px; color:var(--dsw-alias-label-secondary); }
.rdl-mapBarText { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.rdl-mapExpand { flex:none; display:flex; align-items:center; justify-content:center; width:17px; height:17px; border:1px solid var(--dsw-alias-border-l2); border-radius:4px; background:var(--dsw-alias-bg-layer-1); font-family:var(--ds-font-family-code,monospace); font-size:12px; line-height:1; color:var(--dsw-alias-label-secondary); }
.rdl-mapNode.is-open .rdl-mapExpand { color:var(--dsw-alias-state-business-primary); border-color:var(--dsw-alias-state-business-primary); }
.rdl-mapHint { position:absolute; left:20px; bottom:12px; z-index:4; pointer-events:none; padding:3px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background:var(--dsw-alias-bg-layer-1); font-size:10px; color:var(--dsw-alias-label-secondary); }
.rdl-drawer { position:absolute; top:12px; right:12px; bottom:12px; z-index:5; display:flex; flex-direction:column; width:min(430px,60vw); overflow:hidden; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-1); }
.rdl-drawerHead { flex:none; display:flex; align-items:flex-start; gap:8px; padding:10px 12px; border-bottom:1px solid var(--dsw-alias-border-l2); }
.rdl-drawerTitles { min-width:0; flex:1; display:flex; flex-direction:column; gap:2px; }
.rdl-drawerTitle { font-size:13px; font-weight:700; }
.rdl-drawerMeta { font-size:10px; color:var(--dsw-alias-label-secondary); }
.rdl-drawerClose { flex:none; padding:2px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:5px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; cursor:pointer; }
.rdl-drawerClose:hover { border-color:var(--dsw-alias-state-business-primary); color:var(--dsw-alias-state-business-primary); }
.rdl-drawerHint { flex:none; padding:6px 12px; border-bottom:1px solid var(--dsw-alias-border-l2); font-size:10px; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-base); }
.rdl-drawerBody { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; gap:8px; padding:10px 12px 16px; }
.rdl-drawerEmpty { padding:8px; border:1px dashed var(--dsw-alias-border-l2); border-radius:6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.rdl-msg { padding:7px 9px; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background:var(--dsw-alias-bg-base); }
.rdl-msg.is-user { background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,var(--dsw-alias-bg-layer-1)); }
.rdl-msgRole { margin-bottom:3px; font-family:var(--ds-font-family-code,monospace); font-size:10px; color:var(--dsw-alias-label-secondary); }
.rdl-msgText { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; font-size:11px; line-height:1.55; color:var(--dsw-alias-label-primary); }
`

    function installCardsStyle() {
      if (typeof document === 'undefined' || !document.head) return
      let style = document.getElementById('dsh-redo-ledger-card-styles')
      if (!style) {
        style = document.createElement('style')
        style.id = 'dsh-redo-ledger-card-styles'
        document.head.appendChild(style)
      }
      style.textContent = CARD_CSS
    }

    function badge(label, variant) {
      return h('span', { className: `rdl-badge${variant ? ` ${variant}` : ''}` }, label)
    }

    function stageCard(stage, selected, onSelect, checkpoint, outcome, onOpenMap) {
      const total = stage.checks.length
      const done = stage.checks.filter((item) => item.done).length
      const isActive = stage.id === stage._activeId
      const status = isActive ? '当前阶段' : stage.accepted ? '已验收' : '未验收'
      const dotClass = isActive ? 'is-live' : stage.accepted ? 'is-ok' : ''
      const note = outcome || (stage.accepted
        ? '这个阶段已验收，暂无可提取的最终回答概括。'
        : '阶段还在进行中，收口后会显示最终交付的概括。')
      return h('div', { key: stage.id, className: 'rdl-stage' },
        h('div', { className: 'rdl-cardWrap' },
          h('button', {
            type: 'button',
            className: `rdl-card${selected ? ' is-selected' : ''}`,
            onClick: () => onSelect(stage.id),
            'aria-pressed': selected,
          },
            h('div', { className: 'rdl-cardTop' },
              h('div', { className: 'rdl-cardBadges' },
                badge(`阶段 #${stage.id}`, 'rdl-kindBadge'),
                badge(stage.accepted ? '已验收' : (isActive ? '进行中' : '未验收'), stage.accepted ? 'rdl-ok' : 'rdl-live'),
                stage.pinned ? badge('★ 重点', 'rdl-pin') : null,
                badge(`重要度 ${stage.importance ?? 'high'}`, 'rdl-chip'),
              ),
              h('div', { className: 'rdl-cardName' }, stage.name),
              h('div', { className: 'rdl-cardText' }, note),
              h('div', { className: 'rdl-cardMeta' }, `废案 ${stage.attempts.length} · 验收项 ${done}/${total}`),
            ),
            h('div', { className: 'rdl-cardBar' },
              h('span', { className: `rdl-dot ${dotClass}`.trim(), 'aria-hidden': true }),
              h('span', { className: 'rdl-barState' }, status),
              h('span', { className: 'rdl-barActivity' }, selected ? '已展开阶段概括' : '点击查看这个阶段做了什么'),
            ),
          ),
          h('button', {
            type: 'button',
            className: 'rdl-openMapBtn',
            title: '在方案地图中查看这个阶段',
            'aria-label': `在方案地图中查看阶段 #${stage.id}「${stage.name}」`,
            onClick: (event) => {
              event.stopPropagation()
              onOpenMap(stage.id)
            },
          }, '详情'),
        ),
        // Keep details outside the button: details/summary must not be
        // interactive descendants of another button.
        selected ? stageSummary(stage, checkpoint, outcome) : null)
    }

    function stageSummary(stage, checkpoint, outcome) {
      const text = outcome || (stage.accepted
        ? stage.acceptedNote || '这个阶段已验收，但当前事件窗口内没有可提取的最终回答。'
        : '阶段进行中，尚无最终产出概括。')
      return h('div', { className: 'rdl-detail rdl-outcome' },
        h('div', { className: 'rdl-outcomeLabel' }, stage.accepted ? '这个阶段做了什么' : '当前阶段进展'),
        h('p', { className: 'rdl-outcomeText' }, text),
        h('div', { className: 'rdl-outcomeHint' },
          stage.accepted ? '已验收的最终交付概括。' : '收口后这里会显示最终交付概括。'),
        h('details', { className: 'rdl-process' },
          h('summary', { className: 'rdl-more' }, '查看详细过程（验收清单、被否尝试、归档）'),
          stageDetail(stage, checkpoint)))
    }

    function stageDetail(stage, checkpoint) {
      const total = stage.checks.length
      const done = stage.checks.filter((item) => item.done).length
      const checks = stage.checks.length === 0
        ? h('div', { className: 'rdl-empty' }, '暂无验收项')
        : h('ul', { className: 'rdl-list rdl-checkList' },
          stage.checks.map((item, index) => h('li', {
            key: index,
            className: item.done ? 'is-done' : undefined,
          },
            h('span', { className: 'rdl-checkMark', 'aria-hidden': true }, item.done ? '✓' : '□'),
            h('span', null, item.text))))
      const attempts = stage.attempts.length === 0
        ? h('div', { className: 'rdl-empty' }, '暂无被否尝试')
        : h('ol', { className: 'rdl-list' },
          stage.attempts.map((attempt, index) => h('li', { key: index, className: 'rdl-attempt' },
            h('span', { className: 'rdl-attemptNo' }, `#${index + 1}`),
            h('span', null, attempt.feedback || '（未填写反馈）'))))
      const checkpointBox = checkpoint === null
        ? h('div', { className: 'rdl-empty rdl-keep' }, '本阶段原文仍在上下文中（未归档）。')
        : h('details', { className: 'rdl-archive' },
          h('summary', null, '对齐归档 checkpoint（点击展开范围）'),
          h('pre', { className: 'rdl-pre' }, checkpoint))
      return h('div', { className: 'rdl-processBody' },
        stage.acceptedNote ? h('div', { className: 'rdl-note' },
          h('span', { className: 'rdl-noteLabel' }, '验收备注'),
          h('span', null, stage.acceptedNote)) : null,
        h('div', { className: 'rdl-subhead' }, h('span', null, '验收清单'), h('span', { className: 'rdl-count' }, `${done}/${total}`)),
        checks,
        h('div', { className: 'rdl-subhead' }, h('span', null, '被否尝试（用户反馈）'), h('span', { className: 'rdl-count' }, `${stage.attempts.length} 次`)),
        attempts,
        checkpointBox)
    }

    const MAP_LAYOUT = Object.freeze({
      correctW: 250, correctH: 158, wrongW: 196, wrongH: 112,
      nodeGap: 16, stageGap: 86, rowGap: 54, top: 24,
    })

    function isAlignedUserMessage(event) {
      if (event?.type !== 'user/message') return false
      const kind = event.data?.source?.kind
      return !kind || kind === 'user'
    }

    function mapSpeaker(event) {
      if (event.type === 'assistant/message') return 'ASSISTANT'
      if (event.type === 'system/message') return 'SYSTEM'
      const kind = event.data?.source?.kind
      return kind && kind !== 'user' ? `USER · ${kind}` : 'USER'
    }

    function mapPath(from, to) {
      const fromX = from.x + from.w / 2
      const toX = to.x + to.w / 2
      if (from.kind === 'wrong' && to.kind === 'wrong' && from.stageId === to.stageId) {
        // 同阶段相邻两次被否方案：从右缘到下一张左缘，水平向右。
        const y = from.y + from.h / 2
        return `M ${from.x + from.w} ${y} H ${to.x}`
      }
      if (from.kind === 'wrong' && to.kind === 'correct') {
        // 最后一次被否方案回到本阶段最终方案：走水平总线再竖直进入底部。
        const busY = Math.round((from.y + to.y + to.h) / 2)
        return `M ${fromX} ${from.y} V ${busY} H ${toX} V ${to.y + to.h}`
      }
      if (from.kind === 'correct' && to.kind === 'wrong') {
        // 本阶段最终方案走到下一阶段的第一次尝试：在阶段间隔中横移，再竖直下行。
        const busY = Math.round((from.y + from.h + to.y) / 2)
        return `M ${fromX} ${from.y + from.h} V ${busY} H ${toX} V ${to.y}`
      }
      // 没有废案的相邻阶段：两个正确方案仍用同一条竖直中线相连。
      return `M ${fromX} ${from.y + from.h} L ${fromX} ${to.y}`
    }

    function buildMapModel(ledger, events) {
      const stages = ledger.stages ?? []
      const lastSeq = events.reduce((max, event) => Number.isFinite(event.seq) ? Math.max(max, event.seq) : max, 0)
      const nodes = []
      const edges = []
      const trailNodes = []
      const stageBoxes = {}
      const columnWidths = stages.map((stage) => {
        const count = stage.attempts?.length ?? 0
        const wrongRowWidth = count === 0 ? 0 : count * MAP_LAYOUT.wrongW + (count - 1) * MAP_LAYOUT.nodeGap
        return Math.max(MAP_LAYOUT.correctW, wrongRowWidth)
      })
      const width = Math.max(640, Math.max(0, ...columnWidths) + 128)
      const centerX = width / 2
      let y = MAP_LAYOUT.top
      for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
        const stage = stages[stageIndex]
        const next = stages[stageIndex + 1]
        const attempts = stage.attempts ?? []
        const count = attempts.length
        const wrongRowWidth = count === 0 ? 0 : count * MAP_LAYOUT.wrongW + (count - 1) * MAP_LAYOUT.nodeGap
        const columnWidth = columnWidths[stageIndex]
        const correctY = y
        const wrongY = correctY + MAP_LAYOUT.correctH + MAP_LAYOUT.rowGap
        const correctX = centerX - MAP_LAYOUT.correctW / 2
        const stageEnd = next && Number.isFinite(next.startSeq)
          ? next.startSeq - 1
          : (Number.isFinite(stage.acceptedSeq) ? stage.acceptedSeq : lastSeq)
        const correctStart = count > 0 && Number.isFinite(attempts[count - 1].startSeq)
          ? attempts[count - 1].startSeq
          : stage.startSeq
        const correct = {
          key: `correct:${stage.id}`, kind: 'correct', stageId: stage.id, stage, index: -1,
          x: correctX, y: correctY, w: MAP_LAYOUT.correctW, h: MAP_LAYOUT.correctH,
          startSeq: correctStart, endSeq: Number.isFinite(stage.acceptedSeq) ? stage.acceptedSeq : stageEnd,
          title: stage.name,
          reason: describeStageOutcome(stage, events, stages),
        }
        nodes.push(correct)
        for (let attemptIndex = 0; attemptIndex < count; attemptIndex += 1) {
          const startSeq = attemptIndex === 0 ? stage.startSeq : attempts[attemptIndex - 1].startSeq
          const endSeq = Number.isFinite(attempts[attemptIndex].startSeq) ? attempts[attemptIndex].startSeq - 1 : undefined
          const wrong = {
            key: `wrong:${stage.id}:${attemptIndex}`, kind: 'wrong', stageId: stage.id, stage, index: attemptIndex,
            x: centerX - wrongRowWidth / 2 + attemptIndex * (MAP_LAYOUT.wrongW + MAP_LAYOUT.nodeGap),
            y: wrongY, w: MAP_LAYOUT.wrongW, h: MAP_LAYOUT.wrongH,
            startSeq, endSeq,
            title: `错误方案 #${attemptIndex + 1}`,
            reason: attempts[attemptIndex].feedback || '（未填写反馈）',
          }
          nodes.push(wrong)
          trailNodes.push(wrong)
        }
        // 轨迹顺序 = 该阶段每一次被用户否决的尝试（按 #1、#2、...），
        // 再走到该阶段验收/当前方案；随后才是下一阶段的第一次尝试。
        trailNodes.push(correct)
        const boxBottom = count > 0 ? wrongY + MAP_LAYOUT.wrongH : correctY + MAP_LAYOUT.correctH
        stageBoxes[stage.id] = { x: centerX - columnWidth / 2, y: correctY, w: columnWidth, h: boxBottom - correctY }
        y = boxBottom + MAP_LAYOUT.stageGap
      }
      for (let index = 0; index < trailNodes.length; index += 1) {
        trailNodes[index].trailIndex = index
        trailNodes[index].trailNo = index + 1
      }
      for (let index = 1; index < trailNodes.length; index += 1) {
        const from = trailNodes[index - 1]
        const to = trailNodes[index]
        edges.push({ kind: 'trail', from, to, d: mapPath(from, to) })
      }
      return {
        nodes, edges, stageBoxes, trailLength: trailNodes.length,
        width,
        height: Math.max(360, y - MAP_LAYOUT.stageGap + 88),
      }
    }

    function MapDialog(props) {
      const { ledger, events, focusStageId, focusNonce, onClose } = props
      const model = React.useMemo(() => buildMapModel(ledger, events), [ledger, events])
      const [detail, setDetail] = React.useState(null)
      const [dragging, setDragging] = React.useState(false)
      const viewportSize = () => ({
        w: typeof window === 'undefined' ? 1200 : window.innerWidth,
        h: typeof window === 'undefined' ? 800 : window.innerHeight,
      })
      const [viewport, setViewport] = React.useState(viewportSize)
      const scrollRef = React.useRef(null)
      const overlayRef = React.useRef(null)
      const panRef = React.useRef(null)
      const offsetX = Math.floor(viewport.w / 2)
      const offsetY = Math.floor(viewport.h / 2)
      const totalAttempts = ledger.stages.reduce((sum, stage) => sum + (stage.attempts?.length ?? 0), 0)

      // DSH 的会话面板在 document 的 pointerdown 气泡阶段监听“点击外部”并
      // 关闭整个面板。地图通过 portal 挂在 body 上，所以必须在捕获阶段截住
      // 这个事件；否则点地图空白会让面板卸载，连 mapFocus 状态一起消失。
      React.useEffect(() => {
        const overlay = overlayRef.current
        if (!overlay) return undefined
        const isolatePointerDown = (event) => {
          event.stopPropagation()
          const scroller = scrollRef.current
          const target = event.target
          if (event.button !== 0 || !scroller || !target || typeof target.closest !== 'function') return
          if (!scroller.contains(target) || target.closest('button, a, summary, input, select, textarea')) return
          panRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX, startY: event.clientY,
            scrollLeft: scroller.scrollLeft, scrollTop: scroller.scrollTop,
          }
          setDragging(true)
          event.preventDefault()
          try { overlay.setPointerCapture(event.pointerId) } catch {}
        }
        const movePointer = (event) => {
          const pan = panRef.current
          if (!pan || pan.pointerId !== event.pointerId) return
          const scroller = scrollRef.current
          if (!scroller) return
          scroller.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX)
          scroller.scrollTop = pan.scrollTop - (event.clientY - pan.startY)
        }
        const endPointer = (event) => {
          if (!panRef.current || panRef.current.pointerId !== event.pointerId) return
          panRef.current = null
          setDragging(false)
          try { overlay.releasePointerCapture(event.pointerId) } catch {}
        }
        overlay.addEventListener('pointerdown', isolatePointerDown, true)
        overlay.addEventListener('pointermove', movePointer)
        overlay.addEventListener('pointerup', endPointer)
        overlay.addEventListener('pointercancel', endPointer)
        return () => {
          overlay.removeEventListener('pointerdown', isolatePointerDown, true)
          overlay.removeEventListener('pointermove', movePointer)
          overlay.removeEventListener('pointerup', endPointer)
          overlay.removeEventListener('pointercancel', endPointer)
        }
      }, [])

      React.useEffect(() => {
        const onResize = () => setViewport(viewportSize())
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])

      React.useEffect(() => {
        const scroller = scrollRef.current
        if (!scroller) return undefined
        const frame = window.requestAnimationFrame(() => {
          const box = focusStageId === null || focusStageId === undefined ? null : model.stageBoxes[focusStageId]
          if (!box) {
            scroller.scrollTo({ left: 0, top: 0 })
            return
          }
          const left = offsetX + box.x + box.w / 2 - scroller.clientWidth / 2
          const top = offsetY + box.y + box.h / 2 - scroller.clientHeight / 2
          scroller.scrollTo({ left: Math.max(0, left), top: Math.max(0, top) })
        })
        return () => window.cancelAnimationFrame(frame)
      }, [focusStageId, focusNonce, model, offsetX, offsetY])

      function pickNode(node) {
        setDetail((previous) => {
          if (!previous || previous.key !== node.key) return { key: node.key, mode: 1 }
          if (previous.mode === 1) return { key: node.key, mode: 2 }
          return null
        })
      }

      const detailNode = detail ? model.nodes.find((node) => node.key === detail.key) ?? null : null
      const bounded = detailNode && Number.isFinite(detailNode.startSeq) && Number.isFinite(detailNode.endSeq) && detailNode.endSeq >= detailNode.startSeq
        ? events.filter((event) => Number.isFinite(event.seq) && event.seq >= detailNode.startSeq && event.seq <= detailNode.endSeq)
        : []
      const alignedMessages = bounded.filter((event) => isAlignedUserMessage(event) || event.type === 'assistant/message')
        .filter((event) => String(messageText(event) ?? '').length > 0)
      const rawMessages = bounded.filter((event) => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'system/message')
        .filter((event) => String(messageText(event) ?? '').trim().length > 0)
      const isRaw = detail?.mode === 2
      const messages = isRaw ? rawMessages : alignedMessages
      const detailTitle = detailNode
        ? `轨迹 #${detailNode.trailNo} · ${(detailNode.kind === 'correct'
          ? `阶段 #${detailNode.stageId} · ${detailNode.stage.name}`
          : `阶段 #${detailNode.stageId} · 错误方案 #${detailNode.index + 1}`)}`
        : ''

      const nodes = model.nodes.map((node) => {
        const mode = detail && detail.key === node.key ? detail.mode : 0
        const active = node.stage.id === ledger.activeId && !node.stage.accepted
        const classes = ['rdl-mapNode', node.kind === 'correct' ? 'is-correct' : 'is-wrong']
        if (active && node.kind === 'correct') classes.push('is-current')
        if (mode > 0) classes.push('is-open')
        const badges = node.kind === 'correct'
          ? [
            badge(`轨迹 #${node.trailNo}`, 'rdl-kindBadge'),
            badge(`阶段 #${node.stageId}`, 'rdl-kindBadge'),
            badge(node.stage.accepted ? '正确方案' : (active ? '当前方案' : '未验收'), node.stage.accepted ? 'rdl-ok' : 'rdl-live'),
            node.stage.pinned ? badge('★ 重点', 'rdl-pin') : null,
          ]
          : [
            badge(`轨迹 #${node.trailNo}`, 'rdl-kindBadge'),
            badge(`阶段 #${node.stageId}`, 'rdl-kindBadge'),
            badge(`废案 #${node.index + 1}`, 'rdl-bad'),
          ]
        let barText = '点击展开：对话与产出'
        if (mode === 1) barText = '已展开：用户的对话与你的产出'
        else if (mode === 2) barText = '已展开：原版未对齐的上下文'
        else if (node.kind === 'correct') barText = node.stage.accepted ? '已验收 · 点击展开这个阶段做了什么' : '进行中 · 点击展开这个阶段做了什么'
        return h('button', {
          key: node.key, type: 'button', className: classes.join(' '),
          style: { left: node.x, top: node.y, width: node.w, height: node.h },
          'aria-pressed': mode > 0,
          onClick: () => pickNode(node),
        },
          h('div', { className: 'rdl-mapNodeTop' },
            h('div', { className: 'rdl-mapBadges' }, ...badges),
            h('div', { className: 'rdl-mapName' }, node.kind === 'correct' ? node.stage.name : node.title),
            h('div', { className: 'rdl-mapReasonLabel' }, node.kind === 'correct' ? '这个阶段做了什么' : '错误原因'),
            h('div', { className: 'rdl-mapText' }, node.reason || '（暂无可提取的概括）')),
          h('div', { className: 'rdl-mapNodeBar' },
            h('span', { className: `rdl-dot ${node.kind === 'correct' ? (active ? 'is-live' : 'is-ok') : 'is-error'}`.trim(), 'aria-hidden': true }),
            h('span', { className: 'rdl-mapBarText' }, barText),
            h('span', { className: 'rdl-mapExpand', 'aria-hidden': true }, mode > 0 ? '−' : '＋')))
      })

      const messageRows = messages.map((event, index) => h('div', {
        key: event.seq ?? `m${index}`,
        className: `rdl-msg${event.type === 'user/message' ? ' is-user' : ''}`,
      },
        h('div', { className: 'rdl-msgRole' }, isRaw ? `#${event.seq} · ${mapSpeaker(event)}` : mapSpeaker(event)),
        h('pre', { className: 'rdl-msgText' }, String(messageText(event) ?? ''))))

      const drawer = detailNode ? h('aside', { className: 'rdl-drawer', 'aria-label': '方案详情' },
        h('div', { className: 'rdl-drawerHead' },
          h('div', { className: 'rdl-drawerTitles' },
            h('div', { className: 'rdl-drawerTitle' }, detailTitle),
            h('div', { className: 'rdl-drawerMeta' },
              Number.isFinite(detailNode.startSeq) && Number.isFinite(detailNode.endSeq)
                ? `seq ${detailNode.startSeq}..${detailNode.endSeq} · ${messages.length} 条消息`
                : '没有可用的原文范围')),
          h('button', { type: 'button', className: 'rdl-drawerClose', onClick: () => setDetail(null) }, '关闭')),
        h('div', { className: 'rdl-drawerHint' },
          isRaw
            ? '② 原版未对齐的上下文：append-only 原文 + seq。再点同一张卡片 → 收起。'
            : '① 用户的对话与你的产出（已对齐视图）。再点同一张卡片 → 原版未对齐的上下文。'),
        h('div', { className: 'rdl-drawerBody' },
          messages.length === 0
            ? h('div', { className: 'rdl-drawerEmpty' }, '这个范围内没有可显示的消息。')
            : messageRows)) : null

      return h('div', { ref: overlayRef, className: 'rdl-mapOverlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '重做台账 · 方案地图' },
        h('div', { className: 'rdl-mapHeader' },
          h('span', { className: 'rdl-mapHeaderMark', 'aria-hidden': true }, '◈'),
          h('div', { className: 'rdl-mapHeading' },
            h('h2', { className: 'rdl-mapTitle' }, '方案地图'),
            h('div', { className: 'rdl-mapSub' }, '每阶段上方是正确/当前方案、下方是被否方案；所有方案按轨迹 #1 → #N 的顺序首尾连线。点击卡片依次展开对话摘要 → 原版上下文。')),
          h('button', {
            type: 'button',
            className: 'rdl-mapClose',
            title: '返回台账（Esc）',
            onClick: onClose,
          }, '← 返回台账'),
          h('div', { className: 'rdl-mapHeaderRight' },
            h('span', { className: 'rdl-mapStat' }, `阶段 ${ledger.stages.length}`),
            h('span', { className: 'rdl-mapStat' }, `轨迹 ${model.trailLength}`),
            h('span', { className: 'rdl-mapStat' }, `错误方案 ${totalAttempts}`))),
        h('div', { className: 'rdl-mapBody' },
          h('div', { className: `rdl-mapScroll${dragging ? ' is-dragging' : ''}`, ref: scrollRef },
            h('div', { className: 'rdl-mapContent', style: { width: model.width + viewport.w, height: model.height + viewport.h } },
              h('div', { className: 'rdl-mapCanvas', style: { left: offsetX, top: offsetY, width: model.width, height: model.height } },
                h('svg', { className: 'rdl-mapSvg', width: model.width, height: model.height, viewBox: `0 0 ${model.width} ${model.height}`, 'aria-hidden': true },
                  model.edges.map((edge, index) => h('path', {
                    key: `edge${index}`, className: `rdl-mapEdge${edge.kind === 'wrong' ? ' is-wrong' : edge.kind === 'trail' ? ' is-trail' : ''}`, d: edge.d,
                  }))),
                ...nodes))),
          h('div', { className: 'rdl-mapHint' }, '方案地图是当前台账 / 原文索引的只读视图 · 空白处按住拖动平移 · Esc 返回'),
          drawer))
    }

    function apply(ctx) {
      installCardsStyle()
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
        const [mapFocus, setMapFocus] = React.useState(null)
        const openMap = React.useCallback((stageId) => {
          setMapFocus({ stageId, nonce: Date.now() })
        }, [])
        const closeMap = React.useCallback(() => setMapFocus(null), [])

        if (!sessions) {
          return h('div', { className: 'rdl-root' },
            h('div', { className: 'rdl-empty' }, '重做台账：当前客户端没有会话服务，无法读取事件。'))
        }
        const header = h('div', { className: 'rdl-head' },
          h('div', { className: 'rdl-titleWrap' },
            h('span', { className: 'rdl-glyph', 'aria-hidden': true }, '◈'),
            h('strong', { className: 'rdl-title' }, '对齐上下文')),
          h('div', { className: 'rdl-headRight' },
            h('span', { className: 'rdl-counts' }, `surface ${surface.length} · 归档 ${checkpoints.length}`),
            h('button', {
              type: 'button',
              className: 'rdl-mapBtn',
              disabled: ledger.stages.length === 0,
              title: '打开方案地图（全屏）',
              onClick: () => openMap(selected?.id ?? activeStage?.id ?? null),
            }, '方案地图 ↗')))
        const overview = h('div', { className: 'rdl-card rdl-overview' },
          h('div', { className: 'rdl-cardTop' },
            h('div', { className: 'rdl-cardBadges' },
              badge('上下文', 'rdl-kindBadge'),
              badge('只读视图', 'rdl-chip')),
            h('div', { className: 'rdl-cardName' }, '对齐上下文 = 模型实际看到的上下文'),
            h('div', { className: 'rdl-cardText' },
              '当前只把 surface 节点送给模型；旧阶段由对齐归档替换。原文留在 append-only 日志，可用 redo_ledger_recall 按需回查。'),
            h('div', { className: 'rdl-cardMeta' }, `${surface.length} 个 surface 节点 · ${checkpoints.length} 个归档 checkpoint`)),
          h('div', { className: 'rdl-cardBar' },
            h('span', { className: 'rdl-dot is-live', 'aria-hidden': true }),
            h('span', { className: 'rdl-barState' }, ledger.stages.length > 0 ? `已载入 ${ledger.stages.length} 个阶段` : '尚未建立阶段'),
            h('span', { className: 'rdl-barActivity' }, 'surface → 模型上下文')))
        if (ledger.stages.length === 0) {
          return h('div', { className: 'rdl-root' },
            header,
            overview,
            h('div', { className: 'rdl-empty' }, '还没有阶段。用 /redo-ledger stage <名称> 开始。'))
        }
        const invariants = ledger.invariants ?? []
        const timeline = ledger.stages.map((stage) => {
          const withActive = { ...stage, _activeId: ledger.activeId }
          const checkpoint = checkpointTextFor(stage, checkpoints)
          const outcome = describeStageOutcome(stage, events, ledger.stages)
          return stageCard(withActive, selected?.id === stage.id, setSelectedId, checkpoint, outcome, openMap)
        })
        const errorFrame = h('div', { className: 'rdl-callout' },
          h('div', { className: 'rdl-calloutTitle' }, '错误框架'),
          h('div', { className: 'rdl-calloutLine' }, '原文证据优先：只把用户写下的反馈标为废案；没有写出的原因标「未判定」，不要补造。'),
          h('div', { className: 'rdl-calloutLine' }, '对齐归档是归纳，不是原文；需要精确字句时用 redo_ledger_recall 回查并对照 seq。'))
        const mapLayer = mapFocus && typeof document !== 'undefined'
          ? ReactDOM.createPortal(h(MapDialog, {
            ledger, events,
            focusStageId: mapFocus.stageId,
            focusNonce: mapFocus.nonce,
            onClose: closeMap,
          }), document.body)
          : null
        return h(React.Fragment, null,
          h('div', { className: 'rdl-root' },
            header,
            overview,
            eventWindow?.hasMore ? h('div', { className: 'rdl-empty' }, '事件窗口提示 hasMore；更早的阶段需要重新加载会话或使用 recall。') : null,
            timeline,
            invariants.length > 0 ? h('details', { className: 'rdl-invariants' },
              h('summary', null, `永久硬约束（${invariants.length}）`),
              h('ul', null,
                invariants.map((item, index) => h('li', { key: index }, item.text)))) : null,
            errorFrame),
          mapLayer)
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
