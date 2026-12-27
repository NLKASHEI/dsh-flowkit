import { isUtf8 } from 'node:buffer'
import { isAbsolute, parse, join, posix, relative, resolve, sep } from 'node:path'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { revision } from './files.mjs'

const MiB = 1024 * 1024
const pageBytes = 96 * 1024
const size = value => Buffer.byteLength(JSON.stringify(value))
function fail(code, message) { throw Object.assign(new Error(message), { code }) }
const check = (ok, msg) => { if (!ok) fail('INVALID_ARGUMENT', msg) }
const range = (x, min, max) => check(Number.isSafeInteger(x) && x >= min && x <= max, 'Invalid range')
const slash = path => path.split(sep).join('/')
const cmp = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
const string = description => ({ type: 'string', description })
const integer = description => ({ type: 'integer', description })
const flag = description => ({ type: 'boolean', description })
const choice = (...values) => ({ type: 'string', enum: values })
const path = string('Search root relative to the session cwd, default ".".')
const glob = { type: 'array', items: { type: 'string' },
  description: 'Root-relative globs. Use **/*.ts for all depths and !vendor/** to exclude.' }
const paging = { offset: integer('Zero-based, default 0.'), limit: integer('1-10000, default 100.'),
  includeHidden: flag('Include hidden entries except credentials and metadata.'),
  continuation: string('Cursor from this query. Keep all options unchanged and omit offset.') }

function tool(description, properties, run, required = ['pattern']) {
  return { description, parameters: { type: 'object', properties, additionalProperties: false,
    required },
    async run(args, io) {
      io.signal?.throwIfAborted()
      check(size(args) <= 2 * MiB, 'Request exceeds 2 MiB')
      range(args.offset ?? 0, 0, Number.MAX_SAFE_INTEGER)
      range(args.limit ?? 100, 1, 10000)
      const root = args.path ?? '.'
      check(typeof root === 'string' && root.trim() && !root.includes('\0') && !/^~[\\/]/.test(root), 'Invalid root')
      const absolute = resolve(io.cwd, root)
      const base = parse(absolute).root
      let part = base, info
      for (const segment of relative(base, absolute).split(sep)) {
        part = join(part, segment)
        if (protectedName(segment)) fail('PATH_RESTRICTED', 'Protected root')
        info = await lstat(io, part)
        if (!info) fail('NOT_FOUND', 'Root not found')
        if (!['directory','file'].includes(info.type)) fail('PATH_RESTRICTED', 'Links and special files excluded')
      }
      const state = { absolute, info, start: Date.now(), skippedFiles: 0, scannedFiles: 0,
        scanComplete: true, truncatedBy: 'none', skipReasons: {},
        accepts: compileGlobs(properties.pattern === glob ? args.pattern : args.glob ?? ['**']) }
      return run(args, io, state)
    },
  }
}
const lstat = (io, path) => io.fs.lstat(path, {cwd: io.cwd, signal: io.signal}, io.signal)
const protectedName = name => /^(?:\.dsh-ops|\.git|\.ssh|\.aws|\.gnupg|\.kube|\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)|credentials(?:\.json)?|.*\.(?:pem|key|pfx|p12))$/i.test(name)
function excluded(name, args, directory) {
  return protectedName(name) || (!args.includeHidden && name.startsWith('.')) ||
    (directory && /^(?:node_modules|dist|build|target|vendor|__pycache__)$/i.test(name))
}
function compileGlobs(patterns) {
  check(Array.isArray(patterns) && patterns.length && patterns.length <= 32, 'Supply 1–32 globs')
  const positive = [], negative = []
  for (const item of patterns) {
    check(typeof item === 'string', 'Globs are strings')
    const pattern = item.replace(/^!/, '')
    check(pattern && pattern.length <= 256 && !/^[!\/]|[\\:\0()]|\.\./.test(pattern)
      && (pattern.match(/[{}]/g)?.length ?? 0) <= 2
      && (pattern.match(/\*/g)?.length ?? 0) <= 12, 'Use simple relative globs')
    ;(item.startsWith('!') ? negative : positive).push(pattern)
  }
  check(positive.length, 'A positive glob is required')
  return name => {
    // The host path matcher excludes dot entries. Test the explicit hidden
    // spelling first, then permit wildcards when the caller admitted them.
    const visible = name.replace(/(^|\/)\./g, '$1_')
    const match = p => posix.matchesGlob(name, p) || (name !== visible && posix.matchesGlob(visible, p))
    return positive.some(match) && !negative.some(match)
  }
}

