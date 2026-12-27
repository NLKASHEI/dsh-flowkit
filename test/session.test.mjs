import test from 'node:test'
import assert from 'node:assert/strict'
import {monitor} from '../src/session.mjs'
import {apply} from '../src/index.mjs'

const user = text => ({role:'user',source:{kind:'user'},content:[{type:'text',text}]})
function harness(config={}) {
  const hooks={}, agent={session:{}}, stats=new WeakMap([[agent,{root:true}]]), disabled=new WeakSet()
  const {prepare,meters}=monitor({on:(k,fn)=>hooks[k]=fn}, config, disabled, stats)
  const emit=(type,data,time=0)=>hooks['session/event'](agent.session,{type,data:{turn:1,...data},time})
  const step=(step,time,request,turn=1)=>prepare({agent,step,turn},request?[user(request)]:[],time)
  function call(step, time, text='', working=true) {
    const content=[{type:'reasoning',text:'not a reply'},{type:'text',text}]
    if(working)content.push({type:'tool-call'})
    emit('assistant/message',{step,message:{content}},time)
  }
  const result=(name,value={},isError=false)=>hooks['tools/result']({agent,name,parent:{}},{value,isError})
  return {step,call,result,emit,stats,agent,disabled,tool:hooks['tools/result'],meter:()=>meters.get(agent)}
}

test('29 silent tool steps get three elapsed-time reminders, not 29, and no final wakeup',()=>{
  const h=harness(),at=[]
  h.step(1,0,'检查并修复')
  for(let i=1;i<=29;i++) {
    h.call(i,i*5000)
    const item=h.step(i+1,i*5000)
    if(item) {
      assert.equal(item.source.kind,'dsh-prompt-lean')
      assert.match(item.content[0].text,/正文/)
      at.push(i+1)
    }
  }
  assert.deepEqual(at,[7,16,25])
  assert.equal(h.meter().reminders,3)
  h.call(30,156000,'done',false)
  assert.equal(h.step(31,250000),undefined)
  h.emit('turn/end',{})
  assert.equal(h.step(1,300000,'continue',2),undefined)
})
test('visible text resets silence and elapsed time works even for a single slow tool',()=>{
  const h=harness()
  h.step(1,0,'start')
  for(let i=1;i<=4;i++){
    h.call(i,i*5000,i===3?'已定位问题':' ')
    assert.equal(h.step(i+1,i*5000),undefined)
  }
  h.call(5,21000)
  assert.equal(h.step(6,45001),undefined)
  assert.ok(h.step(6,60001))
  assert.equal(h.meter().reports,1)
  assert.equal(h.meter().reminders,1)
})
test('scope is advisory, steering and format requests take precedence',()=>{
  const h=harness()
  const item=h.step(1,0,'如果我想调整表格，可以吗？')
  assert.match(item.content[0].text,/可行性/)
  assert.equal(h.step(2,2000,'直接做，只输出最终答案'),undefined)
  h.call(2,3000)
  assert.equal(h.step(3,99000),undefined)
  h.emit('turn/end',{})
  h.step(1,100000,'直接做',2)
  assert.equal(h.step(2,180000),undefined)
})
test('workload and failed checks are counted, coalesced and never echo data',()=>{
  const h=harness()
  h.step(1,0,'go')
  for(let i=1;i<=2;i++){
    h.call(i,100)
    for(let j=0;j<8;j++)h.result('grep')
    h.result('ops_write_file',{status:'conflict'})
    h.result('pwsh',{kind:'foreground',exitCode:1})
    h.result('edit',{},true)
    h.emit('tool/result',{message:{content:[{type:'text',text:'private'.repeat(2000)}]}})
    const item=h.step(i+1,200)
    if(i===2)assert.equal(item,undefined)
    else {
      assert.match(item.content[0].text,/搜索密集.*回传过大.*非零退出/s)
      assert.doesNotMatch(JSON.stringify(item),/private/)
    }
  }
  const m=h.meter()
  assert.deepEqual([m.chars,m.errors,m.failed,m.exits],[28000,2,2,2])
})
test('disabled features and noninteractive agents never get extra messages',async()=>{
  for(const [header,config] of [[{delegationDepth:1},{}],[{isSeeded:true},{}],[{outputSchema:{}},{}],[{},{flow:false,progress:false}]]) {
    const hooks={},agent={session:{header}}
    apply({on:(n,f)=>hooks[n]=f},config)
    const base={sections:[]}
    await hooks['system-prompt/assemble'](base,{agent},async()=>base)
    const request={kind:'enter',messages:[user('先评估可行性')]}
    assert.equal(await hooks['agent/pre-step']({agent,turn:1,step:1},async()=>request),request)
  }
})

test('merge advice is rate-limited and yields to user cadence',()=>{
  for (const request of ['检查','每一步都汇报','每5秒报告进度','静默运行']) {
    const h=harness(), at=[]
    h.step(1,0,request)
    for (let i=1;i<=30;i++) {
      h.call(i,3000*i,'消息')
      const item=h.step(i+1,3000*i)
      if (item) {
        assert.match(item.content[0].text,/连续汇报/)
        at.push(i)
      }
    }
    assert.deepEqual(at,request==='检查' ? [2,22] : [])
    assert.equal(h.meter().pace,at.length)
    assert.equal(h.meter().reports,30)
    assert.equal(h.meter().reminders,0)
  }
})

test('todo snapshots expire on completion or turn change, no invented status',()=>{
  for (const flow of [true,false]) {
    const h=harness({flow,progress:false}), at=[]
    const write=status=>h.emit('todo/write',{turn:undefined,todos:status.map(status=>({status,content:'sensitive'}))},5000)
    h.step(1,0,'go')
    for(let i=1;i<=32;i++) {
      h.call(i,5000*i)
      if (i===1) write(['completed','in_progress','pending'])
      const item=h.step(i+1,5000*i)
      if (item) {
        assert.match(item.content[0].text,/仍有 2 项.*todo_write/)
        assert.doesNotMatch(JSON.stringify(item),/sensitive/)
        at.push(i)
      }
    }
    assert.deepEqual(at,flow?[7,13]:[])
    assert.equal(h.meter().todoChecks,at.length)
    write(['pending'])
    write(['completed'])
    h.call(33,170000)
    h.call(34,210000)
    assert.equal(h.step(35,210000),undefined)
    write(['pending'])
    h.emit('turn/end',{})
    h.step(1,220000,'go',2)
    h.emit('assistant/message',{turn:2,step:2,message:{content:[{type:'tool-call'}]}},330000)
    assert.equal(h.step(3,330001,undefined,2),undefined)
  }
})

test('failed parallel children and their failing wrapper coalesce into one path hint',()=>{
  const h=harness(), {agent}=h
  h.step(1,0,'go')
  h.call(1,1000)
  h.tool({agent,name:'grep',parent:{},arguments:{path:'public/script.js'}},{value:{matches:[]}})
  for(let i=0;i<4;i++) h.tool({agent,name:'grep',parent:{},arguments:{path:'script.js'}},
    {isError:true,error:{message:'os error 2'}})
  h.tool({agent,name:'run_code'},{isError:true})
  const text=h.step(2,3000).content[0].text
  assert.match(text,/同名/)
  assert.doesNotMatch(text,/非零退出|script\.js/)
  assert.equal(h.meter().paths,1)
  assert.equal(h.meter().errors,5)
})
