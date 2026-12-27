import assert from 'node:assert/strict'
import test from 'node:test'
import { fileTools, revision } from '../src/files.mjs'

// Only this in-memory fixture can be read or mutated by these tests.
function fixture(entries) {
  const files = new Map(Object.entries(entries).map(([key, v]) => [key, Buffer.from(v)]))
  const effects = []
  const controller = new AbortController()
  const version = path => 'host-' + revision(files.get(path))
  const io = {
    signal: controller.signal,
    async snapshot(path) {
      return files.has(path) ? { bytes: files.get(path), version: version(path) } : null
    },
    async create(path, content) {
      assert(!files.has(path))
      files.set(path, Buffer.from(content))
      effects.push(['create', path])
    },
    async update(path, content, token) {
      assert.equal(token, version(path))
      files.set(path, Buffer.from(content))
      effects.push(['update', path])
    },
    async move(path, to, token) {
      assert.equal(token, version(path))
      assert(!files.has(to))
      files.set(to, files.get(path))
      files.delete(path)
      effects.push(['move', path, to])
    },
    async remove(path, token) {
      assert.equal(token, version(path))
      files.delete(path)
      effects.push(['remove', path])
    },
  }
  return { files, effects, io, controller, run: (name, args) => fileTools[name].run(args, io) }
}