function skip(s, reason, gap = false, file = true) {
  s.skipReasons[reason] = (s.skipReasons[reason] ?? 0) + 1
  if (file) s.skippedFiles++
  if (gap) s.scanComplete = false
}
function stop(s, reason) { s.truncatedBy = reason; s.scanComplete = false }
function over(s) {
  if (Date.now() - s.start > 15000) stop(s, 'time')
  return s.truncatedBy !== 'none'
}
function modified(info) {
  // DSH LocalFileSystem 2.0.22 uses dev:ino:size:mtimeNs:ctimeNs.
  const ns = /^-?\d+:\d+:\d+:(-?\d+):-?\d+$/.exec(info.version)?.[1]
  return info.mtimeMs ?? (ns ? Math.floor(Number(ns) / 1e6) : null)
}

// listDir can report the *target* type of a link. Recheck the entry itself
// before descending, never use a child target supplied by the listing.
async function* walk(args, io, s) {
  const queue = [s.absolute]
  let entries = 0
  if (s.info.type === 'file') {
    s.scannedFiles++
    if (s.accepts(parse(s.absolute).base)) yield { path: s.absolute, ...s.info }
    else skip(s, 'glob')
    return
  }
  while (queue.length && !over(s)) {
    io.signal?.throwIfAborted()
    const dir = queue.pop()
    let children
    try {
      if ((await lstat(io, dir))?.type !== 'directory') { skip(s, 'changed', true, false); continue }
      children = await io.fs.listDir(await io.target(dir), io.signal)
    } catch {
      io.signal?.throwIfAborted()
      skip(s, 'unreadable', true, false); continue
    }
    for (const child of children) {
      io.signal?.throwIfAborted()
      if (over(s)) return
      if (++entries > 20000) return stop(s, 'scan-budget')
      const {name} = child
      if (!name || /[\\/\0]/.test(name) || name === '.' || name === '..') { skip(s, 'invalid', true, false); continue }
      if (excluded(name, args, child.type === 'directory')) { skip(s, 'excluded', false, child.type === 'file'); continue }
      const path = join(dir, name)
      let info
      try { info = await lstat(io, path) } catch { io.signal?.throwIfAborted() }
      if (!info) { skip(s, 'unreadable', true, child.type === 'file'); continue }
      const directory = info.type === 'directory'
      const local = slash(relative(s.absolute, path))
      if (directory) {
        if (local.split('/').length >= 64) { skip(s, 'depth', true, false); continue }
        queue.push(path)
      } else if (info.type !== 'file') { skip(s, 'link-or-special', false, false); continue }
      else if (s.scannedFiles >= 10000) return stop(s, 'scan-budget')
      else s.scannedFiles++
      if (!s.accepts(local)) { if (!directory) skip(s, 'glob'); continue }
      yield { path, ...info }
    }
  }
}

