import test from 'node:test'
import assert from 'node:assert/strict'
import { hostIO, nativeCall } from '../src/host.mjs'

for (const modern of [false,true]) {
  test('delegated calls preserve the '+(modern?'registry step and parent host':'executor tool set and token'),async()=>{
    const agent={}, step={agent}, declared={name:'grep'}, live=[declared], events=[]
    const ptc={bindings:(_,s)=>s ? [declared] : live,declaredBy:s=>s===step}
    const tools=modern ? {include(){},selectBaseRoot:()=>ptc} : {selectExecutor(){}}
    const exec={callId:'sub',rootCallId:'root',token:Symbol(),signal:new AbortController().signal,
      agent,toolStep:step,toolSet:{},host:{id:'target'},deferContext:item=>events.push(item),
      concludeTurn:()=>events.push('conclude')}
    class ToolExecutionPipeline {
      constructor(ctx,source) {
        assert.equal(ctx.tools,tools)
        if(!modern) return assert.equal(source,undefined)
        assert.equal(source.get('grep',agent,step),declared)
        assert.equal(source.get('grep',{},step),undefined)
        live[0]={name:'grep'}
        assert.equal(source.get('grep',agent,step),undefined)
        live[0]=declared
      }
      prepare(input) {
        assert.equal(input.name,'grep')
        assert.equal(input.signal,exec.signal)
        assert.equal(input.agent,exec.agent)
        assert.equal(input.rootCallId,exec.rootCallId)
        assert.equal(input.toolStep,modern ? exec.toolStep : undefined)
        assert.equal(input.toolSet,modern ? undefined : exec.toolSet)
        assert.deepEqual(input.parent,modern ? {token:exec.token,host:exec.host} : exec.token)
        return {kind:'dispatch',exec:input}
      }
      dispatch(input) { events.push('dispatch'); return {kind:'post-result',result:input.arguments} }
      complete(input,outcome) {
        assert.equal(input.arguments,outcome.result)
        return {value:42,additionalContexts:['note'],concludesTurn:true}
      }
    }
    assert.equal(await nativeCall({tools},{ToolExecutionPipeline},exec,'grep',{}),42)
    assert.deepEqual(events,['dispatch','note','conclude'])
  })
}

test('native policy refusals settle normally without running a fallback',async()=>{
  class ToolExecutionPipeline {
    prepare(exec) { return {kind:'final-result',exec} }
    dispatch() { assert.fail('a refused call must not dispatch') }
    complete() { return {isError:true,error:{message:'blocked',info:{code:'GUARD'}}} }
  }
  await assert.rejects(nativeCall({tools:{include(){}}},{ToolExecutionPipeline},{},'pwsh',{}),
    {code:'NATIVE_ERROR',message:'blocked',info:{code:'GUARD'}})
})

test('local file tools never redirect another host and respect the parent execution policy',async()=>{
  const token=Symbol(), session={}, exec={agent:{session},parent:{token},signal:new AbortController().signal}
  await assert.rejects(hostIO({}, {}, {...exec,host:{id:'remote'}}),{code:'ACCESS_DENIED'})
  let observed
  const services={
    workingDirectory:{ensure:()=>process.cwd()},
    fs:{resolve:()=>({}),lstat:()=>undefined,writeText(){assert.fail('read-only session')}},
    sandboxPolicy:{resolve(request){observed=request;return {mode:'read-only'}}}
  }
  const io=await hostIO({get:key=>services[key],waterfall:()=>undefined},{},exec)
  await assert.rejects(io.create('x','text'),{code:'ACCESS_DENIED'})
  assert.deepEqual(observed,{session,parent:token})
})
