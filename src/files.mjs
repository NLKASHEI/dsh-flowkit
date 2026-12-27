// Capability adapters only. Path authorization and the final version check
// belong to the host IO object. No filesystem access or shell fallback here.
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'

const limitBytes = 16 * 1024 * 1024
const pageBytes = 96 * 1024
const requestBytes = 2 * 1024 * 1024
const size = value => Buffer.byteLength(JSON.stringify(value))
const text = description => ({ type: 'string', description })
const integer = description => ({ type: 'integer', description })
const object = (properties, required) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const path = text('File path relative to session cwd or an authorized absolute path.')
const dryRun = { type: 'boolean', description: 'Preview only. Default false.' }
const existing = text('Required lowercase SHA-256 of the complete observed file bytes.')
const offset = integer('One-based first line, default 1.')
const limit = integer('1–10000 rows, default 200.')
const range = object({ path, offset, limit }, ['path'])
const edit = object({
  oldText: text('Literal nonempty string occurring exactly once in the original.'),
  newText: text('Literal replacement. Empty deletes the matched string.'),
}, ['oldText', 'newText'])

export function revision(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function validate(schema, value) {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', 'Expected object')
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) fail('INVALID_ARGUMENT', 'Missing ' + key)
    }
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) fail('INVALID_ARGUMENT', 'Unknown field ' + key)
      validate(schema.properties[key], field)
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('INVALID_ARGUMENT', 'Expected an array')
    for (const field of value) validate(schema.items, field)
  } else if ((schema.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== schema.type)
    || (schema.enum && !schema.enum.includes(value))) {
    fail('INVALID_ARGUMENT', 'Invalid field type or value')
  }
}

function checkPath(value) {
  if (!value.trim() || value.includes('\0')) fail('INVALID_ARGUMENT', 'Expected a file path')
  if (value.split(/[\\/]/).some(part => part.toLowerCase() === '.dsh-ops')) {
    fail('PATH_RESTRICTED', 'Reserved metadata path')
  }
}

function between(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail('INVALID_ARGUMENT', 'Integer out of range ' + min + '–' + max)
  }
  return value
}

function tool(description, parameters, handler) {
  return {
    description, parameters,
    async run(args, io) {
      io.signal?.throwIfAborted()
      validate(parameters, args)
      if (size(args) > requestBytes) fail('REQUEST_TOO_LARGE', 'Split requests over 2 MiB')
      for (const key of ['path', 'to']) if (Object.hasOwn(args, key)) checkPath(args[key])
      return handler(args, io)
    },
  }
}

function bytesOf(content) {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.length > limitBytes) fail('FILE_TOO_LARGE', 'Maximum 16 MiB')
  if (content.includes('\0') || bytes.toString('utf8') !== content) {
    fail('INVALID_ENCODING', 'Expected lossless UTF-8 text without NUL')
  }
  return bytes
}
const isText = bytes => !bytes.includes(0) && isUtf8(bytes)
function requireText(bytes) {
  if (!isText(bytes)) fail('BINARY_FILE', 'Expected UTF-8 text. Use hex inspection for binary files.')
}
function lineCount(bytes) {
  let lines = bytes.length && bytes.at(-1) !== 10 ? 1 : 0
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines++
  return lines
}
function facts(bytes) {
  return { revision: revision(bytes), bytes: bytes.length, lineCount: isText(bytes) ? lineCount(bytes) : null }
}
async function snapshot(io, path, optional = false) {
  io.signal?.throwIfAborted()
  const file = await io.snapshot(path)
  io.signal?.throwIfAborted()
  if (!file && !optional) fail('NOT_FOUND', 'File does not exist')
  if (file && file.bytes.length > limitBytes) fail('FILE_TOO_LARGE', 'Maximum 16 MiB')
  return file
}
async function checked(io, path, expected, allowCreate = false) {
  const create = allowCreate && expected === 'absent'
  if (!create && !/^[0-9a-f]{64}$/.test(expected)) fail('INVALID_ARGUMENT', 'Expected a lowercase SHA-256 revision')
  const file = await snapshot(io, path, true)
  if (create ? !!file : !file || revision(file.bytes) !== expected) {
    fail('REVISION_CONFLICT', 'File has changed. Read again before retrying.')
  }
  if (file && !file.version) fail('VERSION_REQUIRED', 'Host did not supply a file version')
  return file
}