function page(args, s, items, extra, fingerprint) {
  let offset = args.offset ?? 0
  const matchedObserved = extra.matches ?? items.length
  const query = Object.keys(args).sort().filter(k => !['offset','continuation'].includes(k)).map(k => [k,args[k]])
  const id = () => revision(JSON.stringify([query, fingerprint ?? items]))
  if (args.continuation != null) {
    const token = /^(\d+):([a-f0-9]{64})$/.exec(args.continuation)
    if (!s.scanComplete || !token || token[2] !== id() || (args.offset != null && offset !== +token[1])) {
      fail('SEARCH_STALE', 'Result or query changed. Start a fresh search.')
    }
    offset = +token[1]
    range(offset, 0, items.length)
  }
  // A narrow first page must not change the query fingerprint or strand rows
  // if the scan was incomplete and no continuation can be issued.
  const sample = s.scanComplete && offset === 0 && extra.logHint
  let limit = args.limit ?? 100
  if (sample) limit = Math.min(limit, sample === 'empty-fields' ? 3 : 12)
  const out = []
  let bytes = 2048, pageComplete = !extra.keysTruncated
  for (let i = offset; i < items.length && out.length < limit; i++) {
    const row = items[i]
    // Even a single UTF-8 row can exceed the smaller preview budget.
    const budget = sample && out.length ? 8192 : pageBytes
    if ((bytes += 1 + size(row)) > budget) { pageComplete = false; break }
    out.push(row)
    if (row.truncatedInLine || row.contextTruncated) pageComplete = false
  }
  const next = offset + out.length, more = next < items.length
  const complete = s.scanComplete && pageComplete && !more
  const data = { ...extra, items: out, complete, truncated: !complete, pageComplete, scanComplete: s.scanComplete,
    scannedFiles: s.scannedFiles, skippedFiles: s.skippedFiles, skipReasons: s.skipReasons,
    truncatedBy: s.truncatedBy !== 'none' ? s.truncatedBy : !pageComplete ? 'output-budget' : more ? 'row-limit' : 'none',
    matchedObserved, matched: matchedObserved }
  if (s.scanComplete) {
    Object.assign(data, { total: items.length, omitted: Math.max(0, items.length - next), matchedTotal: matchedObserved })
    if (more && out.length) Object.assign(data, { nextOffset: next, continuation: next + ':' + id() })
  }
  if (!s.scanComplete || !pageComplete) data.nextAction ??= 'Narrow the search or inspect skipped files and truncated lines.'
  return { status: complete ? 'completed' : 'partial', data,
    ...(data.continuation ? { continuation: data.continuation } : {}),
    coverage: { scannedFiles: s.scannedFiles, matchedCount: matchedObserved, isComplete: complete, truncatedBy: data.truncatedBy } }
}

async function list(args, io, s) {
  const items = [], kind = args.kind ?? 'file'
  for await (const f of walk(args, io, s)) {
    if (kind !== 'all' && kind !== f.type) continue
    items.push({ path: slash(relative(io.cwd, f.path)), bytes: f.size, modified: modified(f),
      ...(kind !== 'file' ? { kind: f.type } : {}) })
  }
  items.sort((a, b) => (args.sort === 'modified' && b.modified - a.modified) || cmp(a, b))
  return page(args, s, args.outputMode === 'details' ? items : items.map(item => item.path), {}, items)
}

async function* texts(args, io, s, replace = false) {
  let seen = 0
  for await (const f of walk(args, io, s)) {
    if (f.type !== 'file') continue
    if (f.size > 16 * MiB) { skip(s, 'large', true); continue }
    if ((seen += f.size ?? 0) > 32 * MiB) return stop(s, 'scan-budget')
    let file
    try { file = await io.snapshot(f.path) } catch (err) {
      io.signal?.throwIfAborted()
      if (replace && !/PERMISSION|DENIED|EACCES|EPERM/.test(err.code)) throw err
    }
    if (!file) {
      if (replace && s.skippedPaths.length < 32) s.skippedPaths.push(slash(relative(io.cwd,f.path)).slice(0,240))
      skip(s, 'unreadable', true)
      continue
    }
    if (file.bytes.includes(0) || !isUtf8(file.bytes)) { skip(s, 'binary', !replace); continue }
    yield { path: slash(relative(io.cwd, f.path)), file }
  }
}

