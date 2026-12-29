import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const limit = 4 * 1024 * 1024
const windows = process.platform === 'win32'
const equal = (a, b) => a === b || (a !== null && b !== null && a.equals(b))
const conflict = file => new Error('文件已变化，停止恢复：' + path.basename(file))
const explain = err => err.code
  ? new Error('文件操作失败（' + err.code + '）：' + path.basename(err.path ?? ''), { cause: err })
  : err

function target(root, file) {
  for (const name of [root, file]) {
    if (typeof name !== 'string' || !path.isAbsolute(name) || name.includes('\0')
      || (windows && !/^[a-z]:[\\/]/i.test(name))) throw new Error('需要本地绝对路径')
    for (const part of name.slice(path.parse(name).root.length).split(windows ? /[\\/]/ : '/')) {
      if (part === '..' || /^\.git$/i.test(part)) throw new Error('禁止回退上级目录或 .git')
      if (windows && (/[<>:"|?*]|[. ]$/.test(part)
        || /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|git~\d+)(?:\.|$)/i.test(part))) {
        throw new Error('不安全的 Windows 路径')
      }
    }
  }
  const rel = path.relative(root, file)
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') throw new Error('文件不在工作区内')
  if (file.endsWith('/') || file.endsWith(path.sep)) throw new Error('需要文件路径')
  return path.resolve(root, rel)
}

function checkSize(size) {
  if (size > limit) throw new Error('无法恢复超过 4 MiB 的文件')
}

// Inspect each component, including junctions pointing back inside the workspace.
async function parents(root, file, required) {
  let dir = path.resolve(root)
  const parts = path.relative(root, file).split(path.sep)
  for (const part of parts) {
    const stat = await fs.lstat(dir).catch(err => {
      if (err.code !== 'ENOENT' || dir === path.resolve(root) || required) throw err
    })
    if (!stat) return false
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('路径包含链接或无效目录')
    dir = path.join(dir, part)
  }
  const parent = path.dirname(file)
  if (path.relative(parent, await fs.realpath(parent))) throw new Error('目录包含链接或别名')
  return true
}

async function read(root, file, requireParent = false) {
  if (!await parents(root, file, requireParent)) return { data: null }
  const stat = await fs.lstat(file, { bigint: true }).catch(err => {
    if (err.code !== 'ENOENT') throw err
  })
  if (!stat) return { data: null }
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('仅支持无链接的普通文件')
  checkSize(stat.size)
  if (path.relative(file, await fs.realpath(file))) throw new Error('文件包含链接或别名')
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
  const handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const verify = async () => {
      const now = await handle.stat({ bigint: true })
      if (['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs', 'nlink'].some(k => stat[k] !== now[k])) throw conflict(file)
    }
    await verify()
    const data = Buffer.alloc(Number(stat.size))
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset)
      if (!bytesRead) throw conflict(file)
      offset += bytesRead
    }
    await verify()
    return { data, mode: Number(stat.mode) & 0o777 }
  } finally {
    await handle.close()
  }
}

export async function capture(root, absolute) {
  try {
    return (await read(root, target(root, absolute))).data
  } catch (err) { throw explain(err) }
}

async function check(root, file, expected) {
  const { data, mode } = await read(root, file, true)
  if (!equal(data, expected)) throw conflict(file)
  return mode
}

// Use the same guarded write for compensation. Never overwrite a new arrival
// when restoring a deleted file. All staging stays on the destination volume.
async function apply(root, item, done, guard) {
  const { file, before, after, mode } = item
  if (before === null) {
    await check(root, file, after)
    guard?.()
    await fs.unlink(file)
    done?.push(item)
    return
  }
  const temp = path.join(path.dirname(file), '.flowkit-' + randomUUID())
  await parents(root, file, true)
  const handle = await fs.open(temp, 'wx', 0o600)
  let moved = false
  try {
    try {
      await handle.writeFile(before)
      if (mode !== undefined) await handle.chmod(mode)
      await handle.sync()
    } finally { await handle.close() }
    const currentMode = await check(root, file, after)
    if (after !== null && currentMode !== mode) throw conflict(file)
    guard?.()
    if (after === null) await fs.link(temp, file)
    else {
      await fs.rename(temp, file)
      moved = true
    }
    done?.push(item)
  } finally {
    if (!moved) {
      await parents(root, temp, true)
      await fs.unlink(temp)
    }
  }
}

function copy(bytes) {
  if (bytes === null) return null
  if (!Buffer.isBuffer(bytes)) throw new Error('文件快照无效')
  checkSize(bytes.length)
  return Buffer.from(bytes)
}

export async function restore(root, changes, guard) {
  if (!Array.isArray(changes)) throw new Error('文件清单无效')
  const seen = new Set()
  const plan = changes.map(change => {
    const file = target(root, change?.path)
    const key = windows ? file.toLowerCase() : file
    if (seen.has(key)) throw new Error('重复的恢复路径：' + path.basename(file))
    seen.add(key)
    return { file, before: copy(change.before), after: copy(change.after) }
  })
  const done = []
  try {
    for (const item of plan) item.mode = await check(root, item.file, item.after)
    for (const item of plan) {
      if (equal(item.before, item.after)) continue
      await apply(root, item, done, guard)
    }
  } catch (err) {
    const failed = []
    for (const item of done.reverse()) {
      try { await apply(root, { ...item, before: item.after, after: item.before }) }
      catch { failed.push(path.basename(item.file)) }
    }
    if (failed.length) throw new Error('恢复中断，以下文件未能自动还原：' + failed.join('、'), { cause: err })
    throw explain(err)
  }
}
