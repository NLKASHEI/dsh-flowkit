import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { Worker, workerData, parentPort } from 'node:worker_threads'

const MiB = 1024 * 1024
const pageBudget = 96 * 1024
const timeBudget = 30_000
const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }
const errorInfo = (e, code = 'DOCUMENT_ERROR') => ({
  code: typeof e?.code === 'string' ? e.code : code,
  message: String(e?.message ?? 'Unable to read document.').slice(0, 360),
})
const path = { type: 'string', minLength: 1, maxLength: 32767, description: 'File relative to session cwd.' }
const integer = (maximum, value) => ({ type: 'integer', minimum: 1, maximum, default: value })
const paging = { path, offset: integer(100000, 1), limit: integer(1000, 200) }

function tool(description, properties, parse, maxFile = 32 * MiB) {
  const schema = {}
  for (const [key, spec] of Object.entries(properties)) {
    const { default: fallback, minimum, maximum, minLength, maxLength, ...wire } = spec
    if (fallback !== undefined) {
      const range = maximum ? minimum + '–' + maximum + '. ' : ''
      wire.description = range + 'Default ' + fallback + '.'
    }
    schema[key] = wire
  }
  return {
    description,
    parameters: { type: 'object', properties: schema, required: ['path'], additionalProperties: false },
    async run(input, io) {
      try {
        const args = {}
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            Object.keys(input).some(key => !Object.hasOwn(properties, key))) {
          fail('INVALID_ARGUMENT', 'Provide only the declared document arguments.')
        }
        for (const [key, spec] of Object.entries(properties)) {
          const v = input[key] === undefined ? spec.default : input[key]
          if (v === undefined && key !== 'path') continue
          if ((spec.type === 'integer' ? !Number.isInteger(v) || v < 1 || v > spec.maximum : typeof v !== spec.type)
            || (spec.enum && !spec.enum.includes(v)) || (key === 'path' && (!v.trim() || v.length > spec.maxLength))) {
            fail('INVALID_ARGUMENT', 'Invalid ' + key + '.')
          }
          args[key] = v
        }
        const buf = await io.bytes(args.path)
        io.signal?.throwIfAborted()
        if (!Buffer.isBuffer(buf)) fail('READ_ERROR', 'Expected a file buffer.')
        if (buf.length > maxFile) fail('FILE_TOO_LARGE', 'File exceeds ' + maxFile / MiB + ' MiB.')
        return boundPage(await parse(args, buf, io), args)
      } catch (e) {
        return { status: 'error', error: errorInfo(e) }
      }
    },
  }
}

// Count serialized metadata (notably CSV headers and escaped paths) as well
// as item bytes. One indivisible record may exceed the normal page size.
function boundPage(result, args) {
  const data = result.data
  if (!data) return result
  let size = Buffer.byteLength(JSON.stringify(result))
  if (size > pageBudget && data.items.length > 1) {
    result.status = 'partial'
    Object.assign(data, { complete: false, pageComplete: false, truncated: true, truncatedBy: 'bytes' })
    data.nextOffset = args.offset + data.items.length
    size = Buffer.byteLength(JSON.stringify(result))
    while (size > pageBudget && data.items.length > 1) {
      size -= Buffer.byteLength(JSON.stringify(data.items.pop())) + 1
      data.nextOffset--
    }
  }
  if (size > 2 * MiB) fail('ITEM_TOO_LARGE', 'Result exceeds 2 MiB including metadata.')
  return result
}

// Limit the wire payload separately from scanning. Revisions describe the exact
// input snapshot. A truncated scan can never advertise a stable total.
function page(args, buf, countKey, metadata) {
  const items = []
  const start = Date.now()
  let count = 0, size = 0, endedBy
  return {
    count: () => count,
    add(item) {
      if (Date.now() - start > timeBudget) fail('TIMEOUT', 'Document scan exceeded 30 seconds.')
      if (count >= 100000) fail('RECORD_LIMIT', 'Document exceeds 100000 records.')
      if (count + 1 >= args.offset && !endedBy) {
        if (items.length >= args.limit) endedBy = 'limit'
        else {
          const bytes = Buffer.byteLength(JSON.stringify(item)) + 1
          if (items.length && size + bytes > pageBudget) endedBy = 'bytes'
          else {
            if (bytes > 2 * MiB) fail('ITEM_TOO_LARGE', 'A single result exceeds the 2 MiB response limit.')
            items.push(item)
            size += bytes
          }
        }
      }
      count++
    },
    finish(problem) {
      if (problem && !items.length) return { status: 'error', error: errorInfo(problem) }
      const more = !!endedBy || !!problem
      const data = {
        path: args.path, bytes: buf.length, bytesRead: buf.length, ...metadata, items,
        [countKey]: count, skipped: Math.min(count, args.offset - 1),
        scanComplete: !problem, pageComplete: items.length === args.limit || (!problem && !endedBy),
        complete: !more, truncated: more,
      }
      if (!problem) {
        data.total = count
        if (countKey === 'rowsObserved') data.rowCount = count
        data.revision = createHash('sha256').update(buf).digest('hex')
      }
      if (more) {
        data.truncatedBy = endedBy ?? problem.code ?? 'error'
        data.nextOffset = args.offset + items.length
      }
      if (problem) data.nextAction = 'Fix the reported scan error before continuing past it.'
      return { status: more ? 'partial' : 'completed', data, ...(problem && { error: errorInfo(problem) }) }
    },
  }
}