// Log projection is opt-in. Filter full lines in the worker, before the
// response budget. Keep physical source line numbers even for sparse matches.
function logProjector({logFormat, fields, where = []}, preview) {
  const terms = where.map(term => [term.slice(0,term.indexOf('=')),term.slice(term.indexOf('=')+1)])
  return line => {
    let row
    // A leading [INFO] is common in KV logs. Never treat damaged JSON as KV.
    const json = logFormat === 'jsonl' || (logFormat === 'auto' && /^\s*(?:\{|\[(?![A-Z]+\]\s))/u.test(line))
    if (json) {
      try { row = JSON.parse(line.trimStart()) } catch { return null }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return null
    } else {
      row = Object.create(null)
      for (const token of line.split(/\s+/)) {
        const at = token.indexOf('=')
        if (at > 0) row[token.slice(0,at)] = token.slice(at+1)
      }
      if (!Object.keys(row).length) return null
    }
    for (const [key,value] of terms) {
      if (!Object.hasOwn(row,key) || typeof row[key] === 'object' && row[key] !== null || String(row[key]) !== value) return
    }
    if (preview) {
      for (const key of Object.keys(row)) {
        if (preview.keys.includes(key)) continue
        if (!key || key.length > 128 || preview.keys.length >= 24) preview.keysTruncated = true
        else preview.keys.push(key)
      }
      return ''
    }
    const picked = Object.fromEntries(fields.filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]))
    try { return JSON.stringify(picked) } catch { return null }
  }
}

// Only the worker compiles user regexes. A pathological expression cannot
// block the plugin thread. Native single-line searches use the host's rg.
function workerSearch({args, sources}) {
  const regex = new RegExp(args.pattern, 'u' + (args.caseInsensitive ? 'i' : '') + (args.multiline ? 'gm' : ''))
  const preview = args.outputMode === 'keys' ? {keys:[], keysTruncated:false} : undefined
  const matches = [], project = args.logFormat && logProjector(args, preview)
  let cost = 0, invalidRows = 0
  for (const {path, text} of sources) {
    let lineNumber = 1, cursor = 0
    const results = args.multiline ? text.matchAll(regex) : text.matchAll(/[^\n]*(?:\n|$)/g)
    for (const hit of results) {
      if (args.multiline) {
        for (; cursor < hit.index; cursor++) if (text[cursor] === '\n') lineNumber++
      } else if (!hit[0]) break
      const raw = args.multiline ? hit[0] : hit[0].replace(/\r?\n$/, '')
      const number = args.multiline ? lineNumber : lineNumber++
      if (!args.multiline && !regex.test(raw)) continue
      const line = project ? project(raw) : raw
      if (line === null) invalidRows++
      if (line == null) continue
      if (matches.length >= 20000 || (cost += line.length + path.length) > 4 * MiB) return { matches, invalidRows, preview, truncated: true }
      matches.push({path, lineNumber:number, line})
    }
  }
  return { matches, invalidRows, preview }
}
if (workerData?.kind === 'lean-search-worker') {
  try { parentPort.postMessage(workerSearch(workerData)) }
  catch { parentPort.postMessage({ invalid: true }) }
}
async function isolated(args, io, s) {
  const sources = []
  for await (const {path, file} of texts(args, io, s)) sources.push({path, text:file.bytes.toString()})
  io.signal?.throwIfAborted()
  const worker = new Worker(new URL(import.meta.url), {execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 160},
    workerData: {kind: 'lean-search-worker', args, sources} })
  let timer, abort
  try {
    const result = await new Promise((resolve, reject) => {
      abort = () => reject(io.signal.reason)
      timer = setTimeout(() => resolve({ timeout: true, matches: [] }), 2000)
      io.signal?.addEventListener('abort', abort, {once: true})
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(Object.assign(new Error('Search worker stopped'), {code:'WORKER_STOPPED'})))
    })
    if (result.invalid) fail('INVALID_PATTERN', 'Use a JavaScript regular expression for hidden, log or multiline searches')
    if (result.timeout || result.truncated) stop(s, result.timeout ? 'time' : 'scan-budget')
    if (result.invalidRows) { s.invalidRows = result.invalidRows; s.scanComplete = false }
    s.preview = result.preview
    return result.matches
  } finally {
    clearTimeout(timer)
    io.signal?.removeEventListener('abort', abort)
    await worker.terminate()
  }
}

