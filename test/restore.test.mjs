import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { capture, restore } from '../src/restore.mjs'

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'flowkit-restore-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'work')
  await fs.mkdir(root)
  return { root, file: name => path.join(root, name) }
}

const bytes = value => value === null ? null : Buffer.from(value)
const change = (path, before, after) => ({ path, before: bytes(before), after: bytes(after) })

test('restore edits, removals and additions, preserving empty and binary files and permissions', async t => {
  const { root, file } = await fixture(t)
  const edit = file('脚本'), added = file('added'), deleted = file('deleted')
  await fs.writeFile(edit, 'new', { mode: 0o750 })
  const mode = (await fs.stat(edit)).mode
  await fs.writeFile(added, '')
  assert.equal(await capture(root, deleted), null)
  assert.equal(await capture(root, file('gone/child')), null)
  assert.deepEqual(await capture(root, added), Buffer.alloc(0))
  const original = Buffer.from([0, 0xff, 0x80, 10])
  await restore(root, [change(edit, original, 'new'), change(added, null, ''),
    change(deleted, '', null), change(file('absent'), null, null)])
  assert.deepEqual(await capture(root, edit), original)
  assert.equal((await fs.stat(edit)).mode, mode)
  assert.deepEqual(await capture(root, deleted), Buffer.alloc(0))
  assert.equal(await capture(root, added), null)
  assert.deepEqual((await fs.readdir(root)).sort(), ['deleted', '脚本'])
})

test('validate all paths and after images before staging any writes', async t => {
  const { root, file } = await fixture(t)
  const a = file('a'), b = file('b')
  await fs.writeFile(a, 'new')
  await fs.writeFile(b, 'manual')
  const open = t.mock.method(fs, 'open')
  for (const bad of [change(b, 'old', 'new'), change(b, 'old', null), change(file('missing'), null, 'x'),
    change(file('missing/child'), 'old', null), change(a, 'other', 'new'), change(file('.git/config'), '', null),
    { path: b, before: 'not bytes', after: bytes('manual') }]) {
    await assert.rejects(restore(root, [change(a, 'old', 'new'), bad]))
  }
  assert(!open.mock.calls.some(call => call.arguments[1] === 'wx'))
  assert.equal(await fs.readFile(a, 'utf8'), 'new')
  assert.equal(await fs.readFile(b, 'utf8'), 'manual')
})

test('refuse path escapes, metadata, aliases, junctions and hard links', async t => {
  const { root, file } = await fixture(t)
  await fs.mkdir(file('nested'))
  await fs.writeFile(file('real'), 'keep')
  await fs.link(file('real'), file('hard'))
  await fs.symlink(file('nested'), file('link'), 'junction')
  for (const bad of [root, 'relative', file('../work-sibling/file'), file('.GiT'), file('nested/.git/HEAD'),
    file('nested'), file('link'), file('link/new'), file('hard'), file('real'), root + '/nested/../a',
    ...(process.platform === 'win32' ? [file('a:stream'), file('.git./config'), file('NUL.txt'), file('GIT~1/config')] : [])]) {
    await assert.rejects(capture(root, bad))
    await assert.rejects(restore(root, [change(bad, 'x', null)]))
  }
  await assert.rejects(capture(file('link'), file('link/new')))
  assert.deepEqual(await fs.readdir(file('nested')), [])
  assert.equal(await fs.readFile(file('real'), 'utf8'), 'keep')
})

test('cap snapshots and incoming buffers at 4 MiB', async t => {
  const { root, file } = await fixture(t)
  const f = file('large'), large = Buffer.alloc(4 * 1024 * 1024 + 1)
  await fs.writeFile(f, large.subarray(1))
  assert.equal((await capture(root, f)).length, large.length - 1)
  await fs.appendFile(f, 'x')
  await assert.rejects(capture(root, f), /4 MiB/)
  await assert.rejects(restore(root, [change(f, null, large)]), /4 MiB/)
  await assert.rejects(restore(root, [change(file('new'), large, null)]), /4 MiB/)
})

test('recheck immediately before publishing and compensate earlier changes in reverse order', async t => {
  const { root, file } = await fixture(t)
  const a = file('a'), b = file('b'), c = file('c'), d = file('d')
  for (const f of [a, b, d]) await fs.writeFile(f, 'new')
  const open = fs.open
  let staged = 0
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    if (args[1] === 'wx' && ++staged === 3) await fs.writeFile(d, 'manual')
    return handle
  })
  await assert.rejects(restore(root, [change(a, 'old', 'new'), change(b, null, 'new'),
    change(c, 'old', null), change(d, 'old', 'new')]), /文件已变化/)
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'b', 'd'])
  assert.deepEqual(await Promise.all([a, b, d].map(f => fs.readFile(f, 'utf8'))), ['new', 'new', 'manual'])
})

test('never overwrite a concurrent creation or an external edit during compensation', async t => {
  const { root, file } = await fixture(t)
  const a = file('a'), b = file('b')
  await fs.writeFile(a, 'new')
  const link = fs.link
  t.mock.method(fs, 'link', async (...args) => {
    await fs.writeFile(b, 'created')
    await fs.writeFile(a, 'edited')
    return link(...args)
  })
  await assert.rejects(restore(root, [change(a, 'old', 'new'), change(b, 'old', null)]), /未能自动还原.*a/)
  assert.equal(await fs.readFile(a, 'utf8'), 'edited')
  assert.equal(await fs.readFile(b, 'utf8'), 'created')
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'b'])
})

test('an OS error during publish restores earlier edits and clears staged files', async t => {
  const { root, file } = await fixture(t)
  const a = file('a'), b = file('b')
  for (const f of [a, b]) await fs.writeFile(f, 'new')
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (temp, dest) => {
    if (dest === b) throw Object.assign(new Error('locked'), { code: 'EBUSY', path: dest })
    return rename(temp, dest)
  })
  await assert.rejects(restore(root, [change(a, 'old', 'new'), change(b, 'old', 'new')]), /文件操作失败.*EBUSY.*b/)
  assert.deepEqual((await fs.readdir(root)).sort(), ['a', 'b'])
  for (const f of [a, b]) assert.equal(await fs.readFile(f, 'utf8'), 'new')
})
