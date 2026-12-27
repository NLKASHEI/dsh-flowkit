import test from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { batchTools, createRecords } from '../src/batch.mjs'

const invalid = { code: 'INVALID_ARGUMENT' }
const copy = (path, to) => ({ op: 'copy', path, to })
const move = (path, to) => ({ op: 'move', path, to })
const remove = path => ({ op: 'remove', path })

// No disk access. All writes (including partial effects) are observable.
function fixture(entries = {}) {
  const cwd = resolve('batch-fixture')
  const files = new Map(), effects = []
  let sequence = 0
  const set = (file, value) => {
    files.set(resolve(cwd, file), { bytes: Buffer.from(value), version: 'v' + (++sequence) })
  }
  const read = file => files.get(resolve(cwd, file))?.bytes.toString()
  const short = file => relative(cwd, file).split(sep).join('/')
  for (const [file, value] of Object.entries(entries)) set(file, value)
  const controller = new AbortController()
  const io = {
    cwd,
    signal: controller.signal,
    async under(root, path) {
      if (!root.startsWith(cwd) || !path || isAbsolute(path) || /[:\\]/.test(path) ||
          path.split('/').some(s => !s || s === '.' || s === '..')) {
        throw Object.assign(new Error('outside root'), { code: 'ACCESS_DENIED' })
      }
      return resolve(root, path)
    },
    async snapshot(path) {
      const item = files.get(path)
      return item ? { bytes: Buffer.from(item.bytes), version: item.version } : null
    },
    async create(path, text) {
      assert(!files.has(path), 'must not overwrite a file')
      set(path, text)
      effects.push(['create', short(path)])
    },
    async move(path, to, version) {
      assert.equal(version, files.get(path).version)
      assert(!files.has(to))
      set(to, files.get(path).bytes)
      files.delete(path)
      effects.push(['move', short(path), short(to)])
    },
    async remove(path, version) {
      assert.equal(version, files.get(path).version)
      files.delete(path)
      effects.push(['remove', short(path)])
    },
  }
  const state = { records: createRecords() }
  const batch = args => batchTools.batch.run(args, io, state)
  const result = (args, exec = { parent: {} }) => batchTools.result.run(args, io, state, exec)
  const put = (items, opts) => result({ action: 'put', items, ...opts }).data.reference.refId
  const page = (id, opts) => result({ action: 'page', id, ...opts })
  const resume = (id, opts) => batch({ action: 'resume', id, ...opts })
  return { read, set, io, effects, controller, records: state.records, batch, result, put, page, resume }
}

test('result references require a nested producer, isolate sessions and snapshot input', () => {
  const { put, page, result, records } = fixture()
  const other = fixture()
  assert.throws(() => result({ action: 'put', items: [] }, {}), invalid)
  const rows = [{ name: 'A', nested: { n: 1 } }]
  const id = put(rows)
  rows[0].nested.n++
  assert.deepEqual(page(id).data.items, [{ name: 'A', nested: { n: 1 } }])
  assert.throws(() => other.page(id), invalid)
  assert.deepEqual(result({ action: 'release', id }).data, { id, released: true })
  assert.throws(() => page(id), invalid)
  const own = put([]), retained = other.put([{ value: 'safe' }])
  records.clear()
  assert.throws(() => page(own), invalid)
  assert.equal(other.page(retained).data.items[0].value, 'safe')
})

test('result filters before projection and paginates matching rows from zero', () => {
  const { put, page } = fixture()
  const id = put([
    { n: 1, group: 'a', keep: true }, { n: 2, group: 'b', keep: true },
    { n: 3, group: 'a', keep: 1 }, { n: 4, group: 'a', keep: true },
  ])
  const opts = { equals: { group: 'a', keep: true }, fields: ['n', 'missing', 'constructor'], limit: 1 }
  const first = page(id, opts)
  assert.equal(first.status, 'partial')
  assert.equal(first.coverage.truncatedBy, 'row-limit')
  assert.deepEqual(first.data, { items: [{ n: 1 }], total: 2, complete: false, nextOffset: 1 })
  const second = page(id, { ...opts, offset: first.data.nextOffset })
  assert.equal(second.status, 'completed')
  assert.deepEqual(second.data, { items: [{ n: 4 }], total: 2, complete: true })
  assert.deepEqual(page(id, { offset: 99 }).data.items, [])
  assert.deepEqual(page(id, { equals: { constructor: 'hidden' } }).data.items, [])
})

