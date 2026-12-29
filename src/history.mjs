// A bounded journal of file-tool mutations in live desktop sessions. No model
// tool, prompt, log or browser storage receives the captured bytes.
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import { capture, restore } from './restore.mjs'

const same = (a, b) => a === b || (a != null && b != null && a.equals(b))
const key = path => process.platform === 'win32' ? path.toLowerCase() : path
const size = bytes => bytes?.length ?? 0
const missing = '没有这段对话的连续快照。仅能回退启用后在当前会话中记录的文件。'

function plan(root, rounds) {
  const merged = new Map()
  for (const round of rounds) {
    if (round.error) throw Error(round.error)
    for (const [k, change] of round.files) {
      const previous = merged.get(k)
      if (previous && !same(previous.after, change.before))
        throw Error('两轮之间有其他改动，无法回退 ' + relative(root, change.path))
      merged.set(k, previous ? { ...previous, after: change.after } : change)
    }
  }
  return [...merged.values()].filter(f => !same(f.before, f.after))
}

function ensureWritable(ctx, session) {
  const policy = ctx.sandboxPolicy.resolve({ session })
  if (!['workspace-write', 'danger-full-access'].includes(policy.mode) ||
      (policy.mode === 'workspace-write' && (!policy.workspaceRoot || relative(policy.workspaceRoot, session.header.cwd))))
    throw Error('当前工作区策略不允许恢复文件。')
}

