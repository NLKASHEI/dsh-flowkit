import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerHistory } from '../src/history.mjs'

const owner = { id: 'desktop', principal: { kind: 'owner' }, interactions: 'answer' }
function denied(reply, reason) {
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'flowkit/rollback')
  assert.match(reply.error.message, reason)
}

async function host(t) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'flowkit-history-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = name => join(root, name)
  const session = { id: 's', header: { cwd: root }, seq: 0 }
  const policy = { mode: 'workspace-write', workspaceRoot: root }
  const hooks = new Map(), summaries = new Map()
  let rpc
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    waterfall: (name, ...args) => hooks.get(name)(...args),
    fs: { processPath: target => target.targetKey, stat: async () => ({ version: 'result' }) },
    sandboxPolicy: { resolve: () => policy },
    get: key => key === 'workspaceChanges' && { summary: (id, seq) => id === session.id && summaries.get(seq) },
    connection: { rpc: { handle(route, fn) { assert.equal(route, '/flowkit-history'); rpc = fn } } },
  }
  registerHistory(ctx)
  function event(type, turn) {
    const seq = session.seq++
    hooks.get('session/event')(session, { type, data: { turn }, seq })
    return seq
  }
  async function round(turn, actions, summary) {
    const start = event('turn/start', turn)
    for (const [verb, name, content, version = 'result'] of actions) {
      const exec = { agent: { session } }, target = { targetKey: file(name), displayPath: name }
      await ctx.waterfall('tools/execute', exec, async () => {
        const guard = { version: 'host' }
        assert.equal(await ctx.waterfall('fs/' + verb + '-intent', target, exec, () => guard), guard)
        if (verb === 'delete') await fs.unlink(file(name))
        else await fs.writeFile(file(name), content)
        if (version) hooks.get('fs/observed')(target, verb === 'delete' ? { kind: 'absent' } : { kind: 'present', version }, exec)
      })
      event('tool/result', turn)
    }
    if (summary) {
      const files = summary.paths.map(path => ({ path }))
      summaries.set(event('workspace/changes', turn), { cwd: summary.cwd ?? root, turn, files, total: summary.total ?? files.length })
    }
    return { sessionId: session.id, turn, start, end: event('turn/end', turn) }
  }
  const call = (method, data, peer = owner) => rpc(method, data, new AbortController().signal, peer)
  const dispose = () => hooks.get('session/disposed')(session)
  return { root, file, policy, round, call, dispose, event }
}

test('two-turn preview is read-only and metadata-only, confirmation uses the host paths and net changes', async t => {
  const { root, file, round, call } = await host(t)
  await fs.writeFile(file('a'), 'original')
  await fs.writeFile(file('gone'), 'lost')
  await fs.writeFile(file('other'), 'keep')
  const span = await round(1, [['edit', 'a', 'mid'], ['write', 'new', 'new'], ['write', 'tmp', 'tmp']],
    { paths: ['a', 'new', 'tmp'] })
  span.end = (await round(2, [['edit', 'a', 'final'], ['delete', 'gone'], ['delete', 'tmp']])).end
  const forged = { ...span, root: file('bogus'), path: file('other'),
    changes: [{ path: file('other'), before: null, after: 'keep' }], files: [file('other')] }
  const { value } = await call('preview', forged)
  assert.deepEqual(value.files, [
    { path: 'a', kind: '还原', from: 5, to: 8 },
    { path: 'new', kind: '删除新增', from: 3, to: 0 },
    { path: 'gone', kind: '找回删除', from: 0, to: 4 },
  ])
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'new', 'other'])
  assert.equal(await fs.readFile(file('a'), 'utf8'), 'final')
  assert.deepEqual(await call('confirm', { ...forged, token: value.token }), { ok: true, value: { restored: true } })
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'gone', 'other'])
  for (const [name, data] of Object.entries({ a: 'original', gone: 'lost', other: 'keep' }))
    assert.equal(await fs.readFile(file(name), 'utf8'), data)
  denied(await call('confirm', { ...span, token: value.token }), /失效/)
})

test('unacknowledged writes, conflicting versions and changed roots cannot be undone', async t => {
  const { call, round, root } = await host(t)
  const missing = await round(1, [['write', 'a', 'other', null]])
  denied(await call('preview', missing), /写入结果/)
  const stale = await round(2, [['edit', 'a', 'user', 'stale']])
  denied(await call('preview', stale), /写入结果/)
  const moved = await round(3, [], { paths: [], cwd: join(root, 'other') })
  denied(await call('preview', moved), /工作目录/)
})

test('tickets are bound to interactive owner, peer, current policy, revision and expiry', async t => {
  const { call, file, round, policy, event } = await host(t)
  const span = await round(1, [['write', 'f', 'keep']])
  const ticket = async () => ({ ...span, token: (await call('preview', span)).value.token })
  denied(await call('preview', span, { ...owner, principal: { kind: 'guest' } }), /所有者/)
  denied(await call('preview', span, { ...owner, interactions: 'observe' }), /所有者/)
  const first = await ticket()
  denied(await call('confirm', first, { ...owner, id: 'other' }), /失效/)
  policy.mode = 'read-only'
  denied(await call('confirm', first), /策略/)
  policy.mode = 'workspace-write'
  const second = await ticket()
  denied(await call('confirm', first), /失效/)
  event('tool/result', 1)
  denied(await call('confirm', second), /失效/)
  const last = await ticket(), later = Date.now() + 120001
  t.mock.method(Date, 'now', () => later)
  denied(await call('confirm', last), /失效/)
  assert.equal(await fs.readFile(file('f'), 'utf8'), 'keep')
})

test('detect user edits between turns, before preview and between preview and confirm', async t => {
  const { call, file, round } = await host(t)
  const first = await round(1, [['write', 'a', 'one']])
  await fs.writeFile(file('a'), 'mine')
  denied(await call('preview', first), /已被改动/)
  const second = await round(2, [['write', 'b', 'keep'], ['edit', 'a', 'two']])
  denied(await call('preview', { ...first, end: second.end }), /两轮之间/)
  const { value } = await call('preview', second)
  await fs.writeFile(file('a'), 'manual')
  const confirm = { ...second, token: value.token }
  denied(await call('confirm', confirm), /文件已变化/)
  denied(await call('confirm', confirm), /失效/)
  assert.equal(await fs.readFile(file('a'), 'utf8'), 'manual')
  assert.equal(await fs.readFile(file('b'), 'utf8'), 'keep')
})

test('reject absent, discontinuous, active or disposed turns and incomplete or extra native changes', async t => {
  const { call, round, dispose, event } = await host(t)
  const first = await round(1, [['write', 'a', 'a']], { paths: ['a', 'shell.txt'] })
  denied(await call('preview', first), /shell\.txt/)
  const third = await round(3, [], { paths: [], total: 1 })
  denied(await call('preview', third), /不完整/)
  for (const data of [{ ...first, end: third.end }, { ...third, start: -1 }, { ...third, sessionId: 'missing' }])
    denied(await call('preview', data), /连续快照/)
  event('turn/start', 4)
  denied(await call('preview', third), /连续快照/)
  dispose()
  denied(await call('preview', third), /连续快照/)
})
