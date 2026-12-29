// DSH delivers ./client as a classic script. The host owns React, the session
// selector hooks and slot cleanup. History loads on interaction only.
window.__ModuleLoader__.load({
  id: 'dsh-flowkit',
  factory(require) {
    const { createElement: h } = require('react')
    const labels = {
      read: '读取文件', search: '检索', edit: '处理文件', shell: '运行命令',
      batch: '处理脚本', tool: '调用工具', idle: '本轮调用'
    }
    const style = {
      boxSizing: 'border-box', margin: '0 auto', padding: '5px 12px',
      maxWidth: 'min(94%, var(--dsh-composer-card-max-width, 820px))',
      display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '2px 10px',
      borderRadius: 'var(--dsw-radius-lg, 12px)', background: 'var(--dsw-specific-menu, Canvas)',
      color: 'var(--dsw-alias-label-secondary, CanvasText)', fontSize: 13, lineHeight: '20px',
      fontVariantNumeric: 'tabular-nums'
    }
    function ProgressDock({ useSession, useProjection }) {
      const visible = useSession(s => s.running && !s.removed && !s.subagent)
      const p = useProjection('leanProgress')
      if (!visible || !p || !Object.hasOwn(labels, p.kind)) return null
      const title = p.active > 1 ? p.active + ' 项调用处理中' : labels[p.kind]
      const warn = p.errors + p.batchErrors > 0
      return h('div', { role: 'status', 'aria-atomic': true, style },
        h('span', { style: { fontWeight: 550, color: 'var(--dsw-alias-label-primary, currentColor)' } }, title),
        p.batches ? h('span', null, p.batches + ' 组脚本') : null,
        p.returned ? h('span', null, p.returned + ' 次工具调用已返回') : null,
        warn ? h('span', { style: { color: 'var(--dsw-alias-label-error, #c65b35)' } },
          [p.errors && p.errors + ' 次工具报错', p.batchErrors && p.batchErrors + ' 组脚本报错'].filter(Boolean).join(' · ')) : null)
    }
    // Only inspect committed user messages on a click. The inclusive cut must
    // precede the prompt's inbox insertion, which can predate turn/start.
    function roundInfo(binding, turn, resend) {
      const state = binding.session.getSnapshot()
      const window = binding.eventSource.getSnapshot()
      if (state.running || state.subagent || state.removed || state.awaitingFirstTurn || state.pendingSubmissions?.length)
        throw Error('请先等当前任务和待发消息处理完。')
      if (window.hasMore || state.loadingOlder) throw Error('历史还没加载完整，请稍后再试。')
      const inbox = new Map()
      let atSeq, start, end, count = 0, pending = false, lastStart, selectedEnd
      const messages = []
      for (const { event: e } of window.entries) {
        const d = e.data
        if (e.type === 'agent/inbox/spliced') {
          inbox.set(d.target, (inbox.get(d.target) || 0) + d.inserted.length - (d.removedCount ?? 0))
        } else if (e.type === 'turn/start') {
          lastStart = e.seq
          if (d.turn === turn) start = e.seq
        } else if (e.type === 'turn/end') {
          if (start == null) {
            atSeq = e.seq
            pending = [...inbox.values()].some(Boolean)
          } else {
            if (d.turn === turn) selectedEnd = e.seq
            count++
            end = e.seq
          }
        } else if (resend && e.type === 'user/message' && start != null && selectedEnd == null &&
            d.source?.kind === 'user' && e.surfaceOp !== 'replace') messages.push(d)
      }
      if (start == null || selectedEnd == null || lastStart > end) throw Error('找不到完整的已结束轮次。')
      if (pending || [...inbox.values()].some(Boolean)) throw Error('这个位置有待发消息，为避免重复发送，无法分支。')
      let text = ''
      if (resend) {
        const content = messages[0]?.content
        if (messages.length !== 1 || messages[0].source.principal || !Array.isArray(content) ||
            !content.every(b => b.type === 'text' && typeof b.text === 'string'))
          throw Error('仅支持本人单条纯文字消息。含附件、追加指令或其他成员的消息请手动重发。')
        text = content.map(b => b.text).join('')
        if (!text.trim()) throw Error('本轮没有可重发的文字。')
      }
      return { atSeq, start, end, count, text, revision: window.revision }
    }

    function createHistory(ctx) {
      const { sessions, uiWorkspace, connection } = ctx
      const storageKey = 'flowkit.branches.v1'
      // Store only opaque branch identifiers. Limit both the retained groups
      // and candidates. The sessions themselves remain in the DSH sidebar.
      let groups = []
      try {
        const stored = JSON.parse(window.localStorage.getItem(storageKey))
        if (Array.isArray(stored)) groups = stored.filter(g => Number.isSafeInteger(g?.turn) &&
          Array.isArray(g.ids) && g.ids.every(id => typeof id === 'string')).slice(-100)
      } catch { /* Private window. */ }
      function group(id, turn) {
        return groups.find(g => g.turn === turn && g.ids.includes(id))
      }
      function remember(id, turn, child) {
        const old = group(id, turn)
        groups = groups.filter(g => g !== old).slice(-99)
        groups.push({ turn, ids: [...(old?.ids ?? [id]), child].slice(-50) })
        try { window.localStorage.setItem(storageKey, JSON.stringify(groups)) } catch { /* In memory only. */ }
      }
      async function rollback(method, payload) {
        const result = await connection.rpc.call('/flowkit-history', method, payload)
        if (!result.ok) throw Error(result.error.message)
        return result.value
      }
      const busy = new Set()
      async function preview(sessionId, turn, action) {
        const binding = sessions.binding(sessionId)
        if (!binding) throw Error('请重新打开会话。')
        await binding.session.loadThrough(0)
        const resend = action === 'edit' || action === 'roll'
        const info = roundInfo(binding, turn, resend)
        const scope = { sessionId, turn, start: info.start, end: info.end }
        const files = action === 'restore' ? await rollback('preview', scope) : null
        if (action === 'restore' && (!files?.token || !Array.isArray(files.files))) throw Error('文件预览不可用。')
        let used = false
        function check() {
          if (binding !== sessions.binding(sessionId) ||
              roundInfo(binding, turn, resend).revision !== info.revision)
            throw Error('会话已变化，请重新预览。')
        }
        async function confirm(input) {
          if (used || busy.has(sessionId)) throw Error('请勿重复操作。')
          const text = action === 'edit' ? input : info.text
          if (resend && !text?.trim()) throw Error('不能发送空消息。')
          check()
          used = true
          busy.add(sessionId)
          try {
            let child
            if (info.atSeq != null) child = await sessions.fork({ sessionId, atSeq: info.atSeq, increaseTitle: true })
            else {
              const source = sessions.list.getSnapshot().byId[sessionId]
              const workspace = ctx.get('workspaces')?.list.getSnapshot().items.find(w => w.sessionIds.includes(sessionId))
              const preset = source?.projectionValues?.agentPreset
              if (!workspace && !source?.cwd) throw Error('无法确认原工作区，已取消操作。')
              child = await sessions.create({ ...(workspace ? { workspaceId: workspace.workspaceId } : { cwd: source.cwd }),
                ...(typeof preset === 'string' ? { agentPreset: preset } : {}) })
            }
            await sessions.using(child, { source: 'workspaceOperation' }, async ref => {
              const target = ref.binding.session
              const queue = target.projections.faceOf('inbox').getSnapshot()
              if (target.getSnapshot().running || queue?.['next-turn']?.length || queue?.['next-step']?.length)
                throw Error('新分支已有待发消息，已停止操作。')
              check()
              if (files) {
                const result = await rollback('confirm', { ...scope, token: files.token })
                if (!result?.restored) throw Error('未收到恢复确认，请核对磁盘文件。')
              }
              if (resend) {
                const result = await target.prompt([{ type: 'text', text }], 'queue')
                if (!result.ok) throw Error(result.error.message)
                remember(sessionId, turn, child)
              }
              uiWorkspace.openSession(child)
            })
          } finally { busy.delete(sessionId) }
        }
        return { count: info.count, text: info.text, files: files?.files, confirm }
      }
      return { preview, group }
    }

    function mountTurns(ctx) {
      const { useState, useRef, useEffect } = require('react')
      const history = createHistory(ctx)
      const titles = { roll: '重抽回复', edit: '编辑并重发', restore: '回退对话和文件', remove: '从这轮删除对话' }
      let ui = {}
      try { ui = require('@deepseek-ai/dsh-client-ui-primitives') } catch { /* Standalone client without host artwork. */ }
      const icons = {
        roll: [ui.IconRefreshOutlineRegular, 'M20 4v6h-6M4 20v-6h6M4.5 9a8 8 0 0 1 13.6-2.2L20 10M4 14l1.9 3.2A8 8 0 0 0 19.5 15'],
        edit: [ui.IconEditOutlineRegular, 'm4 16 12-12a2.83 2.83 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4'],
        restore: [null, 'M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v3'],
        remove: [ui.IconTrashOutlineRegular, 'M3 6h18M9 6V3h6v3M5 6l1 13q0 2 2 2h8q2 0 2-2l1-13M10 10v7m4-7v7'],
        prev: [ui.IconChevronLeftOutlineRegular, 'm15 5-7 7 7 7'],
        next: [ui.IconChevronRightOutlineRegular, 'm9 5 7 7-7 7']
      }
      ctx.effect?.(() => {
        const style = document.createElement('style')
        style.textContent = `
          .flowkit-turn {display:inline-flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary, currentColor)}
          .flowkit-turn > button {display:inline-grid;place-items:center;box-sizing:border-box;
            width:calc(28px + var(--dsh-content-font-delta,0px));aspect-ratio:1;flex:none;cursor:pointer;
            color:inherit;background:transparent;border:0;padding:0;border-radius:var(--dsw-radius-sm,6px)}
          .flowkit-turn > button svg {width:calc(17px + var(--dsh-content-font-delta,0px));height:calc(17px + var(--dsh-content-font-delta,0px))}
          .flowkit-turn > button:disabled {cursor:default;opacity:.4}
          .flowkit-turn > button:enabled:is(:hover,:focus-visible) {
            background:var(--dsw-alias-interactive-bg-hover,#8882);color:var(--dsw-alias-label-secondary,currentColor)}
          .flowkit-turn > button[data-flowkit=remove]:enabled:is(:hover,:focus-visible) {color:var(--dsw-alias-label-error,#db514b)}
          .flowkit-turn > button:focus-visible {outline:2px solid currentColor;outline-offset:1px}
          .flowkit-counter {margin:0 -4px;font-size:12px;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap}
          .flowkit-turn > button:is([data-flowkit=prev],[data-flowkit=next]) {width:22px}
          .flowkit-turn > button:is([data-flowkit=prev],[data-flowkit=next]) svg {width:14px;height:14px}
          @container (max-width:420px) {
            .flowkit-turn {gap:0}
            .flowkit-counter {margin:0}
            .flowkit-turn > button {width:24px}
          }`
        document.head.appendChild(style)
        return () => style.remove()
      })
      function iconButton(key, label, onClick, disabled) {
        const [Icon, path] = icons[key]
        const icon = Icon ? h(Icon, { size: 17 }) : h('svg', { viewBox: '0 0 24 24', width: 17, height: 17,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round',
          strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
        const control = h('button', { key, type: 'button', 'data-flowkit': key, 'aria-label': label,
          title: ui.Tooltip ? undefined : label, disabled, onClick }, icon)
        return ui.Tooltip ? h(ui.Tooltip, { key, label, side: 'bottom' }, control) : control
      }
      const body = { color: 'var(--dsw-alias-label-primary, CanvasText)', fontSize: 14, lineHeight: 1.6 }
      const muted = { color: 'var(--dsw-alias-label-secondary, currentColor)', fontSize: 13, lineHeight: 1.6 }
      const button = (label, onClick, disabled, title = label, primary = false) =>
        h('button', { type: 'button', title, 'aria-label': title, disabled, onClick,
          style: { cursor: disabled ? 'default' : 'pointer', border: 0, borderRadius: 7, font: 'inherit',
            background: primary ? '#365fc3' : 'transparent', color: primary ? '#fff' : 'inherit',
            opacity: disabled ? 0.45 : 1, padding: primary ? '6px 13px' : '3px 6px' } }, label)

      function Dialog({ action, sessionId, turn, close, disabled }) {
        const ref = useRef(null)
        const [plan, setPlan] = useState(null)
        const [text, setText] = useState('')
        const [error, setError] = useState('')
        const [saving, setSaving] = useState(false)
        useEffect(() => {
          const el = ref.current
          el.showModal()
          let live = true
          history.preview(sessionId, turn, action).then(result => {
            if (live) { setPlan(result); setText(result.text) }
          }, e => { if (live) setError(e.message) })
          return () => { live = false; el.close() }
        }, [sessionId, turn, action])
        async function confirm() {
          setSaving(true)
          try { await plan.confirm(text); close() }
          catch (e) { setError(e.message); setSaving(false) }
        }
        const files = plan?.files
        const resend = action === 'roll' || action === 'edit'
        return h('dialog', { ref, 'aria-label': titles[action], onCancel: e => { e.preventDefault(); if (!saving) close() },
          onClick: e => e.stopPropagation(), onKeyDown: e => e.stopPropagation(),
          style: { ...body, boxSizing: 'border-box', margin: 'auto', width: 'min(500px,92vw)', maxHeight: '82vh',
            overflow: 'auto', border: '1px solid #8884', borderRadius: 16, padding: 22,
            background: 'var(--dsw-specific-menu, Canvas)', boxShadow: '0 18px 80px #0004' } },
          h('strong', { style: { fontSize: 17 } }, titles[action]),
          h('div', { style: { ...muted, margin: '6px 0 12px' } }, plan
            ? '从第 ' + turn + ' 轮开始，共 ' + plan.count + ' 轮。原对话会保留在侧栏。'
            : error ? null : '正在检查历史记录…'),
          plan && action === 'edit' && h('textarea', { value: text, rows: 6, disabled: saving, 'aria-label': '编辑自己的消息',
            onChange: e => setText(e.target.value), style: { ...body, fontFamily: 'inherit', width: '100%', padding: 10,
              borderRadius: 9, border: '1px solid #8886', background: '#8881', boxSizing: 'border-box', resize: 'vertical' } }),
          plan && action === 'roll' && h('div', { style: { maxHeight: '24vh', overflow: 'auto', whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere', padding: 10, background: '#8881', borderRadius: 8 } }, text),
          files && h('div', null, h('strong', null, '将处理 ' + files.length + ' 个文件'),
            h('div', { style: { maxHeight: '30vh', overflowY: 'auto' } }, ...files.map(f =>
              h('div', { key: f.path, style: { display: 'flex', gap: 10, borderBottom: '1px solid #8883', padding: '7px 0' } },
                h('span', { style: { flexShrink: 0 } }, f.kind),
                h('bdi', { style: { flex: 1, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' } }, f.path),
                h('span', { style: muted }, f.from + ' → ' + f.to + ' B'))))),
          plan && h('p', { style: muted }, files
            ? '只恢复清单内的文件。命令、外部操作及未记录的改动不会撤销。切回旧对话也不会切换磁盘文件。'
            : resend ? '在新分支发送，文件保持现状。模型可能再次执行工具或命令。'
              : '新分支只保留此轮之前的内容，磁盘文件保持现状。'),
          error && h('p', { role: 'alert', style: { overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-error, #ce553f)' } }, error),
          h('div', { style: { display: 'flex', justifyContent: 'end', gap: 12, marginTop: 16 } },
            button(error ? '关闭' : '取消', close, saving),
            !error && button(saving ? '处理中…' : '确认' + titles[action], confirm,
              !plan || saving || disabled || (resend && !text.trim()), titles[action], true)))
      }

      function Actions({ sessionId, turn, useSession, useAccess }) {
        const [action, setAction] = useState(null)
        const disabled = useSession(s => s.running || s.awaitingFirstTurn || !!s.pendingSubmissions?.length)
        const hidden = useSession(s => s.removed || !!s.subagent)
        const canFork = useAccess('session/fork'), canSend = useAccess('session/prompt')
        if (hidden || !canFork || turn.status !== 'closed') return null
        const n = turn.turn, ids = history.group(sessionId, n)?.ids ?? []
        const i = ids.indexOf(sessionId)
        const nav = (key, index, title) => iconButton(key, title + '，仅切换对话',
          () => ctx.uiWorkspace.openSession(ids[index]), disabled || !ids[index])
        return h('div', { className: 'flowkit-turn', role: 'group', 'aria-label': '本轮操作',
          onClick: e => e.stopPropagation() },
          ids.length > 1 && nav('prev', i - 1, '上一条候选'),
          ids.length > 1 && h('span', { className: 'flowkit-counter' }, (i + 1) + ' / ' + ids.length),
          ids.length > 1 && nav('next', i + 1, '下一条候选'),
          ...Object.entries(titles).map(([key, title]) => iconButton(key, title, () => setAction(key),
            disabled || (!canSend && (key === 'roll' || key === 'edit')))),
          action && h(Dialog, { key: sessionId + n, sessionId, turn: n, action, disabled, close: () => setAction(null) }))
      }
      // Share the native copy/branch row. Build the reverse lookup only once
      // for all visible messages in the same chat snapshot.
      const closingId = turn => turn.data?.get('turn-tail')?.closing?.finalNode?.messageId
      const indexes = new WeakMap()
      function InlineActions({ useChat, messageId, ...props }) {
        const turn = useChat(snapshot => {
          const turns = snapshot.timeline.turns
          if (!indexes.has(turns)) {
            const byId = new Map()
            for (const t of turns.values()) {
              const id = closingId(t)
              if (id != null) byId.set(id, t)
            }
            indexes.set(turns, byId)
          }
          return indexes.get(turns).get(messageId)
        })
        return turn ? h(Actions, { ...props, turn }) : null
      }
      function TailActions(props) {
        return closingId(props.turn) == null ? h(Actions, props) : null
      }
      for (const [slot, component] of [['assistant-actions', InlineActions], ['turnTail', TailActions]]) {
        const name = 'conversation.chat.' + slot
        ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'dsh-flowkit.' + slot, order: 10 }, component))
      }
    }

    return {
      createHistory,
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-flowkit', order: 10
        }, ProgressDock))
        ctx.inject?.(['sessions', 'uiWorkspace', 'connection'], mountTurns)
      }
    }
  }
})