const ok = data => ({ status: 'completed', data })
function partial(data, continuation, why, count, files = 1) {
  return {
    status: 'partial', data, continuation: String(continuation),
    coverage: { scannedFiles: files, matchedCount: count, isComplete: false, truncatedBy: why },
  }
}

// Iterate physical lines lazily. The terminal LF does not start another row.
function* lines(bytes, from = 0, end = bytes.length, first = 1) {
  for (let start = from, line = first; start < end; line++) {
    const lf = bytes.indexOf(10, start)
    const stop = lf < 0 || lf >= end ? end : lf
    const crlf = stop < end && stop > start && bytes[stop - 1] === 13
    yield { line, raw: bytes.subarray(start, stop - Number(crlf)) }
    start = stop + 1
  }
}
function* rows(bytes, view, first) {
  if (view === 'hex') {
    for (let start = (first - 1) * 16; start < bytes.length; start += 16) {
      const chunk = bytes.subarray(start, start + 16)
      yield { line: start / 16 + 1, text: chunk.toString('hex').match(/../g).join(' '), bytesTotal: chunk.length }
    }
  } else {
    for (const { line, raw } of lines(bytes)) if (line >= first) yield { line, raw }
  }
}

// Bound serialized output, including escaped control characters. Cut only on
// code point boundaries, never past an unread suffix of a long line.
function page(source, count, budget) {
  const items = []
  let used = 0
  for (const { raw, ...row } of source) {
    if (items.length >= count) return { items, why: 'row-limit' }
    if (raw) row.text = raw.subarray(0, budget + 1).toString('utf8')
    const cost = size(row) + 1
    if (used + cost > budget) {
      if (!items.length && raw && budget > 512) {
        let n = Math.min(budget - 256, raw.length)
        while (n > 0) {
          while (n < raw.length && (raw[n] & 0xc0) === 0x80) n--
          const prefix = raw.subarray(0, n).toString('utf8')
          const item = { ...row, text: prefix, truncatedInLine: true,
            bytesTotal: raw.length, bytesOmitted: raw.length - n }
          if (size(item) <= budget) { items.push(item); break }
          n = Math.floor(n / 2)
        }
      }
      return { items, why: 'output-budget' }
    }
    used += cost
    items.push(row)
  }
  return { items }
}

function bounds({ offset = 1, limit = 200 }, legacy = false) {
  between(offset, legacy ? 0 : 1, Number.MAX_SAFE_INTEGER)
  between(limit, 1, 10000)
}
function inspect({ path, view = 'text', offset = 1, limit = 200 }, file, budget) {
  const { bytes } = file
  if (view === 'text') requireText(bytes)
  const first = Math.max(1, offset)
  const { items, why } = page(rows(bytes, view, first), limit, budget)
  const data = { path, ...facts(bytes), view, offset: first, items, complete: !why, truncated: !!why }
  if (!why) return ok(data)
  data.nextOffset = items.at(-1)?.truncatedInLine ? first : first + items.length
  if (items.at(-1)?.truncatedInLine) data.nextAction = 'Use view=hex to read the remainder of this line.'
  return partial(data, data.nextOffset, why, items.length)
}