test('nine closed schemas, observed byte hashes, missing and binary files', async () => {
  const { run } = fixture({ empty: '', abc: 'abc', bin: Buffer.from([0, 0xfe]) })
  assert.equal(Object.keys(fileTools).length, 9)
  for (const { parameters } of Object.values(fileTools)) assert.equal(parameters.additionalProperties, false)
  assert.deepEqual((await run('stat', { path: 'missing' })).data,
    { path: 'missing', exists: false, revision: 'absent' })
  assert.equal((await run('stat', { path: 'abc' })).data.revision,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal((await run('stat', { path: 'bin' })).data.lineCount, null)
  const empty = await run('inspect_local_file', { path: 'empty' })
  assert.equal(empty.data.lineCount, 0)
  assert.deepEqual(empty.data.items, [])
  await assert.rejects(run('inspect_local_file', { path: 'bin' }), { code: 'BINARY_FILE' })
  await assert.rejects(run('stat', { path: 'abc', ignored: true }), { code: 'INVALID_ARGUMENT' })
})

test('text pages, CRLF, no phantom final line, hex rows and legacy offset', async () => {
  const { run } = fixture({ txt: 'A\r\n\r\n汉字\n', bin: Buffer.from(Array.from({ length: 18 }, (_, i) => i)) })
  const first = await run('inspect_local_file', { path: 'txt', offset: 0, limit: 2 })
  assert.equal(first.status, 'partial')
  assert.equal(first.data.nextOffset, 3)
  assert.equal(first.data.lineCount, 3)
  assert.deepEqual(first.data.items, [{ line: 1, text: 'A' }, { line: 2, text: '' }])
  const last = await run('inspect_local_file', { path: 'txt', offset: first.data.nextOffset })
  assert.equal(last.status, 'completed')
  assert.deepEqual(last.data.items, [{ line: 3, text: '汉字' }])
  const hex = await run('inspect_local_file', { path: 'bin', view: 'hex' })
  assert.equal(hex.data.items[0].text, '00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f')
  assert.equal(hex.data.items[1].text, '10 11')
  assert.equal(hex.data.items[1].bytesTotal, 2)
})

test('batch preserves request order and errors, validates all ranges before IO', async () => {
  const { run, io } = fixture({ f: 'alpha\nbeta', bin: Buffer.from([0xff]) })
  let reads = 0, active = 0, maximum = 0
  const read = io.snapshot
  io.snapshot = async path => {
    maximum = Math.max(maximum, ++active)
    reads++
    await Promise.resolve()
    active--
    return read(path)
  }
  const first = { path: 'f' }
  for (const files of [[first, { ...first, offset: 0 }], Array(33).fill(first), [], [{ ...first, limit: 10001 }]]) {
    await assert.rejects(run('read_files', { files }), { code: 'INVALID_ARGUMENT' })
  }
  assert.equal(reads, 0)
  const result = await run('read_files', { files: [first, { path: 'missing' }, { path: 'bin' }, { ...first, offset: 2 }] })
  assert.equal(maximum, 2)
  assert.equal(result.status, 'partial')
  assert.equal(result.data.failed, 2)
  assert.equal(result.data.pending, 0)
  assert.deepEqual(result.data.items.map(i => i.error?.code ?? i.items[0].text),
    ['alpha', 'NOT_FOUND', 'BINARY_FILE', 'beta'])
})

test('oversized Unicode lines remain valid, budgeted, and resumable', async () => {
  const text = '🔵'.repeat(52000)
  const { run } = fixture({ big: text, empty: '' })
  const result = await run('read_files', { files: Array(6).fill({ path: 'big' }) })
  assert(Buffer.byteLength(JSON.stringify(result)) <= 96 * 1024)
  assert(result.data.pending > 0)
  assert.equal(result.data.nextIndex, result.data.items.length)
  const page = result.data.items[0]
  assert.equal(page.nextOffset, 1)
  assert(page.items[0].truncatedInLine)
  assert(text.startsWith(page.items[0].text))
  assert.equal(page.items[0].bytesTotal, Buffer.byteLength(text))
  assert.equal(page.items[0].bytesOmitted, Buffer.byteLength(text) - Buffer.byteLength(page.items[0].text))
})

test('diff trims only equal full lines, preserves newline changes and never publishes', async () => {
  const { run, effects } = fixture({ f: 'a\nb\nc\n' })
  const args = { path: 'f', content: 'a\nB\nc\n', limit: 1 }
  const first = await run('diff', args)
  assert.equal(first.data.items[0].kind, 'remove')
  assert.equal(first.data.items[0].line, 2)
  const next = await run('diff', { ...args, offset: first.data.nextOffset })
  assert.deepEqual(next.data.items, [{ kind: 'add', line: 2, text: 'B', ending: 'LF' }])
  const tail = await run('diff', { path: 'f', content: 'a\nb\nc' })
  assert.deepEqual(tail.data.items.map(i => i.ending), ['LF', 'EOF'])
  const same = await run('diff', { path: 'f', content: 'a\nb\nc\n' })
  assert.equal(same.data.changed, false)
  assert.deepEqual(same.data.items, [])
  assert.equal(effects.length, 0)
})

test('create only, compare and swap, dry run, overwrite and cancellation', async () => {
  const { run, effects, files, controller } = fixture({})
  const args = { path: 'f', expectedRevision: 'absent', content: 'new' }
  const preview = await run('write_file', { ...args, dryRun: true })
  assert.equal(effects.length, 0)
  const created = await run('write_file', args)
  assert.equal(created.data.revision, preview.data.revision)
  await assert.rejects(run('write_file', args), { code: 'REVISION_CONFLICT' })
  await assert.rejects(run('write_file', { ...args, expectedRevision: '' }), { code: 'INVALID_ARGUMENT' })
  await run('write_file', { ...args, expectedRevision: created.data.revision, content: '' })
  assert.equal(files.get('f').length, 0)
  controller.abort()
  await assert.rejects(run('remove', { path: 'f', expectedRevision: revision(files.get('f')) }), { name: 'AbortError' })
  assert.deepEqual(effects, [['create', 'f'], ['update', 'f']])
})

test('edits use original literal matches and preserve BOM, CRLF and untouched EOF', async () => {
  const { run, effects, files } = fixture({ f: '\ufeffone\r\ntwo\r\nthree' })
  const args = { path: 'f', expectedRevision: revision(files.get('f')),
    edits: [{ oldText: 'two', newText: 'one' }, { oldText: 'one', newText: '$&' }] }
  const preview = await run('edit_file', { ...args, dryRun: true })
  assert.equal(effects.length, 0)
  const edited = await run('edit_file', args)
  assert.equal(edited.data.revisionBefore, args.expectedRevision)
  assert.equal(edited.data.revision, preview.data.revision)
  assert.equal(edited.data.changed, 2)
  assert.equal(files.get('f').toString(), '\ufeff$&\r\none\r\nthree')
  await assert.rejects(run('edit_file', args), { code: 'REVISION_CONFLICT' })
  assert.equal(effects.length, 1)
})

test('overlap, ambiguity, missing matches, stale host version never silently publish', async () => {
  const { run, effects, files, io } = fixture({ f: 'aaabc' })
  const tryEdit = (...strings) => run('edit_file', { path: 'f', expectedRevision: revision(files.get('f')),
    edits: strings.map(oldText => ({ oldText, newText: 'ok' })) })
  await assert.rejects(tryEdit('aa'), { code: 'EDIT_AMBIGUOUS' })
  await assert.rejects(tryEdit('ab', 'bc'), { code: 'EDIT_OVERLAP' })
  await assert.rejects(tryEdit('bc', 'missing'), { code: 'EDIT_NOT_FOUND' })
  io.update = async () => { throw Object.assign(new Error('version changed'), { code: 'STALE' }) }
  await assert.rejects(tryEdit('bc'), { code: 'STALE' })
  assert.equal(effects.length, 0)
})

test('copy is lossless UTF-8 only, moves cannot overwrite, deletion requires current revision', async () => {
  const { run, effects, files } = fixture({ f: '内容', bin: Buffer.from([0xff]) })
  const args = { path: 'f', to: 'g', expectedRevision: revision(files.get('f')) }
  await assert.rejects(run('copy', { path: 'bin', to: 'x', expectedRevision: revision(files.get('bin')) }),
    { code: 'BINARY_FILE' })
  await assert.rejects(run('copy', { ...args, to: '.DSH-OPS/ref' }), { code: 'PATH_RESTRICTED' })
  await run('copy', args)
  await assert.rejects(run('move', args), { code: 'DESTINATION_EXISTS' })
  await run('move', { ...args, to: 'h' })
  assert.deepEqual(files.get('g'), files.get('h'))
  await assert.rejects(run('remove', { path: 'h', expectedRevision: 'absent' }), { code: 'INVALID_ARGUMENT' })
  await run('remove', { path: 'h', expectedRevision: args.expectedRevision })
  assert.deepEqual(effects, [['create', 'g'], ['move', 'f', 'h'], ['remove', 'h']])
})
