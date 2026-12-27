import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools, catalog, outcome } from '../src/tools.mjs'

function fixture(t,config={}) {
  const events={}
  const disabled=new WeakSet(), definitions=new Map(), conditions=new Map(), cleanups=[]
  const natives=['read','edit','write','pwsh','bash','glob','grep']
  const registry=new Map(natives.map(name=>[name,{name}]))
  const cwd=process.cwd()
  const services={
    fs:{resolve(){throw Object.assign(new Error('host declined'),{code:'ACCESS_DENIED'})}},
    workingDirectory:{ensure:async()=>cwd},
  }
  const ctx={
    get:name=>services[name], on:(k,fn)=>{events[k]=fn}, effect:install=>cleanups.push(install()),
    tools:{
      register(def,{when}){
        definitions.set(def.name,def)
        registry.set(def.name,def)
        conditions.set(def.name,when)
      },
      get(name,agent,set){return (set===undefined?registry:set.view(agent)).get(name)},
      selectExecutor(){return {sections:[{name:'tools:sdk'}]}},
    },
  }
  const host={validateJsonSchemaValue:()=>[],library(){throw new Error('unreachable')}}
  const api=registerTools(ctx,host,disabled,config)
  t.after(async()=>{for(const cleanup of cleanups.reverse())await cleanup()})
  function resolveStep(agent){
    const admitted=new Map([...registry].filter(([name])=>!conditions.has(name)||conditions.get(name)({agent})))
    return {view:who=>{assert.equal(who,agent);return admitted}}
  }
  const signal=new AbortController().signal
  function session(){
    const agent={session:{header:{}}}
    let toolSet=resolveStep(agent)
    const invoke=(name,args={})=>{
      const tool=toolSet.view(agent).get('ops_'+name)
      assert.ok(tool,name+' not admitted in this step')
      return tool.execute(args,{agent,signal,toolSet,parent:{}})
    }
    return {
      agent,invoke,next(){toolSet=resolveStep(agent)},
      claim(text,kind='user'){
        events['agent/inbox/claimed']?.({agent,message:{role:'user',source:{kind},content:[{type:'text',text}]}})
      },
      end(){events['session/event'](agent.session,{type:'turn/end'})},
      load:(...tools)=>invoke('load_sdk',{tools}),
      status:()=>invoke('status'),
      reset:()=>api.reset(agent,true),
    }
  }
  return {session,disabled,registry,definitions}
}

test('ops_status reflects the frozen step and reports later selections separately',async t=>{
  const {session}=fixture(t)
  const a=session(), b=session()
  const initial=await a.status()
  assert.deepEqual(initial.active,[])
  assert.deepEqual(initial.nextActive,[])
  assert.ok(initial.available.includes('read_pdf'))
  const loaded=await a.load('read_pdf','stat','stat')
  assert.equal(loaded.status,'completed')
  assert.equal(loaded.data.nextTurn,true)
  assert.deepEqual(loaded.data.tools,['read_pdf','stat'])
  const first=await a.status()
  assert.deepEqual(first.active,[])
  assert.deepEqual(first.nextActive,loaded.data.tools)
  assert.deepEqual((await b.status()).nextActive,[])
  a.next()
  assert.deepEqual(new Set((await a.status()).active),new Set(loaded.data.tools))
  await a.load('result')
  const second=await a.status()
  assert.deepEqual(new Set(second.active),new Set(loaded.data.tools))
  assert.deepEqual(second.nextActive,['result'])
  a.next()
  assert.deepEqual((await a.status()).active,['result'])
  await a.reset()
  assert.deepEqual((await a.status()).active,['result'])
  assert.deepEqual((await a.status()).nextActive,[])
  a.next()
  assert.deepEqual((await a.status()).active,[])
})

test('failed activation does not replace a valid selection and disabled sessions stay denied',async t=>{
  const {session,registry,disabled}=fixture(t)
  registry.delete('write')
  const a=session()
  const first=await a.status()
  assert.ok(!first.available.includes('write_file'))
  assert.ok(first.available.includes('read_files'))
  await a.load('read_files')
  for(const names of [[],['write_file'],['ops_stat'],['missing'],['stat','stat','stat','stat','stat','stat']]){
    const result=await a.load(...names)
    assert.equal(result.status,'error')
    assert.equal(result.error.code,'INVALID_ARGUMENT')
    assert.deepEqual((await a.status()).nextActive,['read_files'])
  }
  disabled.add(a.agent)
  assert.equal((await a.status()).status,'rejected')
  assert.equal((await a.load('result')).status,'rejected')
})