async function readFiles({ files }, io) {
  between(files.length, 1, 32)
  for (const file of files) { checkPath(file.path); bounds(file) }
  let remaining = pageBytes - 1024
  const items = []
  let failed = 0
  // Never retain more than two full snapshots. Preserve request order even
  // when duplicate paths and errors are interleaved.
  batch: for (let i = 0; i < files.length; i += 2) {
    const pair = files.slice(i, i + 2)
    const results = await Promise.allSettled(pair.map(file => snapshot(io, file.path)))
    for (const [j, result] of results.entries()) {
      io.signal?.throwIfAborted()
      const file = pair[j]
      const budget = remaining - size(file.path) - 1024
      if (budget < 512) break batch
      let item
      try {
        if (result.status === 'rejected') throw result.reason
        item = inspect(file, result.value, budget).data
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        item = { path: file.path, complete: false, error: {
          code: error?.code ?? 'READ_FAILED', message: String(error?.message ?? 'Read failed').slice(0, 300),
        } }
      }
      const cost = size(item) + 1
      if (cost > remaining) break batch
      items.push(item)
      if (item.error) failed++
      remaining -= cost
    }
  }
  const pending = files.length - items.length
  const complete = pending === 0 && items.every(it => it.complete)
  const data = { items, total: files.length, failed, pending, complete, truncated: pending > 0 || items.some(it => it.truncated) }
  if (pending) data.nextIndex = items.length
  if (complete) return ok(data)
  const continuation = pending ? 'index:' + items.length : 'inspect-incomplete-items'
  return partial(data, continuation, pending ? 'output-budget' : 'row-limit', items.length - failed, items.length)
}

// Trim only whole equal lines on both sides. Comparing actual bytes preserves
// changes to CRLF and the final newline, even with identical visible text.
function hunk(before, after) {
  const shortest = Math.min(before.length, after.length)
  let start = 0, first = 1
  for (let i = 0; i < shortest && before[i] === after[i]; i++) {
    if (before[i] === 10) { start = i + 1; first++ }
  }
  if (before.equals(after)) return { start: shortest, tail: 0, first }
  let tail = 0
  for (let n = 1; n <= shortest - start && before.at(-n) === after.at(-n); n++) {
    const boundary = bytes => bytes.length === n || bytes.at(-n - 1) === 10
    if (boundary(before) && boundary(after)) tail = n
  }
  return { start, tail, first }
}
function* changes(before, after, { start, tail, first }, skip) {
  for (const [kind, bytes] of [['remove', before], ['add', after]]) {
    for (const row of lines(bytes, start, bytes.length - tail, first)) {
      if (skip-- > 0) continue
      const next = bytes[row.raw.byteOffset - bytes.byteOffset + row.raw.length]
      yield { ...row, kind, ending: next === 13 ? 'CRLF' : next === 10 ? 'LF' : 'EOF' }
    }
  }
}
async function diff({ path, content, offset = 0, limit = 100 }, io) {
  between(offset, 0, Number.MAX_SAFE_INTEGER)
  between(limit, 1, 1000)
  const { bytes: before } = await snapshot(io, path)
  requireText(before)
  const after = bytesOf(content)
  const trimmed = hunk(before, after)
  const { items, why } = page(changes(before, after, trimmed, offset), limit, pageBytes - 1024)
  const data = { path, revision: revision(before), revisionAfter: revision(after),
    lineCount: lineCount(before), lineCountAfter: lineCount(after), changed: !before.equals(after),
    items, complete: !why, truncated: !!why }
  if (!why) return ok(data)
  data.nextOffset = items.at(-1)?.truncatedInLine ? offset : offset + items.length
  return partial(data, data.nextOffset, why, items.length)
}

