import { randomUUID } from 'node:crypto'
import { matchesGlob, resolve } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { revision } from './files.mjs'

const str={type:'string'}, num={type:'integer'}, strings={type:'array',items:str}
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false})
const ok=data=>({status:'completed',data})
const bytes=v=>Buffer.byteLength(JSON.stringify(v))
function check(assertion, message) {
  if (!assertion) throw Object.assign(new Error(message),{code:'INVALID_ARGUMENT'})
}
const idOf = ()=>'ref://'+randomUUID()
const digest = path=>process.platform==='win32'?path.toLowerCase():path

// All references are per agent. Neither paths nor data are written to a ledger.
export function createRecords() {
  const rows=new Map(), plans=new Map()
  function expire() {
    const now=Date.now()
    for(const [key,{ref}] of rows) if(ref.ttlMs && now-ref.createdAt>=ref.ttlMs) rows.delete(key)
  }
  function get(id) {
    expire()
    const stored=rows.get(id)
    check(stored,'引用不存在或已到期。')
    return stored.items
  }
  function result(a,exec) {
    const {action,id,offset=0,limit=64,maxBytes=16384,fields,equals={},ttlMs=0}=a
    if(action==='put') {
      expire()
      check(exec.parent!=null,'请在 run_code 内创建引用。')
      check(a.items?.length<=10000 && a.items.every(r=>r && typeof r==='object' && !Array.isArray(r)),'仅支持最多 10000 个对象。')
      check(ttlMs>=0 && ttlMs<=604800000,'ttlMs 超出范围。')
      const totalBytes=bytes(a.items)
      check(totalBytes<=2097152,'单次写入上限 2 MiB。')
      check(rows.size<64 && [...rows.values()].reduce((n,r)=>n+r.ref.totalBytes,totalBytes)<=10485760,'会话缓存已满，请先 release。')
      const ref={refId:idOf(),createdAt:Date.now(),ttlMs,schemaVersion:'1',producerTool:'ops_result',
        totalItems:a.items.length,totalBytes,preview:a.items.length+' rows'}
      rows.set(ref.refId,{ref,items:structuredClone(a.items)})
      return ok({reference:structuredClone(ref),id:ref.refId,total:a.items.length})
    }
    const items=get(id)
    if(action==='release') { rows.delete(id); return ok({id,released:true}) }
    check(action==='page' && offset>=0 && limit>=1 && limit<=512 && maxBytes>=512 && maxBytes<=65536 &&
      (!fields || fields.length<=32) && Object.keys(equals).length<=16,'无效的分页或筛选参数。')
    const filters=Object.entries(equals)
    const selected=items.filter(row=>filters.every(([k,v])=>Object.hasOwn(row,k)&&row[k]===v))
    const page=[]
    let size=2
    for(const item of selected.slice(offset,offset+limit)) {
      const row=fields?Object.fromEntries(fields.filter(k=>Object.hasOwn(item,k)).map(k=>[k,item[k]])):item
      size+=bytes(row)+(page.length?1:0)
      if(size>maxBytes) break
      page.push(row)
    }
    check(page.length || offset>=selected.length,'单行过大，请缩小 fields 或增加 maxBytes。')
    const next=offset+page.length, complete=next>=selected.length
    const data={items:structuredClone(page),total:selected.length,complete,...complete?{}:{nextOffset:next}}
    return complete?ok(data):{status:'partial',data,continuation:String(next),
      coverage:{scannedFiles:0,matchedCount:selected.length,isComplete:false,truncatedBy:page.length<limit?'output-budget':'row-limit'}}
  }

  async function batch(a,io) {
    check(['plan','run','resume'].includes(a.action),'需要指定 plan、run 或 resume。')
    let plan
    if(a.action==='resume'){
      check(!a.operations && !a.operationsRef && !a.protect,'resume 不接受新的操作或保护规则，请重新 plan。')
      plan=plans.get(a.id)
      check(plan && (!a.root||resolve(a.root)===plan.root) && io.cwd===plan.cwd,'计划不存在、已到期或工作区不匹配。')
    } else {
      check(!a.operationsRef || !a.operations,'operations 和 operationsRef 只能选一项。')
      const ops=a.operationsRef?get(a.operationsRef):a.operations
      const root=a.root??io.cwd, protect=a.protect??[]
      check(ops?.length>=1 && ops.length<=512 && protect.length<=128,'批处理需 1 至 512 项，保护规则不超过 128 条。')
      const seen=new Set(), steps=[]
      let logicalBytes=0
      async function path(s) {
        check(typeof s==='string' && s.length<=4096 && !protect.some(p=>matchesGlob(digest(s),digest(p)) ||
          digest(s).startsWith(digest(p)+'/')),'路径无效或受到保护。')
        const key=digest(await io.under(root,s))
        check(!seen.has(key),'同一计划不能重复操作同一路径。')
        seen.add(key)
        return s
      }
      for(const op of ops) {
        check(['copy','move','remove'].includes(op.op),'只支持复制、移动、移除。')
        const src=await path(op.path), to=op.op==='remove'?undefined:await path(op.to)
        const snap=await io.snapshot(await io.under(root,src))
        check(snap,'源文件不存在。')
        if(to) {
          check(!await io.snapshot(await io.under(root,to)),'目标已存在。')
          check(isUtf8(snap.bytes)&&!snap.bytes.includes(0),'批量复制和移动仅支持 UTF-8 文本。')
        }
        logicalBytes+=snap.bytes.length
        check(logicalBytes<=67108864,'单计划读取量超过 64 MiB。')
        steps.push({op:op.op,path:src,to,hash:revision(snap.bytes)})
      }
      const id='plan-'+randomUUID()
      plan={id,root,cwd:io.cwd,steps,done:0,logicalBytes}
      if(plans.size>=16) plans.delete(plans.keys().next().value)
      plans.set(id,plan)
    }
    const summary=()=>({id:plan.id,root:plan.root,done:plan.done,total:plan.steps.length,
      logicalBytes:plan.logicalBytes,complete:plan.done===plan.steps.length})
    if(a.action==='plan') return ok({...summary(),phase:'planned',dryRun:true})
    check(!plan.busy && !plan.uncertain,'计划正在执行或上一步状态不确定，请核对文件后重新规划。')
    plan.busy=true
    try {
      while(plan.done<plan.steps.length){
        const step=plan.steps[plan.done]
        const path=await io.under(plan.root,step.path)
        const to=step.to && await io.under(plan.root,step.to)
        const file=await io.snapshot(path)
        check(file && revision(file.bytes)===step.hash,'源文件已更改。')
        if(to) check(!await io.snapshot(to),'目标已存在。')
        io.signal.throwIfAborted()
        plan.uncertain=true
        if(step.op==='remove') await io.remove(path,file.version)
        else if(step.op==='move') await io.move(path,to,file.version)
        else await io.create(to,file.bytes.toString('utf8'))
        plan.done++
        plan.uncertain=false
      }
      return ok({...summary(),phase:'completed',failed:0})
    } catch(error) {
      return {status:plan.uncertain?'unknown':'conflict',data:{...summary(),failed:1,phase:'stopped'},
        error:{code:error.code||'BATCH_STOPPED',message:error.message,effectState:plan.uncertain?'unknown':plan.done?'partial':'none',retry:'never'}}
    } finally { plan.busy=false }
  }
  return {batch,result,clear(){rows.clear();plans.clear()}}
}

export const batchTools={
  batch:{description:'工作区内按清单处理 UTF-8 文件。先 plan 审查，再 resume 已核对的 id。run 立即执行，出错即停，不覆盖。',
    parameters:object({action:{...str,enum:['plan','run','resume']},root:str,operationsRef:str,id:str,protect:strings,
      operations:{type:'array',items:object({op:{...str,enum:['copy','move','remove']},path:str,to:str},['op','path'])}},['action']),
    run:(args,io,state)=>state.records.batch(args,io)},
  result:{description:'本会话对象表引用。put 返回 data.reference.refId，page 可筛选投影，release 释放。偏移从 0 开始。',
    parameters:object({action:{...str,enum:['put','page','release']},id:str,root:str,offset:num,limit:num,
      maxBytes:num,fields:strings,equals:{type:'object'},items:{type:'array',items:{type:'object'}},ttlMs:num},['action']),
    run:(args,io,state,exec)=>state.records.result(args,exec)}
}
