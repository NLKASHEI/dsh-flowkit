// DSH's session projection API drives this with committed events and replays
// it for reconnects. The UI sees counters only. Tool arguments, descriptions,
// outputs and error messages never enter this projection.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const idle = () => ({ turn: null, pending: [], returned: 0, errors: 0, batches: 0, batchErrors: 0 })
export function initialProgress(header, inheritedEventCount = 0) {
  if ((header?.isSeeded && !inheritedEventCount) || header?.delegationDepth > 0 || header?.origin === 'subagent') return null
  return { ...idle(), enabled: true, toggle: null }
}

// Only fixed categories cross the wire, even for externally registered tools.
const category = name => {
  switch (name) {
    case 'run_code': return 'batch'
    case 'read': case 'read_image': case 'ops_read_files': case 'ops_inspect_local_file': return 'read'
    case 'glob': case 'grep': case 'ops_glob': case 'ops_grep': case 'ops_logs': case 'web_search': return 'search'
    case 'edit': case 'write': case 'apply_patch': case 'ops_edit_file': case 'ops_write_file': case 'ops_replace': return 'edit'
    case 'bash': case 'pwsh': case 'ops_bash': return 'shell'
    default: return 'tool'
  }
}

export function reduceProgress(state, { type, data }) {
  if (state === null || !data) return state
  if (type === 'command/run' && (data.name === 'flowkit' || data.name === 'lean')) {
    const input = typeof data.args === 'string' ? data.args.trim() : ''
    if (input === 'on' || input === 'off')
      return { ...state, toggle: { id: data.commandId, enabled: input === 'on' } }
  }
  if (type === 'command/done' && state.toggle && state.toggle.id === data.commandId) {
    if (data.kind !== 'success') return { ...state, toggle: null }
    return { ...idle(), turn: state.turn, enabled: state.toggle.enabled, toggle: null }
  }
  if (type === 'turn/start') return { ...state, ...idle(), turn: data.turn }
  if (state.turn === null || (data.turn != null && data.turn !== state.turn)) return state
  if (type === 'turn/end') return { ...state, ...idle() }
  if (!state.enabled) return state
  if (type === 'step/end' && state.pending.length) return { ...state, pending: [] }

  const child = type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch'
  const start = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
  if (!child && !start && type !== 'tool/result') return state
  const id = child ? data.subCallId : start ? data.callId : data.message?.source?.callId
  if (typeof id !== 'string') return state
  const match = state.pending.find(p => p.id === id)
  if (start) {
    if (match || (child && !state.pending.some(p => p.id === data.rootCallId))) return state
    const kind = category(data.name)
    const pending = [...state.pending, { id, root: child ? data.rootCallId : id, kind }]
    return { ...state, pending, batches: state.batches + Number(kind === 'batch') }
  }
  if (!match) return state
  const pending = state.pending.filter(p => p.id !== id && p.root !== id)
  const failed = Number((child ? data.isError : data.message?.isError) === true)
  // A run_code result is a wrapper, not an additional completed sub-operation.
  if (match.kind === 'batch') return { ...state, pending, batchErrors: state.batchErrors + failed }
  return { ...state, pending, returned: state.returned + 1, errors: state.errors + failed }
}

export function progressView(state) {
  if (!state?.enabled || state.turn === null || !(state.batches || state.pending.length || state.returned)) return null
  const { batches, batchErrors, returned, errors } = state
  const active = state.pending.filter(item => item.kind !== 'batch')
  const kind = active.at(-1)?.kind ?? (state.pending.length ? 'batch' : 'idle')
  return { batches, batchErrors, returned, errors, active: active.length, kind }
}

export function mountProgress(ctx, config = {}) {
  if (config.progress === false || config.enabled === false || typeof ctx.inject !== 'function') return
  ctx.inject(['sessionProjections'], async child => {
    if (!child.sessionProjections?.register) return
    try {
      // Use the same Zod runtime as the desktop's own projections.
      const app = process.env.DSH_TEST_APP || (process.resourcesPath && join(process.resourcesPath, 'app.asar')) ||
        (process.argv[1]?.includes('app.asar') && dirname(dirname(process.argv[1])))
      const { z } = createRequire(app ? join(app, 'package.json') : import.meta.url)('zod')
      const count = z.number().int().nonnegative()
      const kind = z.enum(['batch', 'read', 'search', 'edit', 'shell', 'tool'])
      const counts = { batches: count, batchErrors: count, returned: count, errors: count }
      const stateSchema = z.object({
        ...counts, turn: count.nullable(), enabled: z.boolean(),
        toggle: z.object({ id: z.string(), enabled: z.boolean() }).nullable(),
        pending: z.array(z.object({ id: z.string(), root: z.string(), kind }))
      }).nullable()
      const viewSchema = z.object({ ...counts, active: count, kind: z.union([kind, z.literal('idle')]) }).nullable()
      await child.sessionProjections.register({
        key: 'leanProgress', stateVersion: 2, stateSchema, init: initialProgress, apply: reduceProgress,
        wire: { viewSchema, view: progressView, summary: false }
      })
    } catch (error) {
      child.logger?.warn?.('DSH FlowKit progress unavailable: ' + error.message)
    }
  })
}