function edited(original, edits) {
  between(edits.length, 1, 100)
  const operations = edits.map(({ oldText, newText }) => {
    if (!oldText) fail('INVALID_ARGUMENT', 'oldText must be nonempty')
    const start = original.indexOf(oldText)
    if (start === -1) fail('EDIT_NOT_FOUND', 'oldText not found')
    if (original.indexOf(oldText, start + 1) !== -1) fail('EDIT_AMBIGUOUS', 'oldText must match exactly once')
    return { start, end: start + oldText.length, newText }
  }).sort((a, b) => a.start - b.start)
  let cursor = 0
  const parts = []
  for (const { start, end, newText } of operations) {
    if (start < cursor) fail('EDIT_OVERLAP', 'Overlapping edits are not supported')
    parts.push(original.slice(cursor, start), newText)
    cursor = end
  }
  parts.push(original.slice(cursor))
  return parts.join('')
}
async function publish(args, io) {
  const { path, expectedRevision, dryRun = false, edits } = args
  const file = await checked(io, path, expectedRevision, !edits)
  if (file) requireText(file.bytes)
  const content = edits ? edited(file.bytes.toString('utf8'), edits) : args.content
  const bytes = bytesOf(content)
  const changed = edits ? edits.filter(e => e.oldText !== e.newText).length : Number(!file?.bytes.equals(bytes))
  if (!dryRun) {
    io.signal?.throwIfAborted()
    if (file) await io.update(path, content, file.version)
    else await io.create(path, content)
  }
  return ok({ path, revisionBefore: expectedRevision, ...facts(bytes), changed, dryRun })
}

function transfer(action) {
  const properties = action === 'remove' ? { path, expectedRevision: existing }
    : { path, to: text('Absent destination file.'), expectedRevision: existing }
  const description = {
    copy: 'Copy one UTF-8 text file without overwriting. Check the source revision.',
    move: 'Move one file without overwriting. Check the source revision.',
    remove: 'Remove one file only at its observed revision.',
  }
  return tool(description[action], object(properties, Object.keys(properties)), async (args, io) => {
    const { path, to, expectedRevision } = args
    const file = await checked(io, path, expectedRevision)
    if (action === 'copy') requireText(file.bytes)
    if (to !== undefined && await snapshot(io, to, true)) fail('DESTINATION_EXISTS', 'Destination exists')
    io.signal?.throwIfAborted()
    if (action === 'copy') await io.create(to, file.bytes.toString('utf8'))
    else if (action === 'move') await io.move(path, to, file.version)
    else await io.remove(path, file.version)
    return ok({ path, ...(to === undefined ? {} : { to }), changed: 1, ...facts(file.bytes) })
  })
}

export const fileTools = {
  inspect_local_file: tool('Read UTF-8 lines or 16-byte hex rows. Check nextOffset and truncatedInLine.', object({
    path, offset: integer('One-based row, default 1. Legacy 0 means 1.'), limit,
    encoding: { type: 'string', enum: ['utf-8'] }, view: { type: 'string', enum: ['text', 'hex'] },
  }, ['path']), async (args, io) => {
    bounds(args, true)
    return inspect(args, await snapshot(io, args.path), pageBytes - size(args.path) - 1024)
  }),
  read_files: tool('Read 1–32 UTF-8 ranges in order. Check each item and resume pending files at nextIndex.',
    object({ files: { type: 'array', items: range } }, ['files']), readFiles),
  stat: tool('Inspect file SHA-256, bytes and UTF-8 line count. Missing files return revision absent.',
    object({ path }, ['path']), async ({ path }, io) => {
      const file = await snapshot(io, path, true)
      return ok(file ? { path, exists: true, ...facts(file.bytes) } : { path, exists: false, revision: 'absent' })
    }),
  diff: tool('Preview a single changed line range against proposed UTF-8 content.', object({
    path, content: text('New contents.'), offset: integer('Zero-based offset, default 0.'),
    limit: integer('1–1000 rows, default 100.'),
  }, ['path', 'content']), diff),
  write_file: tool('Write UTF-8 only. Supply the observed revision, or absent for creation only.', object({
    path, content: text('Complete new text.'),
    expectedRevision: text('Lowercase SHA-256 or the literal absent for creation only.'), dryRun,
  }, ['path', 'content', 'expectedRevision']), publish),
  edit_file: tool('Apply 1–100 unique nonoverlapping literal edits against the same original UTF-8 text.',
    object({ path, expectedRevision: existing, edits: { type: 'array', items: edit }, dryRun },
      ['path', 'expectedRevision', 'edits']), publish),
  copy: transfer('copy'),
  move: transfer('move'),
  remove: transfer('remove'),
}
