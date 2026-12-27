import { createRequire } from 'node:module'
import { join, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { getBinding, isModern } from './registry.mjs'

const limit = 16 * 1024 * 1024
const denied = message => Object.assign(new Error(message), {code:'ACCESS_DENIED'})
const stale = () => Object.assign(new Error('文件状态已更改，请重新读取。'),{code:'FS_STALE_VERSION'})

export async function loadHost(root) {
  const local = createRequire(import.meta.url)
  const require = root ? createRequire(join(root,'package.json')) : local
  const load = id => root
    ? import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools'+id)).href)
    : import('@deepseek-ai/dsh-tools'+id)
  const {validateJsonSchemaValue} = await load('')
  const {ToolExecutionPipeline} = await load('/pipeline')
  return {validateJsonSchemaValue, ToolExecutionPipeline, library(name) {
    if (name!=='saxes') throw denied('Unknown host library')
    // A standalone install uses the copy shipped by DSH Desktop.
    try { return local(name) } catch(e) {
      if(!root || e.code!=='MODULE_NOT_FOUND') throw e
      return require(name)
    }
  }}
}

// Nested native tools go through the same registry, guards, and result observers.
export async function nativeCall(ctx, host, exec, name, args) {
  if (!['grep','glob','pwsh','bash'].includes(name)) throw denied('Unknown native tool')
  // In registry-based DSH the root only exposes run_code. Its bindings must
  // resolve to the same definition at preparation and dispatch for this step.
  const tools = ctx.tools
  const modern = isModern(tools)
  const source = modern ? {get:(key,scope,step)=>getBinding(tools,key,scope,step)} : undefined
  const pipe = new host.ToolExecutionPipeline(ctx,source)
  const input = {callId:String(exec.callId)+':lean:'+randomUUID(),rootCallId:exec.rootCallId ?? exec.callId,
    name,arguments:args,agent:exec.agent,signal:exec.signal,
    ...(modern ? {toolStep:exec.toolStep,parent:{token:exec.token,host:exec.host}}
               : {toolSet:exec.toolSet,parent:exec.token})}
  const prepared = await pipe.prepare(input)
  const out = prepared.kind==='dispatch' ? await pipe.dispatch(prepared.exec) : prepared
  const result = await pipe.complete(prepared.exec,{...out,exec:prepared.exec})
  for (const item of result.additionalContexts ?? []) exec.deferContext(item)
  if (result.isError) throw Object.assign(new Error(result.error?.message || 'Native execution failed'),{code:'NATIVE_ERROR',info:result.error?.info})
  if (result.concludesTurn) exec.concludeTurn?.()
  return result.value
}

export function inside(base, target) {
  const part = relative(base, target)
  return !isAbsolute(part) && part!=='..' && !part.startsWith('..'+sep)
}

export async function hostIO(ctx, host, exec) {
  const {agent,signal}=exec
  if (exec.host !== undefined) throw denied('FlowKit 仅支持本机工具，不能将其他执行主机的操作转到本机。')
  const fs=ctx.get('fs')
  const cwd=await ctx.get('workingDirectory').ensure(agent,signal)
  if (!cwd || !isAbsolute(cwd)) throw denied('缺少会话工作目录。')
  const versions=new Map(), unsafeMove=new Set()
  function policy() {
    const parent=exec.parent?.token
    const p=ctx.get('sandboxPolicy')?.resolve(parent ? {session:agent.session,parent} : {session:agent.session})
    if (!p || !['workspace-write','danger-full-access'].includes(p.mode) ||
        (p.mode!=='danger-full-access' && fs.sandboxMode===undefined)) throw denied('当前文件策略不允许写入。')
    return p
  }
  async function target(path) {
    signal.throwIfAborted()
    if(typeof path!=='string'||!path.trim()||path.includes('\0')) throw denied('需要有效路径。')
    return fs.resolve(path,{cwd,signal})
  }
  const observed=(t,version)=>ctx.emit('fs/observed',t,version===undefined?{kind:'absent'}:{kind:'present',version},exec)
  async function snapshot(path) {
    const t=await target(path), before=await fs.stat(t,signal)
    if (!before) {observed(t);return null}
    if(before.type!=='file') throw Object.assign(new Error('仅支持普通文件。'),{code:'NOT_FILE'})
    const bytes=Buffer.from(await fs.readBytes(t,signal,limit))
    if((await fs.stat(t,signal))?.version!==before.version) throw stale()
    observed(t,before.version)
    versions.set(t.targetKey,before.version)
    // The native move implementation decodes the BOM and normalizes line endings.
    if(exec.name==='ops_move'||exec.name==='ops_batch') {
      const text=bytes.toString('utf8')
      const crlf=text.indexOf('\r\n')
      if(text.startsWith('\uFEFF') || !Buffer.from(text).equals(bytes) || text.includes('\0') ||
        (crlf>=0 && (crlf>=4095 || /(^|[^\r])\n/.test(text)))) unsafeMove.add(t.targetKey)
      else unsafeMove.delete(t.targetKey)
    }
    return {bytes,version:before.version}
  }
  async function intent(path, version, verb) {
    const t=await target(path)
    const kind=verb==='create'?'write':verb
    const leaf=await fs.lstat(path,{cwd,signal},signal)
    if (leaf && leaf.type!=='file') throw denied('不修改链接、目录或设备。')
    const expected=await ctx.waterfall('fs/'+kind+'-intent',t,exec,()=>undefined)
    if(verb==='create'){
      if(leaf || expected && expected.kind!=='createIfAbsent') throw stale()
      return [t,{kind:'createIfAbsent'}]
    }
    if(!version || versions.get(t.targetKey)!==version || (expected && expected.version!==version)) throw stale()
    return [t,{kind:'replaceIfVersion',version}]
  }
  async function write(path, content, version, verb) {
    if(typeof content!=='string'||Buffer.byteLength(content)>limit) throw new Error('文本超出 16 MiB 上限。')
    const [t,guard]=await intent(path,version,verb)
    const result=await fs.writeText(t,content,guard,signal,policy())
    observed(t,result.version)
  }
  return {
    signal, cwd, library:host.library, snapshot, target, fs,
    native:(name,args)=>nativeCall(ctx,host,exec,name,args),
    async bytes(path) {
      const item=await snapshot(path)
      if(!item) throw Object.assign(new Error('找不到文件。'),{code:'NOT_FOUND'})
      return item.bytes
    },
    create:(p,s)=>write(p,s,undefined,'create'),
    update:(p,s,v)=>write(p,s,v,'edit'),
    async move(path,to,v){
      const [src,expectedSource]=await intent(path,v,'delete')
      if(unsafeMove.has(src.targetKey)) throw denied('原生移动会改变该文件的字节，已停止。')
      const [dest,expectedDestination]=await intent(to,undefined,'create')
      const result=await fs.moveFile(src,dest,{expectedSource,expectedDestination},signal,policy())
      observed(dest,result.destination.version)
      if(!result.sourceDeleted) throw Object.assign(new Error('已创建目标，源文件仍存在。'),{code:'PARTIAL_MOVE',effectState:'partial'})
      observed(src)
    },
    async remove(path,v){
      const [src,guard]=await intent(path,v,'delete')
      await fs.deleteFile(src,guard,signal,policy())
      observed(src)
    },
    async under(root,path){
      if(!isAbsolute(root) || !inside(cwd,root) || !path || isAbsolute(path) || path.includes('\\') ||
         path.includes(':') || path.split('/').some(x=>!x || x==='.' || x==='..')) throw denied('需要根目录内的相对路径。')
      const dest=resolve(root,path)
      const [a,b]=await Promise.all([target(cwd),target(dest)])
      if(!inside(a.targetKey,b.targetKey)) throw denied('超出工作区。')
      let part=cwd
      for(const segment of relative(cwd,dest).split(sep)){
        part=join(part,segment)
        const stat=await fs.lstat(part,{cwd,signal},signal)
        if(stat && !['file','directory'].includes(stat.type)) throw denied('禁止穿过链接。')
      }
      return dest
    }
  }
}