async function native(args, io, s) {
  const pattern = (args.caseInsensitive ? '(?i)' : '') + args.pattern
  const include = args.glob?.length === 1 && !args.glob[0].includes('/') ? args.glob[0] : undefined
  const result = await io.native('grep', {pattern, path: s.absolute, ...(include ? { include } : {})})
  if (!Array.isArray(result?.matches)) fail('NATIVE_ERROR', 'Expected grep matches')
  if (result.truncated) stop(s, 'scan-budget')
  const accepted = new Map(), matches = []
  for (const row of result.matches) {
    io.signal?.throwIfAborted()
    const abs = resolve(io.cwd, row.path)
    if (!accepted.has(abs)) {
      const local = relative(s.absolute, abs)
      const segments = local.split(sep)
      const allowed = !isAbsolute(local) && segments[0] !== '..' &&
        !segments.some((part, i) => excluded(part, args, i + 1 < segments.length)) &&
        s.accepts(slash(local || parse(abs).base))
      accepted.set(abs, allowed)
      if (!allowed) skip(s, 'excluded')
      else s.scannedFiles++
    }
    if (!accepted.get(abs)) continue
    if (matches.length >= 50000) { stop(s, 'scan-budget'); break }
    matches.push({ ...row, path: slash(relative(io.cwd,abs)) })
  }
  return matches
}

function preview(text) {
  if (text.length <= 2048) return {text}
  const head = text.slice(0,2048).replace(/[\uD800-\uDBFF]$/, '')
  const bytesTotal = Buffer.byteLength(text)
  return { text:head, truncatedInLine:true, bytesTotal, bytesOmitted:bytesTotal-Buffer.byteLength(head) }
}
// The projector serializes a missing selection as '{}'. Check every observed
// match, including rows beyond the page. A real "line" key is valid.
function logFeedback(args, rows, {preview,scanComplete}) {
  if (args.outputMode === 'keys') {
    if (preview?.keysTruncated) preview.nextAction = 'Narrow the query to inspect up to 24 keys of 1–128 characters.'
    return preview ?? {keys:[]}
  }
  if ((args.outputMode ?? 'content') !== 'content' || !rows.length) return
  if (rows.every(r => r.line === '{}')) return {logHint:'empty-fields',
    nextAction:'已匹配的行中未找到所选字段。物理行号在 items[].line。用 outputMode="keys" 代替 fields 查看键名，再按 data.keys 重选。'}
  if (!args.where?.length && rows.length > 100 && !args.offset && !args.continuation) return {logHint:'wide-query',
    nextAction:'结果较多，优先加 where:["key=value"] 筛选。'+(scanComplete ? '需要全量时用原参数和 continuation 续页。' : '扫描未完成，请核对遗漏和解析失败。')}
}