function decode(bytes, encoding) {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
      : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8' : undefined
  if (bom && encoding && encoding !== bom) fail('INVALID_ENCODING', 'File BOM conflicts with requested encoding.')
  try { return new TextDecoder(encoding ?? bom ?? 'utf-8', { fatal: true }).decode(bytes) }
  catch { fail('INVALID_ENCODING', 'Invalid text encoding or incomplete character.') }
}

function table(args, buf) {
  const format = args.format ?? (/\.tsv$/i.test(args.path) ? 'tsv' : 'csv')
  const text = decode(buf, args.encoding)
  const delim = format === 'tsv' ? '\t' : ','
  const meta = { format, encoding: args.encoding, header: args.header, columnCount: 0 }
  const out = page(args, buf, 'rowsObserved', meta)
  let i = 0, line = 1
  try {
    while (i < text.length) {
      const start = i, lineStart = line, cells = []
      for (;;) {
        if (cells.length >= 1024) fail('COLUMN_LIMIT', 'Record exceeds 1024 columns at line ' + lineStart)
        if (text[i] === '"') {
          const a = ++i
          for (;;) {
            if (i >= text.length) fail('INVALID_TABLE', 'Unclosed quote at line ' + lineStart)
            if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) line++
            if (text[i++] === '"') {
              if (text[i] !== '"') break
              i++
            }
            if (i - start > MiB) fail('RECORD_LIMIT', 'Record exceeds 1 MiB.')
          }
          cells.push(text.slice(a, i - 1).replaceAll('""', '"'))
        } else {
          const a = i
          while (i < text.length && text[i] !== delim && text[i] !== '\r' && text[i] !== '\n') {
            if (text[i] === '"') fail('INVALID_TABLE', 'Unquoted double quote at line ' + line)
            if (++i - start > MiB) fail('RECORD_LIMIT', 'Record exceeds 1 MiB.')
          }
          cells.push(text.slice(a, i))
        }
        if (text[i] !== delim) break
        i++
      }
      if (Buffer.byteLength(text.slice(start, i), args.encoding === 'utf-8' ? 'utf8' : 'utf16le') > MiB)
        fail('RECORD_LIMIT', 'Record exceeds 1 MiB.')
      if (i < text.length && text[i] !== '\r' && text[i] !== '\n')
        fail('INVALID_TABLE', 'Unexpected text after closing quote at line ' + line)
      if (args.header && !meta.columns) {
        if (Buffer.byteLength(JSON.stringify(cells)) > pageBudget) fail('HEADER_LIMIT', 'Table header exceeds 96 KiB.')
        meta.columns = cells
      } else {
        out.add({ row: out.count() + 1, cells, lineStart, lineEnd: line })
      }
      meta.columnCount = Math.max(meta.columnCount, cells.length)
      if (text[i] === '\r') {
        i++
        if (text[i] === '\n') i++
        line++
      } else if (text[i] === '\n') { line++; i++ }
    }
    if (args.header && !meta.columns) meta.columns = []
    return out.finish()
  } catch (e) { return out.finish(e) }
}