export function registerHistory(ctx) {
  const records = new Map(), writing = new WeakMap()
  const turns = new Set()
  let bytes = 0, restoring = false
  function forget(round) {
    if (!turns.delete(round)) return
    bytes -= round.bytes
    round.files.clear()
    round.owner.rounds.delete(round.turn)
    round.owner.ticket = null
    if (!round.owner.rounds.size) records.delete(round.owner.session.id)
  }
  function account(round, delta) {
    bytes += delta
    round.bytes += delta
    while (turns.size > 200 || bytes > 64 * 1024 * 1024) forget(turns.values().next().value)
  }
  ctx.on('session/disposed', session => {
    const record = records.get(session.id)
    if (record?.session !== session) return
    for (const r of record.rounds.values()) forget(r)
    records.delete(session.id)
  })
  ctx.on('session/event', (session, event) => {
    const { type, data, seq } = event
    if (type === 'turn/start') {
      const header = session.header
      if (header.origin === 'subagent' || header.delegationDepth > 0 || !isAbsolute(header.cwd || '')) return
      const record = records.get(session.id) ?? { session, root: header.cwd, rounds: new Map() }
      records.set(session.id, record)
      const round = { owner: record, turn: data.turn, start: seq, files: new Map(), bytes: 0 }
      record.ticket = null
      record.active = round
      record.rounds.set(data.turn, round)
      turns.add(round)
      account(round, 0)
      return
    }
    if (type === 'workspace-root/change') {
      const record = records.get(session.id)
      if (record) for (const r of record.rounds.values()) forget(r)
      return
    }
    if (type !== 'turn/end' && type !== 'workspace/changes') return
    const owner = records.get(session.id), round = owner?.rounds.get(data.turn)
    if (!round) return
    if (type === 'turn/end') {
      round.end = seq
      owner.active = null
    } else {
      // DSH publishes its summary immediately after appending this event.
      // Treat extra paths (e.g. shell writes in Git) as blockers, never guess.
      round.summary = seq
      owner.ticket = null
    }
  })

  for (const action of ['write', 'edit', 'delete']) {
    ctx.on('fs/' + action + '-intent', async (target, actor, next) => {
      const intent = await next()
      const round = records.get(actor?.agent?.session?.id)?.active
      if (!round || !turns.has(round)) return intent
      try {
        if (actor.host !== undefined) throw Error('远程主机的文件无法回退。')
        const path = ctx.fs.processPath(target), k = key(path)
        const before = await capture(round.owner.root, path)
        if (!turns.has(round)) return intent
        const previous = round.files.get(k)
        if (previous && (previous.pending !== actor && (previous.pending || !same(previous.after, before))))
          throw Error('同一文件出现并发或外部改动，无法安全回退。')
        if (!previous && round.files.size >= 256) throw Error('本轮文件过多，快照不完整。')
        const change = previous ?? { path, before }
        change.pending = actor
        change.observed = null
        round.files.set(k, change)
        if (!previous) account(round, size(before))
        if (!writing.has(actor)) writing.set(actor, { round, files: new Set() })
        writing.get(actor).files.add(change)
      } catch (e) { round.error = e.message }
      return intent
    }, { prepend: true })
  }
  ctx.on('fs/observed', (target, state, actor) => {
    const batch = writing.get(actor)
    if (!batch) return
    try {
      const change = batch.round.files.get(key(ctx.fs.processPath(target)))
      if (change?.pending === actor) change.observed = { target, state }
    } catch (error) { batch.round.error = error.message }
  })
  ctx.on('tools/execute', async (exec, next) => {
    try { return await next() }
    finally {
      const batch = writing.get(exec)
      if (batch) {
        writing.delete(exec)
        const { round, files } = batch
        for (const change of files) {
          try {
            const after = await capture(round.owner.root, change.path)
            // A rejected write can leave an unrelated user's edit on disk.
            // Only attribute mutations acknowledged by the host to this tool.
            if (!same(change.after === undefined ? change.before : change.after, after)) {
              const { state, target } = change.observed ?? {}
              if (after === null ? state?.kind !== 'absent' : state?.kind !== 'present' ||
                  state.version == null || (await ctx.fs.stat(target, new AbortController().signal))?.version !== state.version)
                throw Error('写入结果与宿主记录不符，已阻止回退。')
            }
            if (!turns.has(round)) break
            account(round, size(after) - size(change.after))
            change.after = after
          } catch (e) { round.error = e.message }
          finally { delete change.pending; delete change.observed }
        }
      }
    }
  }, { prepend: true })

  async function request(method, data, signal, peer) {
    if (peer?.principal?.kind !== 'owner' || peer.interactions !== 'answer') throw Error('仅限已登录的交互式所有者。')
    const record = records.get(data?.sessionId)
    if (!record || !Number.isSafeInteger(data.turn)) throw Error(missing)
    const { root, session, rounds } = record
    if (relative(root, session.header.cwd)) throw Error('工作目录已变化，无法安全回退。')
    const span = [...rounds.values()].filter(r => r.turn >= data.turn)
    const last = span.at(-1)
    if (record.active || !last || last.end !== data.end || span[0].start !== data.start ||
        span.some((r, i) => r.turn !== data.turn + i || r.end == null)) throw Error(missing)
    ensureWritable(ctx, session)
    const revision = session.seq
    const current = () => !record.active && session.seq === revision && records.get(session.id) === record &&
      span.every(r => turns.has(r)) && !signal.aborted
    if (method === 'preview') {
      record.ticket = null
      for (const r of span) {
        if ([...r.files.values()].some(f => f.pending)) throw Error('文件还未完成记录，无法回退。')
        if (r.summary == null) continue
        const summary = ctx.get('workspaceChanges')?.summary(session.id, r.summary)
        if (!summary || summary.total !== summary.files.length) throw Error('DSH 文件清单不完整，无法安全回退。')
        if (!summary.cwd || relative(root, summary.cwd)) throw Error('工作目录已变化，无法安全回退。')
        const extra = summary.files.find(f => !r.files.has(key(resolve(root, f.path))))
        if (extra) throw Error('DSH 检测到缺少快照的改动，已阻止回退 ' + extra.path)
      }
      const changes = plan(root, span)
      const files = []
      for (const f of changes) {
        if (!same(await capture(root, f.path), f.after)) throw Error('文件已被改动，停止回退 ' + relative(root, f.path))
        files.push({ path: relative(root, f.path), kind: f.before === null ? '删除新增' : f.after === null ? '找回删除' : '还原',
          from: size(f.after), to: size(f.before) })
      }
      if (!current()) throw Error('会话已变化，请重新预览。')
      const token = randomUUID()
      record.ticket = { token, peer: peer.id, expires: Date.now() + 120000, revision, turn: data.turn }
      return { files, token }
    }
    const ticket = record.ticket
    if (method !== 'confirm' || !ticket || ticket.token !== data.token || ticket.peer !== peer.id ||
        ticket.turn !== data.turn || ticket.revision !== revision || Date.now() >= ticket.expires || !current())
      throw Error('预览已失效，请重新预览。')
    record.ticket = null
    if (restoring) throw Error('另一次回退正在进行。')
    restoring = true
    try {
      await restore(root, plan(root, span), () => {
        if (!current()) throw Error('会话已变化，停止回退。')
        ensureWritable(ctx, session)
      })
      return { restored: true }
    } finally { restoring = false }
  }
  ctx.connection.rpc.handle('/flowkit-history', async (...args) => {
    try { return { ok: true, value: await request(...args) } }
    catch (error) { return { ok: false, error: { code: 'flowkit/rollback', message: error.message, details: {} } } }
  })
}

export function mountHistory(ctx, config) {
  if (config.history !== false) ctx.inject?.(['connection', 'webServer', 'fs', 'sandboxPolicy'], child => {
    if (child.connection?.rpc?.handle) registerHistory(child)
  })
}
