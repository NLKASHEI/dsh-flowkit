// DSH delivers ./client as a classic script. The host owns React, the session
// selector hooks and slot cleanup. This face never accesses raw session events.
window.__ModuleLoader__.load({
  id: 'dsh-prompt-lean',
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
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-prompt-lean', order: 10
        }, ProgressDock))
      }
    }
  }
})