test('result pages retain coverage and errors as values; rejected parser reads respect the host',async t=>{
  const {session}=fixture(t)
  const a=session()
  await a.load('result','read_pdf','stat')
  a.next()
  const put=await a.invoke('result',{action:'put',items:[{id:1},{id:2}]})
  const id=put.data.reference.refId
  const page=await a.invoke('result',{action:'page',id,limit:1})
  assert.equal(page.status,'partial')
  assert.equal(page.data.nextOffset,1)
  assert.equal(page.continuation,'1')
  assert.equal(page.coverage.isComplete,false)
  assert.equal((await a.invoke('result',{action:'release',id})).status,'completed')
  const missing=await a.invoke('result',{action:'page',id})
  assert.equal(missing.status,'error')
  assert.equal(missing.error.code,'INVALID_ARGUMENT')
  for(const tool of ['read_pdf','stat']){
    const rejected=await a.invoke(tool,{path:'not-allowed'})
    assert.equal(rejected.status,'rejected')
    assert.equal(rejected.error.code,'ACCESS_DENIED')
  }
  assert.ok(catalog.status.schema.properties.nextActive)
  assert.ok(outcome.properties.coverage)
})

test('tool lookup without a step never claims every registered extension is active',async t=>{
  const {definitions}=fixture(t)
  const result=await definitions.get('ops_status').execute({},{agent:{},signal:new AbortController().signal})
  assert.deepEqual(result.active,[])
  assert.deepEqual(result.nextActive,[])
  assert.ok(result.available.length>0)
})

test('task readers are scoped, visible at selection and replaced by manual choices',async t=>{
  const {session,disabled,registry}=fixture(t)
  const a=session(), b=session()
  a.claim('逐单关联三份日志，在原版上回放')
  assert.deepEqual((await a.status()).active,[])
  a.next(); b.next()
  assert.deepEqual((await a.status()).active,['logs'])
  assert.deepEqual((await b.status()).active,[])
  a.claim('读取 report.pdf','runtime-context')
  a.next()
  assert.deepEqual((await a.status()).active,['logs'])
  a.end(); a.next()
  assert.deepEqual((await a.status()).active,[])
  a.claim('读取两份文件'); a.next()
  assert.deepEqual((await a.status()).active,['read_files'])
  await a.load('stat')
  a.claim('读取 report.pdf'); a.next()
  assert.deepEqual((await a.status()).active,['stat'])
  a.end(); a.next()
  assert.deepEqual((await a.status()).active,['stat'])
  await a.reset()
  a.claim('核对 report.csv'); a.next()
  assert.deepEqual((await a.status()).active,['read_table'])
  await a.reset(); a.next()
  assert.deepEqual((await a.status()).active,[])
  disabled.add(a.agent)
  a.claim('分析 error.log')
  disabled.delete(a.agent); a.next()
  assert.deepEqual((await a.status()).active,[])
  registry.delete('grep')
  a.claim('筛选日志'); a.next()
  assert.deepEqual((await a.status()).active,[])
  assert.deepEqual((await a.status()).nextActive,[])
})

test('suggestions are optional, read-only and ignore broad or foreign requests',async t=>{
  const {session}=fixture(t), a=session()
  for(const [text,expected] of [
    ['read REPORT.PDF','read_pdf'],['对比两个 DOCX 文档','read_docx'],
    ['分析 a.tsv 表格','read_table'],['read several files','read_files'],
    ['filter server.ndjson','logs'],['检索纯文本日志中的报错','grep'],['读取单个 README'],['新增日志打印'],
    ['生成一个 PDF'],['分析 x.xlsx'],['是否可行，统计日志里的请求'],['仅用原生筛选日志'],
    ['不要用扩展工具读取 test.csv'],['编辑多个文件'],['删除日志文件']
  ]){
    a.claim(text); a.next()
    assert.deepEqual((await a.status()).active,expected?[expected]:[],text)
  }
  a.agent.session.header.delegationDepth=1
  a.claim('过滤日志'); a.next()
  assert.deepEqual((await a.status()).active,[])
  const off=fixture(t,{flow:false}).session()
  off.claim('统计日志'); off.next()
  assert.deepEqual((await off.status()).active,[])
})
