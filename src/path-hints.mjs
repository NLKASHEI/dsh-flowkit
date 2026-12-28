import { hash } from 'node:crypto'
import { posix } from 'node:path'

const readers = new Set(['read','read_image','grep','glob','ops_grep','ops_logs','ops_glob','ops_inspect_local_file',
  'ops_read_files','ops_read_pdf','ops_read_docx','ops_read_table'])
const digest = text => hash('sha256',text,'base64url')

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
  if (/^(?:Error: )?cannot read ".*": not found$/i.test(text)) return true
  if (/^(?:Error: )?offset \d+ is out of range/i.test(text)) return false
  return /\bENOENT\b|\bos error 2\b|no such file or directory|系统找不到指定的(?:文件|路径)/i.test(text)
}

// Native read exposes no file version. Compare only complete, numbered lines
// returned by the host, keeping bounded fingerprints instead of source text.
function readHistory() {
  const files = new Map()
  let pending, sent = false, retained = 0
  function drop(key) {
    retained -= files.get(key)?.rows.size ?? 0
    files.delete(key)
  }
  function preview() {
    files.clear()
    retained = 0
    pending = undefined
  }
  function track(value) {
    if (sent) return
    const {offset,totalLines} = value
    const key = keys(value.path)?.[0]
    if (!key || !Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(totalLines)) return
    const lines = Object.getOwnPropertyDescriptor(value,'lines')?.value
    if (pending?.key === key) pending = undefined
    if (!Array.isArray(lines) || !lines.length || lines.length > 2000 || offset+lines.length-1 > totalLines ||
        lines.some((r,i)=>r?.number !== offset+i || typeof r.text !== 'string' ||
          /\(line truncated to \d+ chars\)$/.test(r.text))) {
      drop(key)
      return
    }
    const hashes = lines.map(row=>digest(row.text))
    const revision = typeof value.revision === 'string' ? digest(value.revision) : undefined
    let file = files.get(key)
    drop(key)
    if (!file || file.totalLines !== totalLines || file.revision !== revision ||
        hashes.some((hash,i)=>file.rows.has(offset+i) && file.rows.get(offset+i) !== hash)) {
      file = {totalLines,revision,lastSize:0,rows:new Map()}
    }
    // Any new line is progress. Narrow follow-up checks aren't redundant either.
    if (hashes.length >= file.lastSize * 0.8 && hashes.every((_,i)=>file.rows.has(offset+i))) {
      let next = offset+hashes.length
      while (file.rows.has(next)) next++
      pending = {key,next:next<=totalLines ? next : null}
    }
    if (file.rows.size+hashes.length > 4096) file.rows.clear()
    hashes.forEach((hash,i)=>file.rows.set(offset+i,hash))
    file.lastSize = hashes.length
    files.set(key,file)
    retained += file.rows.size
    while (files.size > 32 || retained > 32768) drop(files.keys().next().value)
  }
  function takeRepeat() {
    if (!pending) return ''
    const {next} = pending
    sent = true
    preview()
    return '同一文件这段已读，返回内容相同。' + (next
      ? '若需后文，从 offset='+next+' 继续，避免重复读取开头。'
      : '可复用已有结果，需要核验时再定向回读。')
  }
  return {track,preview,takeRepeat}
}

const invalidate = new Set(['write','edit','apply_patch','pwsh','bash','ops_bash','ops_edit_file',
  'ops_write_file','ops_move','ops_copy','ops_remove','ops_replace','ops_batch','ops_stat'])

// Turn-local fingerprints only. Never quote paths, errors or match text in model context.
export function pathHints() {
  const found = new Map(), pending = new Map()
  const {track,preview,takeRepeat} = readHistory()
  let sent = 0, cwd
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
    if (typeof exec?.name !== 'string' || !result) return
    const value = result.value
    const ops = exec.name.startsWith('ops_')
    const failed = result.isError || (ops && value?.status === 'error')
    if (failed || invalidate.has(exec.name) || (ops && ['rejected','unknown','conflict'].includes(value?.status))) preview()
    if (!failed && exec.name === 'working_directory') {
      const next = keys(value?.cwd)?.[0]
      if (next && ((cwd && next !== cwd) || Object.getOwnPropertyDescriptor(exec,'arguments')?.value?.cd)) {
        preview()
        found.clear()
        pending.clear()
      }
      cwd = next
    }
    if (!readers.has(exec.name)) return
    if (!failed && exec.name === 'read' && value) track(value)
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
    const rows = ops ? ['ops_glob','ops_grep','ops_logs','ops_read_files'].includes(exec.name) && data?.items
      : exec.name === 'glob' ? value.paths : value.matches
    if (!Array.isArray(rows)) return
    for (const row of rows.slice(0,256)) {
      if (row?.error) preview()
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
      ? '路径未找到。本轮成功结果中有同名项，先核对工作目录及同名项的父目录，再用完整路径查询。'
      : '路径未找到。核对会话工作目录，单条命令的 workdir 不会改变它。先列父目录或按文件名定位，再用完整路径重试。'
  }
  return {observe,take,preview,takeRepeat}
}