// Locate only the main Word part. Never extract archive paths or trust an
// uncompressed size as a bound on the inflater's actual output.
function wordXml(buf) {
  const bad = () => fail('INVALID_DOCX', 'Missing or invalid DOCX main part in ZIP archive.')
  const name = Buffer.from('word/document.xml')
  const floor = Math.max(0, buf.length - 65557)
  let end = buf.length - 22
  while (end >= floor && (buf.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + buf.readUInt16LE(end + 20) !== buf.length)) end--
  if (end < floor || buf.readUInt32LE(end + 4)) bad()
  const entries = buf.readUInt16LE(end + 10)
  let pos = buf.readUInt32LE(end + 16), target
  const directory = pos
  if (entries > 10000 || pos + buf.readUInt32LE(end + 12) !== end) bad()
  for (let i = 0; i < entries; i++) {
    if (pos + 46 > end || buf.readUInt32LE(pos) !== 0x02014b50) bad()
    const n = buf.readUInt16LE(pos + 28)
    if (name.equals(buf.subarray(pos + 46, pos + 46 + n))) {
      if (target !== undefined) bad()
      target = pos
    }
    pos += 46 + n + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32)
  }
  if (pos !== end || target === undefined) bad()
  const local = buf.readUInt32LE(target + 42)
  if (local + 30 > directory || buf.readUInt32LE(local) !== 0x04034b50) bad()
  const method = buf.readUInt16LE(target + 10)
  const length = buf.readUInt32LE(target + 24)
  const n = buf.readUInt16LE(local + 26)
  const start = local + 30 + n + buf.readUInt16LE(local + 28)
  const stop = start + buf.readUInt32LE(target + 20)
  if (method !== buf.readUInt16LE(local + 8) || ![0, 8].includes(method) ||
      (buf.readUInt16LE(target + 8) | buf.readUInt16LE(local + 6)) & 1 ||
      stop > directory || !name.equals(buf.subarray(local + 30, local + 30 + n))) bad()
  if (length > 8 * MiB) fail('XML_TOO_LARGE', 'Word main part exceeds 8 MiB.')
  const raw = buf.subarray(start, stop)
  let xml
  try { xml = method === 8 ? inflateRawSync(raw, { maxOutputLength: 8 * MiB }) : raw }
  catch { bad() }
  if (xml.length !== length || crc32(xml) !== buf.readUInt32LE(target + 16)) bad()
  return xml
}

// Node 20 is still supported by the plugin and has no native zlib.crc32.
function crc32(bytes) {
  const table = new Uint32Array(256)
  for (let i = 0; i < table.length; i++) {
    let v = i
    for (let j = 0; j < 8; j++) v = (v >>> 1) ^ ((v & 1) ? 0xedb88320 : 0)
    table[i] = v
  }
  let v = -1
  for (const byte of bytes) v = (v >>> 8) ^ table[(v ^ byte) & 255]
  return (v ^ -1) >>> 0
}

const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
])
async function docx(args, buf, io) {
  const xml = wordXml(buf)
  const { SaxesParser } = await io.library('saxes')
  const parser = new SaxesParser({ xmlns: true })
  const out = page(args, buf, 'blocksObserved', {
    scope: 'docx-main-body', decodedBytes: xml.length,
    excludedContent: ['layout', 'headers', 'footers', 'notes', 'comments', 'drawings', 'deleted text', 'metadata'],
  })
  let depth = 0, ignored = 0, body = false, sawBody = false, tableCount = 0, block, inText = false
  const tables = []
  parser.on('doctype', () => fail('INVALID_DOCX', 'Document type declarations are not supported.'))
  parser.on('opentag', tag => {
    if (++depth > 256) fail('INVALID_DOCX', 'XML nesting exceeds limit.')
    const type = wordNamespaces.has(tag.uri) ? tag.local : ''
    if (depth === 1 && type !== 'document') fail('INVALID_DOCX', 'Expected a Word document.')
    if (ignored) return
    if (type === 'body' && depth === 2) {
      if (sawBody) fail('INVALID_DOCX', 'Duplicate document body.')
      sawBody = body = true
      return
    }
    if (!body) return
    if (['drawing', 'pict', 'del', 'moveFrom', 'object', 'txbxContent'].includes(type)) { ignored = depth; return }
    const table = tables.at(-1)
    if (type === 'tbl') tables.push({ table: ++tableCount, row: 0, cell: 0 })
    if (type === 'tr' && table) { table.row++; table.cell = 0 }
    if (type === 'tc' && table) table.cell++
    if (type === 'p') {
      if (block) fail('INVALID_DOCX', 'Unexpected nested paragraph.')
      block = { block: out.count() + 1, type: 'paragraph', text: '', ...table }
    }
    if (block && type === 't') inText = true
    if (block && type === 'tab') block.text += '\t'
    if (block && (type === 'br' || type === 'cr')) block.text += '\n'
  })
  const append = s => {
    if (!ignored && inText && block) block.text += s
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', tag => {
    if (depth-- === ignored) { ignored = 0; return }
    if (ignored || !body || !wordNamespaces.has(tag.uri)) return
    if (tag.local === 't') inText = false
    if (tag.local === 'p' && block) {
      if (Buffer.byteLength(block.text) > MiB) fail('RECORD_LIMIT', 'Word paragraph exceeds 1 MiB.')
      out.add(block)
      block = undefined
    }
    if (tag.local === 'tbl') tables.pop()
    if (tag.local === 'body') body = false
  })
  try {
    parser.write(decode(xml)).close()
    if (!sawBody) fail('INVALID_DOCX', 'No Word document body.')
    return out.finish()
  } catch (e) {
    // A SAX reader may synthesize close tags while recovering malformed
    // markup. Do not present such paragraphs as safely extracted content.
    if (!e.code) fail('INVALID_DOCX', 'Malformed main document XML.')
    return out.finish(e)
  }
}