test('editing put receipts and page objects cannot mutate stored rows or alter expiration', t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const { result, page } = fixture()
  const { id, reference } = result({ action: 'put', items: [{ o: { n: 1 } }], ttlMs: 5 }).data
  reference.ttlMs = 0
  page(id).data.items[0].o.n = 2
  page(id, { fields: ['o'] }).data.items[0].o.n = 3
  assert.equal(page(id).data.items[0].o.n, 1)
  now += 6
  assert.throws(() => page(id), invalid)
})

test('result enforces serialized UTF-8 budgets and refuses non-advancing pages', () => {
  const { put, page } = fixture()
  const id = put([{ n: 1, s: '字'.repeat(100) }, { n: 2, s: '字'.repeat(100) }])
  const first = page(id, { maxBytes: 512 })
  assert.equal(first.coverage.truncatedBy, 'output-budget')
  assert.equal(first.data.nextOffset, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(first.data.items)) <= 512)
  assert.equal(page(id, { maxBytes: 512, offset: 1 }).data.items[0].n, 2)
  const huge = put([{ n: 3, s: 'z'.repeat(800) }])
  assert.throws(() => page(huge, { maxBytes: 512 }), invalid)
  assert.deepEqual(page(huge, { maxBytes: 512, fields: ['n'] }).data.items, [{ n: 3 }])
  for (const opts of [{ offset: -1 }, { limit: 513 }, { maxBytes: 511 }, { maxBytes: 65537 }])
    assert.throws(() => page(id, opts), invalid)
  assert.throws(() => put([{ x: 'z'.repeat(2 ** 21) }]), invalid)
  assert.throws(() => put([{ x: 1 }], { ttlMs: -1 }), invalid)
  assert.throws(() => put([[]]), invalid)
})

test('result expiration reclaims capacity without evicting live references', t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const { put, page } = fixture()
  const expired = put([], { ttlMs: 10 })
  const alive = Array.from({ length: 63 }, () => put([]))
  assert.throws(() => put([]), invalid)
  now += 9
  assert.equal(page(expired).status, 'completed')
  now++
  assert.throws(() => page(expired), invalid)
  assert.equal(page(put([])).status, 'completed')
  assert.equal(page(alive[0]).status, 'completed')
})

test('batch plan is dry, resolves operationsRef once and scopes its id to the agent and cwd', async () => {
  const { batch, put, result, resume, io, effects, read, records } = fixture({
    'repo/a': '甲', 'repo/b': 'two', 'repo/c': 'remove me',
  })
  const operationsRef = put([copy('a', 'aa'), move('b', 'bb'), remove('c')])
  const root = resolve(io.cwd, 'repo')
  const { data } = await batch({ action: 'plan', operationsRef, root })
  assert.equal(data.dryRun, true)
  assert.equal(data.phase, 'planned')
  assert.equal(data.logicalBytes, Buffer.byteLength('甲tworemove me'))
  assert.deepEqual(effects, [])
  await assert.rejects(fixture().resume(data.id), invalid)
  await assert.rejects(resume(data.id, { root: io.cwd }), invalid)
  const cwd = io.cwd
  io.cwd = root
  await assert.rejects(resume(data.id), invalid)
  io.cwd = cwd
  result({ action: 'release', id: operationsRef })
  const done = await resume(data.id, { root })
  assert.equal(done.status, 'completed')
  assert.equal(done.data.done, 3)
  assert.equal(done.data.complete, true)
  assert.equal(read('repo/a'), '甲')
  assert.equal(read('repo/aa'), '甲')
  assert.equal(read('repo/b'), undefined)
  assert.equal(read('repo/bb'), 'two')
  assert.equal(read('repo/c'), undefined)
  await resume(data.id)
  assert.deepEqual(effects, [['create', 'repo/aa'], ['move', 'repo/b', 'repo/bb'], ['remove', 'repo/c']])
  records.clear()
  await assert.rejects(resume(data.id), invalid)
})

test('batch run preflights every path before writing and rejects overlaps or binary copies', async () => {
  const { batch, effects, put, read } = fixture({ a: '1', b: '2', bin: Buffer.from([0xff]), nul: '\x00' })
  for (const operations of [
    [copy('a', 'next'), copy('b', 'a')], [copy('a', 'next'), copy('b', 'next')],
    [copy('a', 'next'), remove('missing')], [copy('a', 'next'), remove('a')],
    [move('a', 'a')], [move('bin', 'z')], [copy('nul', 'z')], [copy('a', 'b')],
  ]) await assert.rejects(batch({ action: 'run', operations }), invalid)
  const operations = [remove('a')]
  await assert.rejects(batch({ action: 'run', operations, operationsRef: put(operations) }), invalid)
  await assert.rejects(batch({ action: 'run', operations: [move('a', '../out')] }), { code: 'ACCESS_DENIED' })
  assert.deepEqual(effects, [])
  assert.equal(read('b'), '2')
  const out = await batch({ action: 'run', operations: [copy('a', 'z')] })
  assert.equal(out.status, 'completed')
  assert.equal(read('z'), '1')
})