async function grep(args, io, s) {
  check(typeof args.pattern === 'string' && args.pattern.length && args.pattern.length <= 8192, 'Expected a nonempty regex up to 8192 characters')
  const before = args.beforeContext ?? 0, after = args.afterContext ?? 0
  range(before, 0, 32); range(after, 0, 32)
  const log = args.logFormat !== undefined
  const keysOnly = args.outputMode === 'keys'
  if (log || keysOnly || args.fields !== undefined || args.where !== undefined) {
    const {fields, where = []} = args
    check(['jsonl','kv','auto'].includes(args.logFormat) && !args.multiline && !before && !after &&
      args.lineNumbers !== false && args.outputMode !== 'definitions', 'Log fields require jsonl, kv or auto, one physical line, no context')
    if (keysOnly) check(fields === undefined, 'Omit fields for outputMode="keys"')
    else check(Array.isArray(fields) && fields.length && fields.length<=24 &&
      fields.every(k=>typeof k==='string' && k.length && k.length<=128),
      'Select 1–24 top-level fields. Check the tool description for key discovery.')
    check(Array.isArray(where) && where.length<=16 && where.every(t=>typeof t==='string' &&
      t.length<=1024 && t.indexOf('=')>0), 'Use up to 16 key=value filters')
  }
  const fallback = log || args.multiline || args.includeHidden
  const rows = await (fallback ? isolated : native)(args, io, s)
  rows.sort((a,b) => cmp(a,b) || a.lineNumber-b.lineNumber)
  const mode = args.outputMode ?? 'content', items = [], counts = new Map()
  let matches = 0, previous, context, bytes = 0
  for (const {path, lineNumber: line, line: text} of rows) {
    const kind = mode === 'definitions' ? /^\s*(?:(?:export|default|public|async|private|static|pub)\s+)*(class|function|const|let|var|interface|type|enum|def|fn|struct|trait|func)\s+/.exec(text)?.[1] : undefined
    if (mode === 'definitions' && !kind) continue
    if (args.exactTotal === false && !args.continuation && mode !== 'summary' &&
      (args.offset ?? 0)+(args.limit ?? 100) <= items.length) { stop(s,'row-limit'); break }
    matches++
    counts.set(path, (counts.get(path) ?? 0) + 1)
    if (keysOnly || ['count','files_with_matches','summary'].includes(mode)) continue
    const output = log && text.length <= 2048 ? {fields:JSON.parse(text)} : preview(text)
    const item = {path, ...(args.lineNumbers === false ? {} : {line}), ...output, ...(kind ? {kind} : {})}
    if (before || after) {
      if (previous !== path) {
        previous = path
        context = undefined
        try {
          const file = await io.snapshot(path)
          if (!file || file.bytes.length > 4 * MiB || !isUtf8(file.bytes)) throw new Error()
          const source = file.bytes.toString()
          context = source.split(/\r?\n/, 100001)
          if (source.endsWith('\n') && context.at(-1) === '') context.pop()
        } catch { io.signal?.throwIfAborted(); skip(s, 'context', true) }
      }
      if (context && line <= context.length) {
        const clip = t => {
          if (t.length <= 300) return t
          item.contextTruncated = true
          return t.slice(0,300).replace(/[\uD800-\uDBFF]$/, '')
        }
        if (before) item.before = context.slice(Math.max(0,line-1-before),line-1).map(clip)
        if (after) {
          const end = line + (args.multiline ? text.split('\n').length-1 : 0)
          if (context.length === 100001 && end+after > context.length) item.contextTruncated = true
          item.after = context.slice(end,end+after).map(clip)
        }
      } else s.scanComplete = false
    }
    if ((bytes += size(item)) > 8 * MiB) { stop(s,'scan-budget'); break }
    items.push(item)
  }
  if (mode === 'count' || mode === 'files_with_matches') {
    for (const [path,count] of counts) items.push(mode === 'count' ? {path,count} : {path})
  }
  return page(args,s,items,{ matches, files:counts.size, scope:fallback ? 'bounded-walk' : 'native-rg',
    ...(log ? {invalidRows:s.invalidRows ?? 0, ...logFeedback(args,rows,s)} : {}),
    ...(fallback ? {} : {scannedFilesBasis:'observed matching files'}) },rows)
}

async function replace(args, io, s) {
  const { pattern, replacement, maxReplacements = 100, dryRun = false } = args
  range(maxReplacements, 1, 100000)
  check(typeof pattern === 'string' && pattern && typeof replacement === 'string' &&
    [pattern,replacement].every(t => !t.includes('\0') && Buffer.from(t).toString() === t), 'Expected UTF-8 literals')
  const plan = [], items = []
  s.skippedPaths = []
  let matches = 0, changed = 0, failed = 0, budget = 0, output = 2048
  for await (const {path,file} of texts(args, io, s, true)) {
    const text = file.bytes.toString()
    let count = 0
    for (let i = text.indexOf(pattern); i >= 0; i = text.indexOf(pattern,i + pattern.length)) {
      if (++matches > maxReplacements) fail('REPLACEMENT_LIMIT', 'Narrow the search or increase maxReplacements')
      count++
    }
    if (!count) continue
    const bytesAfter = file.bytes.length + count * (Buffer.byteLength(replacement)-Buffer.byteLength(pattern))
    if (bytesAfter > 16 * MiB || (budget += bytesAfter) > 32 * MiB) fail('FILE_TOO_LARGE', 'Replacement output exceeds limit')
    const content = text.replaceAll(pattern, () => replacement)
    const receipt = {path, revision: revision(file.bytes), revisionAfter: revision(content),
      bytesAfter, matches:count, status:dryRun ? 'planned' : 'pending'}
    if ((output += size(receipt)+2) > pageBytes) fail('REPLACEMENT_LIMIT', 'Narrow the set of modified files')
    items.push(receipt)
    plan.push({path,content,version:file.version,receipt})
  }
  if (s.truncatedBy !== 'none') fail('SCAN_LIMIT', 'Scan budget exceeded before writing. Narrow the search.')
  if (!dryRun && pattern !== replacement) {
    for (const {path,content,version,receipt} of plan) {
      try {
        io.signal?.throwIfAborted()
        await io.update(path,content,version)
        receipt.status = 'completed'
        changed += receipt.matches
      } catch (error) {
        receipt.status = 'error'
        receipt.error = {code:error.code ?? 'WRITE_FAILED'}
        failed++
        break
      }
    }
  } else if (!dryRun) for (const item of items) item.status = 'completed'
  const complete = !failed && s.scanComplete
  return { status: complete ? 'completed' : 'partial', data: {items, files:items.length, matches, changed, failed, dryRun,
    complete, truncated:!complete, skippedFiles:s.skippedFiles, skippedPaths:s.skippedPaths, skipReasons:s.skipReasons} }
}

