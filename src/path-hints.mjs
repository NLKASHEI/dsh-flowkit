import { createHash } from 'node:crypto'
import { posix } from 'node:path'

const readers = new Set(['read','read_image','grep','glob','ops_grep','ops_glob','ops_inspect_local_file',
  'ops_read_files','ops_read_pdf','ops_read_docx','ops_read_table'])
const digest = text => createHash('sha256').update(text).digest('base64url')

function keys(path) {
  if (typeof path !== 'string' || !path || path.length > 4096) return
  const windows = /^[a-z]:[\\/]|\\/.test(path) || (process.platform === 'win32' && !path.startsWith('/'))
  const normalized = posix.normalize(windows ? path.replaceAll('\\','/').toLowerCase() : path)
  return [digest(normalized), digest(posix.basename(normalized))]
}

function missing(error) {
  const {code,message} = error ?? {}
  const text = typeof message === 'string' ? message.slice(-4096) : ''
  if (/DENIED|RESTRICTED|EACCES|EPERM|INVALID_PATTERN/.test(code) ||
      /\bspawn .*\bENOENT\b|pattern rejected by ripgrep/i.test(text)) return false
  if (code === 'ENOENT' || code === 'NOT_FOUND') return true
  // The host may strip error codes, and FS_NOT_FOUND also covers bad offsets.
  if (/^cannot read ".*": not found$/i.test(text)) return true
  if (/^offset \d+ is out of range/i.test(text)) return false
  return /\bENOENT\b|\bos error 2\b|no such file or directory|系统找不到指定的(?:文件|路径)/i.test(text)
}

// Turn-local fingerprints only. Never quote paths, errors or match text in model context.
export function pathHints() {
  const found = new Map(), pending = new Map()
  let sent = 0
  function record(path, failed) {
    const pair = keys(path)
    if (!pair) return
    const [key,name] = pair
    if (failed) {
      if (pending.size < 64) pending.set(key,name)
    } else {
      pending.delete(key)
      if (found.size >= 256 && !found.has(name)) found.delete(found.keys().next().value)
      found.set(name,key)
    }
  }
  function observe(exec,result) {
    if (!readers.has(exec?.name) || !result) return
    const value = result.value
    const ops = exec.name.startsWith('ops_')
    const failed = result.isError || (ops && value?.status === 'error')
    if (sent === 2 && !failed) return
    const args = Object.getOwnPropertyDescriptor(exec,'arguments')?.value
    const path = args?.file_path ?? args?.path
    if (failed) {
      if (!path || !missing(result.isError ? result.error : value.error)) return
      if (sent < 2) record(path,true)
      return true
    }
    if (!value || (ops && !['completed','partial'].includes(value.status))) return
    const data = ops ? value.data : value
    // A successful grep can have zero matches and only identify its target in the request.
    if (path) record(path,false)
    if (data?.path && data.path !== path) record(data.path,false)
    const rows = ops ? ['ops_glob','ops_grep','ops_read_files'].includes(exec.name) && data?.items
      : exec.name === 'glob' ? value.paths : value.matches
    if (!Array.isArray(rows)) return
    for (const row of rows.slice(0,256)) {
      const item = typeof row === 'string' ? row : row?.path
      if (!row?.error || missing(row.error)) record(item,!!row?.error)
    }
  }
  function take() {
    if (!pending.size) return ''
    let sameName = false
    for (const [key,name] of pending) {
      if (found.has(name) && found.get(name) !== key) sameName = true
    }
    pending.clear()
    if (!sameName && sent) return ''
    sent = sameName ? 2 : 1
    return sameName
      ? '路径未找到。本轮成功结果中有同名项，先核对其父目录和完整路径，再合并关键词查询。'
      : '路径未找到。先列父目录或按文件名定位，核实后再查，避免对猜测的路径并行重试。'
  }
  return {observe,take}
}