test('literal protected paths, protected descendants and globs apply on both sides', async () => {
  const { batch, effects } = fixture({ 'protected/x': 'x', 'a.txt': 'a', 'b.key': 'b' })
  const protect = ['protected', '**/*.key', 'keep.txt']
  for (const op of [remove('protected/x'), move('b.key', 'x'), copy('a.txt', 'protected/x2'),
    copy('a.txt', 'nested/b.key'), move('a.txt', 'keep.txt')]) {
    await assert.rejects(batch({ action: 'run', operations: [op], protect }), invalid)
  }
  if (process.platform === 'win32') {
    await assert.rejects(batch({ action: 'run', operations: [copy('a.txt', 'KEEP.txt')], protect }), invalid)
  }
  assert.deepEqual(effects, [])
})

test('batch detects source change after planning and a late destination collision', async () => {
  const { batch, set, read, effects, resume } = fixture({ a: 'one', b: 'two' })
  const { data } = await batch({ action: 'plan', operations: [copy('a', 'dest'), move('b', 'out')] })
  set('a', 'edited')
  const conflict = await resume(data.id)
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.error.effectState, 'none')
  assert.equal(conflict.data.done, 0)
  assert.deepEqual(effects, [])
  set('a', 'one')
  set('out', 'other user')
  const stopped = await resume(data.id)
  assert.equal(stopped.status, 'conflict')
  assert.equal(stopped.data.done, 1)
  assert.equal(stopped.error.effectState, 'partial')
  assert.equal(read('b'), 'two')
  assert.equal(read('out'), 'other user')
  const again = await resume(data.id)
  assert.equal(again.status, 'conflict')
  assert.deepEqual(effects, [['create', 'dest']])
})

test('batch requires an explicit action and refuses to silently ignore changed resume options', async () => {
  const { batch, effects, put, resume } = fixture({ a: 'a' })
  const operations = [remove('a')]
  await assert.rejects(batch({ operations }), invalid)
  await assert.rejects(batch({ action: 'typo', operations }), invalid)
  const { data } = await batch({ action: 'plan', operations })
  for (const opts of [{ protect: ['a'] }, { operations }, { operationsRef: put(operations) }])
    await assert.rejects(resume(data.id, opts), invalid)
  assert.deepEqual(effects, [])
})

test('abort before the first mutation has no effect on the workspace', async () => {
  const { batch, effects, controller, resume } = fixture({ a: 'a' })
  const { data } = await batch({ action: 'plan', operations: [remove('a')] })
  controller.abort()
  const stopped = await resume(data.id)
  assert.equal(stopped.status, 'conflict')
  assert.equal(stopped.error.effectState, 'none')
  assert.equal(stopped.data.done, 0)
  assert.deepEqual(effects, [])
})

test('batch stops with unknown effects after an unacknowledged write and will not retry it', async () => {
  const { batch, io, read, resume, effects } = fixture({ a: 'one', b: 'two' })
  const create = io.create
  io.create = async (...args) => {
    await create(...args)
    throw Object.assign(new Error('ack lost'), { code: 'IO_TIMEOUT' })
  }
  const stopped = await batch({ action: 'run', operations: [copy('a', 'dest'), remove('b')] })
  assert.equal(stopped.status, 'unknown')
  assert.equal(stopped.error.effectState, 'unknown')
  assert.equal(stopped.error.retry, 'never')
  assert.equal(stopped.error.code, 'IO_TIMEOUT')
  assert.equal(read('dest'), 'one')
  assert.equal(read('b'), 'two')
  await assert.rejects(resume(stopped.data.id), invalid)
  assert.deepEqual(effects, [['create', 'dest']])
})

test('concurrent resumes cannot repeat the same operation', async () => {
  const { batch, io, effects, resume } = fixture({ a: 'a' })
  const { data } = await batch({ action: 'plan', operations: [remove('a')] })
  let started, proceed
  const entered = new Promise(resolve => { started = resolve })
  const pause = new Promise(resolve => { proceed = resolve })
  const removeFile = io.remove
  io.remove = async (...args) => { started(); await pause; await removeFile(...args) }
  const pending = resume(data.id)
  await entered
  try { await assert.rejects(resume(data.id), invalid) }
  finally { proceed() }
  assert.equal((await pending).status, 'completed')
  assert.deepEqual(effects, [['remove', 'a']])
})