// One-file shortcut. Keep parsing, coverage and query-bound cursors in grep.
async function logs({path, fields, ...options}, io, s) {
  check(path && s.info?.type === 'file', 'Specify a single log file in path')
  const logFormat = /\.(?:ndjson|jsonl)$/i.test(path) ? 'jsonl' : 'auto'
  const select = fields === undefined ? {outputMode:'keys'} : {fields}
  const result = await grep({...options, path, pattern:'.', logFormat, ...select}, io, s)
  const {data} = result
  if (data.logHint === 'empty-fields') data.nextAction = '行号在 items[].line。省略 fields 查看 data.keys，再按实际键名选择。'
  return result
}

export const searchTools = {
  logs: tool('筛选单个 JSONL、NDJSON 或 key=value 日志。只传 path 查看 data.keys，指定 fields 返回 data.items[].line 和 fields。',
    {path:string('日志文件路径。'),
      where:{type:'array',items:string('key=value'),description:'最多 16 个顶层等值条件，须同时满足。'},
      fields:{type:'array',items:string('业务键'),description:'1–24 个顶层键。物理行号自动返回。'},
      offset:paging.offset, limit:paging.limit, continuation:paging.continuation},logs,['path']),
  glob: tool('List files, directories or both without following links. Check scanComplete and pageComplete.',
    { path, pattern:glob, kind:choice('file','directory','all'), outputMode:choice('paths','details'),
      sort:choice('path','modified'), ...paging },list),
  grep: tool('Find text with host ripgrep. Multiline, log or hidden searches use bounded JavaScript regex. Definitions are heuristic.',
    { path, pattern:string('One regex.'), glob, outputMode:choice('files_with_matches','content','count','summary','definitions','keys'),
      logFormat:choice('jsonl','kv','auto'),
      fields:{type:'array',items:string('Top-level key'),description:'Log keys only. items[].line is automatic. Omit fields for outputMode="keys" to see data.keys without values.'},
      where:{type:'array',items:string('key=value'),description:'Log mode only. Exact AND after regex. kv uses whitespace-separated key=value tokens.'},
      caseInsensitive:flag('Ignore case.'), lineNumbers:flag('Include line numbers, default true.'),
      beforeContext:integer('0–32 lines.'), afterContext:integer('0–32 lines.'), multiline:flag('Match across lines.'),
      exactTotal:flag('Full totals when possible, default true.'), ...paging },grep),
  replace: tool('Replace literals across UTF-8 files. Preview first. Changes are conditional per file, not transactional.',
    {path, pattern:string('Non-empty literal.'), replacement:string('Literal text. Empty deletes matches.'), glob,
      maxReplacements:integer('1–100000, default 100.'), dryRun:flag('Preview only, default false.')},replace,['pattern','replacement']),
}
