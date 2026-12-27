import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { isModern, includeTools, stepBindings } from './registry.mjs'
import { requestedReader } from './session.mjs'
import { hostIO, loadHost } from './host.mjs'
import { createPersistent } from './persistent.mjs'
import { findBash, shellTool, runBash } from './shell.mjs'
import { fileTools } from './files.mjs'
import { batchTools, createRecords } from './batch.mjs'
import { documentTools } from './documents.mjs'
import { searchTools } from './search.mjs'

const {inspect_local_file,...files}=fileTools
const extra={...files,...searchTools,...documentTools,...batchTools}
const names=Object.keys(extra)
const object={type:'object'}
const strings={type:'array',items:{type:'string'}}
const flag={type:'boolean'}
export const outcome={type:'object',properties:{status:{type:'string'},data:object,error:object,continuation:{type:'string'},coverage:object},required:['status']}
const interactive=new Set(['write_file','edit_file','replace','move','remove','copy','batch'])
const nativeShell=process.platform==='win32'?'pwsh':'bash'
function required(key) {
  if(key==='bash') return [nativeShell]
  if(['load_sdk','status','result'].includes(key)) return []
  if(interactive.has(key)) return ['read','write','edit']
  if(key==='logs') return ['read','grep']
  if(['grep','glob'].includes(key)) return ['read',key]
  return ['read']
}
export const catalog={
  bash:shellTool, inspect_local_file,
  load_sdk:{
    description:'已声明的扩展直接调用。其余用 1–5 个原名替换下一步扩展。可选 '+names.join(', '),
    parameters:{type:'object',properties:{tools:{type:'array',items:{type:'string'}}},required:['tools'],additionalProperties:false}},
  status:{
    description:'active 为本步扩展，nextActive 为下步选择，available 为可加载原名。',
    parameters:{type:'object',properties:{},additionalProperties:false},
    schema:{type:'object',properties:{active:strings,nextActive:strings,available:strings,bash:flag,persistent:flag}},
  },
  ...extra
}
function errorStatus(code) {
  if (/DENIED|PERMISSION|FORBIDDEN|ACCESS|RESTRICTED|^EPERM$|^EACCES$/.test(code)) return 'rejected'
  return /CONFLICT|STALE|EXISTS|^EEXIST$/.test(code)?'conflict':'error'
}
function failure(err) {
  const code=String(err?.code??'OPERATION_FAILED')
  return {status:errorStatus(code),
    error:{code,message:String(err?.message??err).slice(0,1200),effectState:err?.effectState??'none',retry:'never'}}
}