// PDF.js runs outside the host's event loop. The worker receives only an
// owned snapshot; no file path, host callback, environment or network access.
async function parsePdf(args, buf) {
  globalThis.fetch = () => { throw new Error('External resources are disabled.') }
  const { getDocument } = await import('../vendor/unpdf/pdfjs.mjs')
  const out = page(args, buf, 'pagesObserved', {
    scope: 'pdf-text-layer', excludedContent: ['images', 'OCR', 'annotations', 'forms', 'metadata', 'visual layout'],
  })
  const task = getDocument({
    data: Uint8Array.from(buf), verbosity: 0, useWorkerFetch: false, useSystemFonts: false,
    disableFontFace: true, disableAutoFetch: true, disableRange: true, disableStream: true,
    isEvalSupported: false, isOffscreenCanvasSupported: false, useWasm: false, enableXfa: false,
    maxImageSize: 0, stopAtErrors: true,
  })
  try {
    const pdf = await task.promise
    let bytes = 0
    for (let i = 1; i <= Math.min(pdf.numPages, 32); i++) {
      const pdfPage = await pdf.getPage(i)
      const content = await pdfPage.getTextContent()
      const runs = []
      let text = '', pageSize = 0
      for (const chunk of content.items) {
        if (typeof chunk.str !== 'string') continue
        const length = Buffer.byteLength(chunk.str) + Number(chunk.hasEOL)
        pageSize += length
        bytes += length
        if (pageSize > MiB || bytes > 16 * MiB || runs.length >= 50000)
          fail('TEXT_LIMIT', 'PDF text layer exceeds extraction bounds.')
        runs.push(chunk.str)
        text += chunk.str + (chunk.hasEOL ? '\n' : '')
      }
      out.add({ page: i, text, runs })
      pdfPage.cleanup()
    }
    if (pdf.numPages > 32) fail('PAGE_LIMIT', 'Only the first 32 PDF pages can be scanned.')
    return out.finish()
  } catch (e) {
    if (e.name === 'PasswordException') return out.finish({ code: 'PASSWORD_REQUIRED', message: 'Encrypted PDF requires a password.' })
    return out.finish(typeof e.code === 'string' ? e : { code: 'INVALID_PDF', message: 'Unreadable or unsupported PDF page.' })
  } finally { await task.destroy() }
}

if (parentPort && workerData?.task === 'dsh-prompt-lean/pdf') {
  try {
    parentPort.postMessage(await parsePdf(workerData.args, Buffer.from(workerData.buffer)))
  } catch (e) {
    parentPort.postMessage({ status: 'error', error: errorInfo(e, 'INVALID_PDF') })
  }
}

async function readPdf(args, buf, io) {
  if (buf.subarray(0, 1024).indexOf('%PDF-') < 0) fail('INVALID_PDF', 'No PDF header was found.')
  const buffer = Uint8Array.from(buf).buffer
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task: 'dsh-prompt-lean/pdf', buffer, args: { limit: args.limit, offset: args.offset } },
    transferList: [buffer], env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 },
  })
  let timer, cancel
  try {
    const result = await new Promise((resolve, reject) => {
      cancel = () => reject(Object.assign(new Error('PDF scan cancelled.'), { code: 'ABORTED' }))
      io.signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => reject(Object.assign(new Error('PDF scan timed out.'), { code: 'TIMEOUT' })), timeBudget)
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('PDF reader stopped unexpectedly.')))
    })
    if (result.data) {
      result.data.path = args.path
      if (result.data.nextOffset > 32) delete result.data.nextOffset
    }
    return result
  } finally {
    io.signal?.removeEventListener('abort', cancel)
    clearTimeout(timer)
    await worker.terminate()
  }
}

export const documentTools = {
  read_table: tool('Read CSV/TSV string cells with physical line ranges. Offset is a 1-based data row after the optional header. Follow nextOffset for more.', {
    ...paging,
    format: { type: 'string', enum: ['csv', 'tsv'], description: 'Defaults to TSV for .tsv, CSV otherwise.' },
    encoding: { type: 'string', enum: ['utf-8', 'utf-16le', 'utf-16be'], default: 'utf-8' },
    header: { type: 'boolean', default: true },
  }, table),
  read_docx: tool('Read DOCX main-body paragraphs with table coordinates. Offset is a 1-based paragraph. Follow nextOffset for more.', paging, docx),
  read_pdf: tool('Read the PDF text layer and runs from the first 32 pages, without OCR. Offset is a 1-based page. Follow nextOffset for more.', {
    path, offset: integer(32, 1), limit: integer(32, 10),
  }, readPdf, 16 * MiB),
}
