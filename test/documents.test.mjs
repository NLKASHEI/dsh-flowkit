import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { documentTools } from '../src/documents.mjs'

const io = bytes => ({ bytes: async () => Buffer.from(bytes) })
const csv = (text, args = {}) => documentTools.read_table.run({ path: 'a.csv', ...args }, io(text))
const pdf = (bytes, args = {}) => documentTools.read_pdf.run({ path: 'a.pdf', ...args }, io(bytes))

test('document readers validate their contracts and propagate host refusal', async () => {
  for (const tool of Object.values(documentTools)) {
    assert.equal(tool.parameters.additionalProperties, false)
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"(maximum|minimum|default|minLength|maxLength)":/)
    const host = { bytes() { throw Object.assign(new Error('blocked'), { code: 'DENIED' }) } }
    assert.equal((await tool.run({ path: 'a', offset: 0 }, host)).error.code, 'INVALID_ARGUMENT')
    assert.equal((await tool.run({ path: 'a', url: 'other' }, host)).error.code, 'INVALID_ARGUMENT')
    assert.equal((await tool.run({ path: 'a' }, host)).error.code, 'DENIED')
  }
})

test('serialized table pages account for headers, row metadata and CR-only input', async () => {
  const source = 'a'.repeat(60000) + '\r' + ('x'.repeat(1700) + '\r').repeat(80)
  const result = await csv(source)
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 96 * 1024)
  const next = await csv(source, { offset: result.data.nextOffset })
  assert.equal(next.data.items[0].row, result.data.items.length + 1)
  assert.equal(next.data.items[0].lineStart, result.data.items.length + 2)
  assert.match(next.data.revision, /^[0-9a-f]{64}$/)
})

test('CSV preserves quotes, strings, multiline ranges, duplicate columns and revisions', async () => {
  const input = '\ufeffa,a,\r\n001,"x,\r\n""y""",=A1\r\n2,,\r\n'
  const { data, status } = await csv(input, { limit: 1 })
  assert.equal(status, 'partial')
  assert.deepEqual(data.columns, ['a', 'a', ''])
  assert.deepEqual(data.items, [{ row: 1, cells: ['001', 'x,\r\n"y"', '=A1'], lineStart: 2, lineEnd: 3 }])
  assert.equal(data.scanComplete, true)
  assert.equal(data.pageComplete, true)
  assert.equal(data.total, 2)
  const last = await csv(input, { offset: data.nextOffset })
  assert.equal(last.status, 'completed')
  assert.equal(last.data.revision, data.revision)
  assert.deepEqual(last.data.items, [{ row: 2, cells: ['2', '', ''], lineStart: 4, lineEnd: 4 }])
})

test('TSV supports strict UTF-16 decoding with a BOM and no header', async () => {
  const bytes = Buffer.from('\ufeff甲\t乙\n', 'utf16le').swap16()
  const tsv = await csv(bytes, { path: 'sample.TSV', encoding: 'utf-16be', header: false })
  assert.equal(tsv.data.format, 'tsv')
  assert.deepEqual(tsv.data.items[0].cells, ['甲', '乙'])
  assert.equal((await csv(bytes)).error.code, 'INVALID_ENCODING')
  assert.equal((await csv([0xc1, 0x80])).error.code, 'INVALID_ENCODING')
})

test('malformed CSV keeps only completed rows, no unverified revision', async () => {
  const result = await csv('a,b\n1,2\n3,"unfinished\n')
  assert.equal(result.status, 'partial')
  assert.equal(result.error.code, 'INVALID_TABLE')
  assert.equal(result.data.items.length, 1)
  assert.equal(result.data.scanComplete, false)
  assert.equal(result.data.revision, undefined)
  assert.equal(result.data.total, undefined)
  assert.equal((await csv('a'.repeat(1048577))).error.code, 'RECORD_LIMIT')
  assert.equal((await csv(','.repeat(1024))).error.code, 'COLUMN_LIMIT')
})

test('large row is returned alone with a usable nextOffset', async () => {
  const t = 'a\n' + 'A'.repeat(100000) + '\nsecond\n'
  const result = await csv(t)
  assert.equal(result.data.items.length, 1)
  assert.equal(result.data.pageComplete, false)
  assert.equal(result.data.nextOffset, 2)
  assert.equal((await csv(t, { offset: 2 })).data.items[0].cells[0], 'second')
})