export function registerTools(ctx,host,disabled,config={}) {
  const modern=isModern(ctx.tools)
  if(!modern && typeof ctx.tools.selectExecutor!=='function') throw Error('当前工具服务不支持按需加载。')
  const definitions=[]
  let permitted=(name,agent)=>!!ctx.tools.get(name,agent)
  const states=new WeakMap()
  const bashPath=findBash(config.bashPath)
  const shell=createPersistent({
    get:ctx.get.bind(ctx),on:ctx.on.bind(ctx),logger:ctx.logger,
    get approval(){return ctx.get('approval')},
    get workingDirectory(){return ctx.get('workingDirectory')},
    get sandboxPolicy(){return ctx.get('sandboxPolicy')},
    get subprocess(){return ctx.get('subprocess')}
  },bashPath)
  ctx.effect(()=>()=>shell.close())
  function state(agent) {
    if(!states.has(agent)) states.set(agent,{records:createRecords()})
    return states.get(agent)
  }
  // Claimed input precedes tool selection on both host APIs. A choice only
  // affects visibility. Manual selections survive turns and take precedence.
  const suggested=new WeakMap(), empty=new Set()
  function selection(agent) {
    const automatic=suggested.get(agent.session)
    return states.get(agent)?.nextActive ?? (automatic?.agent===agent ? automatic.keys : empty)
  }
  if(config.flow!==false) {
    ctx.on('agent/inbox/claimed',({agent,message})=>{
      if(message?.role!=='user' || message.source?.kind!=='user' || !agent?.session) return
      const {session}=agent, header=session.header
      if(agent.parent || header?.delegationDepth>0 || header?.isSeeded || header?.outputSchema) return
      suggested.delete(session)
      if(disabled.has(agent) || states.get(agent)?.nextActive) return
      const key=requestedReader(message)
      if(key) suggested.set(session,{agent,keys:new Set([key])})
    },{global:true})
    ctx.on('session/event',(session,event)=>{
      if(event.type==='turn/end') suggested.delete(session)
    })
  }
  function allowed(key,agent,scope) {
    if(!agent || disabled.has(agent) || (key==='bash'&&!bashPath)) return false
    if(key==='logs' && !modern && !ctx.tools.get('ops_grep',agent)) return false
    return required(key).every(name=>modern?scope.has(name):ctx.tools.get(name,agent,scope))
  }
  function visible(key,agent,bindings) {
    if(!agent || (Object.hasOwn(extra,key) && !selection(agent).has(key))) return false
    if(!modern && !ctx.tools.selectExecutor(agent).sections?.some(s=>s.name==='tools:sdk')) return false
    return allowed(key,agent,bindings)
  }
  if(!modern) for(const key of Object.keys(catalog)) {
    if(ctx.tools.get('ops_'+key)) throw new Error('Duplicate tool ops_'+key)
  }
  for(const [key,item] of Object.entries(catalog)) {
    const schema=item.schema??outcome
    const definition={
      name:'ops_'+key,description:item.description,parameters:item.parameters,
      output:{schema, render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      isConcurrencySafe:()=>!interactive.has(key) && !['bash','result','load_sdk'].includes(key),
      async execute(args,exec) {
        const {agent,signal,toolSet}=exec
        try {
          signal.throwIfAborted()
          const scope=modern?stepBindings(ctx.tools,agent,exec.toolStep):toolSet
          if(!allowed(key,agent,scope) || (modern && scope.get(definition.name)!==definition)) throw Object.assign(new Error('当前工具范围不可用。'),{code:'ACCESS_DENIED'})
          const invalid=host.validateJsonSchemaValue(item.parameters,args)
          if(invalid.length) throw Object.assign(new Error(invalid.slice(0,3).join(' ')),{code:'INVALID_ARGUMENT'})
          const local=state(agent)
          const eligible=n=>Object.hasOwn(extra,n)&&allowed(n,agent,scope)&&permitted('ops_'+n,agent)
          if(key==='status'){
            // An admitted step cannot be changed by load_sdk. Without a set
            // tools.get() returns registrations, including inactive tools.
            const current=name=>modern ? !!exec.toolStep && scope.has('ops_'+name)
              : !!toolSet && !!ctx.tools.get('ops_'+name,agent,toolSet)
            return {active:names.filter(current),nextActive:[...selection(agent)].filter(eligible),
              available:names.filter(eligible),bash:current('bash') && allowed('bash',agent,scope),
              persistent:shell.active(agent)}
          }
          if(key==='load_sdk'){
            const next=[...new Set(args.tools)]
            if(!next.length || args.tools.length>5 || !next.every(eligible)) throw Object.assign(new Error('请指定 1 至 5 个可用原名，详见 ops_status。'),{code:'INVALID_ARGUMENT'})
            local.nextActive=new Set(next)
            return {status:'completed',data:{status:'completed',tools:next,nextTurn:true}}
          }
          if(key==='result') return await item.run(args,null,local,exec)
          if(key==='bash' && args.persistent) {
            // A session Bash must also respect restrictions on the platform shell.
            const refusal=ctx.tools.checkGuards({...exec,name:nativeShell,...(modern?{definition:scope.get(nativeShell)}:{})})
            if(refusal!==undefined) throw Object.assign(new Error(String(refusal.reason??refusal)),{code:'ACCESS_DENIED'})
          }
          const io=await hostIO(ctx,host,exec)
          if(key==='bash') return await runBash(args,io,exec,shell,bashPath)
          const result=await item.run(args,io,local,exec)
          if(!interactive.has(key)) signal.throwIfAborted()
          // Some parsers encode host failures as values instead of throwing.
          // Never collapse a partial page or an uncertain write into an error.
          return result?.status==='error' && result.error?.code
            ? {...result,status:errorStatus(result.error.code)} : result
        } catch(e) {
          if(signal.aborted || key==='bash') throw e
          return failure(e)
        }
      }
    }
    if(key==='bash') definition.presentCall=args=>({card:'terminal',title:args?.description??'Bash'})
    if(modern) definitions.push(definition)
    else ctx.tools.register(definition,{when:({agent})=>visible(key,agent)})
  }
  if(modern) permitted=includeTools(ctx,definitions,visible,disabled)
  ctx.logger?.info?.('DSH FlowKit tools ready. 4 base + '+names.length+' deferred. Bash '+(bashPath?'available':'missing'))
  return {
    async reset(agent,all=false) {
      if(all) { states.delete(agent); suggested.delete(agent.session) }
      await shell.reset(agent)
    },
    status(agent) {
      const n=selection(agent).size
      return '下步已选择扩展接口 '+n+' / '+names.length+'。持久 Bash '+(!bashPath?'不可用':shell.active(agent)?'运行中':'待命')+'。'
    }
  }
}

// Load against the running DSH distribution, never the current workspace.
export function mountTools(ctx,disabled,config) {
  const api={}
  if(typeof ctx.inject!=='function'||config.compat===false) return api
  const app=process.env.DSH_TEST_APP ||
    (process.argv[1]?.includes('app.asar')?dirname(dirname(process.argv[1])):process.resourcesPath && join(process.resourcesPath,'app.asar'))
  const root=app && existsSync(join(app,'node_modules','@deepseek-ai','dsh-tools','package.json')) ? app : undefined
  ctx.inject(['tools'],async child=>{
    try {
      const host=await loadHost(root)
      Object.assign(api,registerTools(child,host,disabled,config))
    } catch(err) {
      ctx.logger?.warn?.('DSH FlowKit tools unavailable: '+err.message)
    }
  })
  return api
}