const require = process.env.DSH_TEST_HOST
  ? createRequire(resolve(process.env.DSH_TEST_HOST, 'package.json'))
  : createRequire(import.meta.url)
let zipSync, saxes
try {
  ;({ zipSync } = require('fflate'))
  saxes = require('saxes')
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' || process.env.DSH_TEST_HOST) throw error
}

function word(body, level = 0) {
  const doc = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + body + '</w:body></w:document>'
  return zipSync({
    'word/document.xml': Buffer.from(doc),
    'word/header1.xml': Buffer.from('Excluded'),
  }, { level })
}

const docx = bytes => documentTools.read_docx.run({ path: 'a.docx' }, {
  ...io(bytes), library: async name => { assert.equal(name, 'saxes'); return saxes },
})
test('DOCX rejects unsupported and truncated input', async () => {
  assert.equal((await docx('legacy .doc')).error.code, 'INVALID_DOCX')
})

test('DOCX handles stored/deflated parts, XML namespaces, nested runs and table positions',
  { skip: !saxes && 'Set DSH_TEST_HOST to the DSH resources/app directory.' }, async () => {
    const content = '<w:p><w:r><w:t>你&amp;我</w:t><w:tab/><w:t>1</w:t><w:br/></w:r></w:p>'
      + '<w:tbl><w:tr><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    for (const level of [0, 6]) {
      const result = await docx(word(content, level))
      assert.equal(result.status, 'completed')
      assert.deepEqual(result.data.items, [
        { type: 'paragraph', text: '你&我\t1\n', block: 1 },
        { type: 'paragraph', text: '', block: 2, table: 1, row: 1, cell: 1 },
        { type: 'paragraph', text: '2', block: 3, table: 1, row: 1, cell: 2 },
      ])
    }
    assert.equal((await docx(word('<w:p>'))).status, 'error')
    assert.equal((await docx(word('x'.repeat(8 * 1024 * 1024), 6))).error.code, 'XML_TOO_LARGE')
    const archive = Buffer.from(word(content))
    archive[archive.indexOf('<w:body>')] ^= 1
    assert.equal((await docx(archive)).error.code, 'INVALID_DOCX')
  })

// Tiny generated PDF containing only standard font text, one stream per page.
function makePdf(labels) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + labels.length + ' /Kids [' + labels.map((_, i) => (4 + i * 2) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [i, label] of labels.entries()) {
    const content = 'BT /F 12 Tf 10 20 Td (' + label + ') Tj ET\n'
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 120] /Resources << /Font << /F 3 0 R >> >> /Contents ' + (5 + i * 2) + ' 0 R >>',
      '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream')
  }
  let text = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  for (const [i, object] of objects.entries()) {
    offsets.push(String(text.length).padStart(10, '0') + ' 00000 n ')
    text += (i + 1) + ' 0 obj\n' + object + '\nendobj\n'
  }
  return Buffer.from(text + 'xref\n0 ' + offsets.length + '\n' + offsets.join('\n')
    + '\ntrailer\n<< /Root 1 0 R /Size ' + offsets.length + ' >>\nstartxref\n' + text.length + '\n%%EOF\n')
}

test('PDF.js worker extracts page runs offline and honors paging', async () => {
  const globalMatrix = globalThis.DOMMatrix
  const bytes = makePdf(['Hello', 'World'])
  const first = await pdf(bytes, { limit: 1 })
  assert.equal(first.status, 'partial', JSON.stringify(first.error))
  assert.equal(first.data.total, 2)
  assert.deepEqual(first.data.items, [{ page: 1, text: 'Hello', runs: ['Hello'] }])
  const last = await pdf(bytes, { offset: first.data.nextOffset })
  assert.equal(last.status, 'completed')
  assert.equal(last.data.items[0].text, 'World')
  assert.equal(last.data.revision, first.data.revision)
  assert.equal(globalThis.DOMMatrix, globalMatrix)
})

test('PDF rejects invalid input and enforces bounded scanning', async () => {
  assert.equal((await pdf('%PDF-1.7\nbad')).error.code, 'INVALID_PDF')
  assert.equal((await pdf('text')).error.code, 'INVALID_PDF')
  const many = await pdf(makePdf(Array.from({ length: 33 }, () => 'x')), { limit: 32 })
  assert.equal(many.status, 'partial')
  assert.equal(many.error.code, 'PAGE_LIMIT')
  assert.equal(many.data.nextOffset, undefined)
  assert.equal(many.data.total, undefined)
  assert.equal(many.data.items.length, 32)
})
