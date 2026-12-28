// Real host registration and guarded dispatch, synthetic agent, temporary files only.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
const base=process.env.DSH_TEST_APP
if(!base) throw Error('Set DSH_TEST_APP to the DSH application root')
const entry=pathToFileURL(resolve(base,'package.json')).href
const url=id=>new URL('./node_modules/@deepseek-ai/dsh-'+id+'/lib/index.js',entry).href
const load=id=>import(url(id))
const {boot}=await load('app-boot')
const {ToolExecutionPipeline}=await import(new URL('pipeline.js',url('tools')))
const {PtcExecutor}=await load('tool-executor-ptc')
const root=mkdtempSync(join(realpathSync(tmpdir()),'lean-ops-'))
const cfg=join(root,'cordis.yml')
writeFileSync(cfg,'[]\n')
const rows=['system-prompt','commands','tools','fs-observation-policy','subprocess-local','fs-local','pwsh-local','jobs-local']
  .map(id=>({id,name:url(id),...['fs-local','pwsh-local'].includes(id)?{config:{cwd:root}}:{}}))
rows.push({id:'jobs',name:url('tool-jobs'),config:{maxConsecutiveWakes:2,completionDelivery:'quiet'}})
rows.push({id:'lean',name:new URL('../src/index.mjs',import.meta.url).href})
const original=process.cwd()
let ctx
try {
  process.chdir(root)
  ctx=await boot('lean-tools',cfg,[{insert:rows}],undefined,entry)
  for(const name of ['tools','fs','subprocess','shell']) assert(ctx.get(name),'Missing '+name)
  let mode='danger-full-access'
  const provide=(key,value)=>ctx.reflect.provide(key,value)
  provide('workingDirectory',{ensure:async()=>root})
  provide('sandboxPolicy',{resolve:()=>({mode,workspaceRoot:root})})
  provide('shellEnv',{collect:()=>({})})
  let callback
  provide('ptcRuntime',{language:'typescript',programFormat:'function-body',resolve:input=>input,
    async run({bindings}) {
      return {logs:[],value:await callback(bindings.find(b=>b.global==='tools').functions)}
    },release(){}})
  for(const id of ['fs','fs-search','pwsh']) {
    const mod=await load('tool-'+id)
    await mod.apply(ctx,mod.Config(id==='fs-search'?{sampleOverCapGlobResults:false}:{}))
  }
  const executor=new PtcExecutor(ctx)
  ctx.tools.setExecutor(executor)
  const agent={ctx,id:'lean-test',inject(){},inbox:{remove(){}},session:{header:{},id:'lean-offline',append(){return {seq:1}}}}
  provide('agents',{get:()=>agent})
  const signal=AbortSignal.timeout(60000)
  const pipe=new ToolExecutionPipeline(ctx)
  const select=()=>ctx.tools.resolve({agent,signal})
  const cmd=ctx.commands.find(agent,'lean')
  assert(cmd)
  const slash=rawInput=>cmd.handler({agent,rawInput})
  let set=await select(), seq=0
  const active=()=>[...set.view(agent).keys()].filter(n=>n.startsWith('ops_')).sort()
  const change=async()=>{set.dispose();set=await select()}
  async function invoke(key,args) {
    const prepared=await pipe.prepare({agent,signal,toolSet:set,callId:'lean-test-'+ ++seq,name:'ops_'+key,
      arguments:args,parent:{},rootCallId:'test-parent'})
    const out=prepared.kind==='dispatch'?await pipe.dispatch(prepared.exec):prepared
    const r=await pipe.complete(prepared.exec,{...out,exec:prepared.exec})
    assert(!r.isError,key+' '+r.error?.message)
    return r.value
  }
  console.log('Mounted',active(),(await slash('bash')).text.slice(0,44))
  assert.deepEqual(active(),['ops_bash','ops_inspect_local_file','ops_load_sdk','ops_status'])
  const initial=await invoke('status',{})
  assert.equal(initial.available.length,17)
  assert.deepEqual(initial.active,[])
  assert.deepEqual(initial.nextActive,[])
  assert.equal(initial.bash,true)
  ctx.emit('agent/inbox/claimed',{agent,turn:1,message:{role:'user',source:{kind:'user'},
    content:[{type:'text',text:'关联多份日志并提取字段'}]}})
  await change()
  assert.equal(active().length,4)
  assert.deepEqual((await invoke('status',{})).nextActive,[])
  await group('logs')
  assert.deepEqual((await invoke('status',{})).active,['logs'])
  writeFileSync('sample.log','ok=true id=1\nok=false id=2\n')
  const record=await invoke('logs',{path:'sample.log',where:['ok=false'],fields:['id']})
  assert.deepEqual(record.data.items,[{path:'sample.log',line:2,fields:{id:'2'}}])
  await slash('reset')
  await change()
  assert.deepEqual((await invoke('status',{})).active,[])
  async function group(...tools) {
    const prior=active()
    const r=await invoke('load_sdk',{tools})
    assert.equal(r.data?.nextTurn,true,JSON.stringify(r))
    assert.deepEqual(active(),prior)
    await change()
    for(const t of tools) assert(active().includes('ops_'+t))
    assert.equal(active().length,tools.length+4)
  }
  const defs=ctx.tools.definitions(agent,set)
  const system=await ctx.systemPrompt.assemble({scope:agent,agent,toolSet:set})
  const sdk=system.sections.find(s=>s.name==='tools:sdk').text
  const bare=executor.renderSdk(defs.filter(d=>!d.name.startsWith('ops_')))
  const {rewriteGuide}=await import('../src/flow.mjs')
  const {compactSdk}=await import('../src/compact.mjs')
  const overhead=sdk.length-rewriteGuide('tools:sdk',compactSdk(bare)).length
  console.log('Base SDK marginal chars',overhead)
  assert(sdk.includes('ops_bash: {')&&!sdk.includes('  ops_read_pdf: {'))
  assert((await slash('')).text.includes(String(sdk.length)))
  const sh=(command,opts={})=>invoke('bash',{description:'Check Git Bash',command,...opts})
  // Fixture is confined to this offline process. DSH filters the indexed
  // key on spawn, leaving the count and the harmless test value behind.
  process.env.GIT_CONFIG_COUNT='1'
  process.env.GIT_CONFIG_KEY_0='lean.probe'
  process.env.GIT_CONFIG_VALUE_0='fixture'
  const clean='test -z "${GIT_CONFIG_COUNT+x}" && test -z "${GIT_CONFIG_VALUE_0+x}"'
  const clone='git init -q --bare local-origin && git clone -q local-origin local-copy && git -C local-copy rev-parse --is-inside-work-tree'
  const checked=await sh(clean+' && '+clone)
  assert.equal(checked.exitCode,0,checked.stderr.text.slice(-300))
  assert.equal(checked.stdout.text.trim(),'true')
  const persisted=await sh(clean+' && git -C local-copy rev-parse --is-inside-work-tree',{persistent:true})
  assert.equal(persisted.stdout.text.trim(),'true')
  await sh('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=lean.probe GIT_CONFIG_VALUE_0=kept',{persistent:true})
  assert.equal((await sh('git config --get lean.probe',{persistent:true})).stdout.text.trim(),'kept')
  await slash('reset')
  assert.equal(process.env.GIT_CONFIG_VALUE_0,'fixture')
  const mixed='printf run > must-not-exist; if ($LASTEXITCODE -eq 0) { Get-ChildItem }'
  for (const persistent of [false,true]) await assert.rejects(sh(mixed,{persistent}),/PowerShell.*pwsh/)
  assert(!existsSync(join(root,'must-not-exist')))
  console.log('PASS mixed shell rejected before dispatch, Git clone, persistent config and host isolation')
  let r=await sh('printf "%s" "测试 123"; printf "%s" "warning" >&2; exit 7',{includeDiagnostics:true})
  assert.equal(r.exitCode,7,JSON.stringify(r))
  assert.match(r.stdout.text,/测试 123/)
  assert.match(r.stderr.text,/warning/)
  writeFileSync(join(root,'sample script.sh'),clean+' && git -C local-copy rev-parse --git-dir >/dev/null && printf "%s" "from script"\n')
  r=await invoke('bash',{script_path:'sample script.sh',description:'Check script'})
  assert.match(r.stdout.text,/from script/)
  r=await sh('export LEAN_MARK=it_works',{persistent:true})
  assert.equal(r.status,'completed',JSON.stringify(r))
  assert.equal((await sh('printf %s "$LEAN_MARK"',{persistent:true})).stdout.text,'it_works')
  assert.equal((await sh('printf %s "$LEAN_MARK"')).stdout.text,'')
  if(ctx.get('jobs')){
    r=await sh('printf "%s" "ok"',{run_in_background:true})
    assert.equal(r.kind,'background',JSON.stringify(r))
    assert.ok(r.jobId)
  }
  await group('stat','write_file','edit_file','read_files','diff')
  const path='示例 file.txt'
  const put={path,expectedRevision:'absent',content:'hello\nline2\n'}
  r=await invoke('write_file',put)
  assert.equal(r.status,'completed',JSON.stringify(r))
  assert.notEqual((await invoke('write_file',put)).status,'completed')
  const read=await invoke('inspect_local_file',{path,limit:1})
  assert.equal(read.data.items[0].text,'hello')
  const value=await invoke('stat',{path})
  const expectedRevision=value.data.revision
  assert.equal((await invoke('read_files',{files:[{path}]})).data.items.length,1)
  assert.equal((await invoke('diff',{path,content:'new'})).status,'completed')
  const edits=[{oldText:'hello',newText:'updated'}]
  r=await invoke('edit_file',{path,edits,expectedRevision})
  assert.equal(r.status,'completed',JSON.stringify(r))
  assert.notEqual((await invoke('write_file',{...put,expectedRevision})).status,'completed')
  assert.match(readFileSync(path,'utf8'),/^updated/)
  mode='read-only'
  assert.notEqual((await invoke('write_file',{...put,path:'denied.txt'})).status,'completed')
  assert(!existsSync('denied.txt'))
  mode='danger-full-access'
  await group('copy','move','remove','batch','result')
  const hash=r.data.revision
  const op=(key,from,to)=>invoke(key,{path:from,...to?{to}:{},expectedRevision:hash})
  for(const [key,from,to] of [['copy',path,'copy.txt'],['move','copy.txt','moved.txt'],['remove','moved.txt']]){
    const v=await op(key,from,to)
    assert.equal(v.status,'completed',JSON.stringify(v))
  }
  const entries=[{op:'copy',path,to:'planned.txt'}]
  const saved=await invoke('result',{action:'put',items:entries})
  const ref=saved.data.reference.refId
  const plan=await invoke('batch',{action:'plan',operationsRef:ref})
  assert.equal(plan.status,'completed',JSON.stringify(plan))
  assert(!existsSync('planned.txt'))
  const resumed=await invoke('batch',{action:'resume',id:plan.data.id})
  assert.equal(resumed.data.complete,true)
  assert(existsSync('planned.txt'))
  await group('read_pdf','read_docx','read_table','glob','grep')
  writeFileSync('test.csv','a,b\nhello,2\n')
  assert.equal((await invoke('read_table',{path:'test.csv'})).data.items[0].cells[0],'hello')
  const gp=await invoke('glob',{pattern:['*.txt']})
  assert.equal(gp.status,'completed',JSON.stringify(gp))
  const lines=await invoke('grep',{pattern:'updated'})
  assert.equal(lines.status,'completed',JSON.stringify(lines))
  writeFileSync('events.ndjson','{"n":1}\n{"n":2,"extra":true}\n')
  const logs=await invoke('grep',{path:'events.ndjson',pattern:'.',logFormat:'jsonl',fields:['n'],where:['n=2']})
  assert.equal(logs.status,'completed',JSON.stringify(logs))
  assert.deepEqual(logs.data.items.map(i=>[i.line,i.fields]),[[2,{n:2}]])
  await group('replace')
  const changed=await invoke('replace',{pattern:'updated',replacement:'fresh',glob:['*.txt'],dryRun:true})
  assert.equal(changed.status,'completed',JSON.stringify(changed))
  assert.match(readFileSync(path,'utf8'),/^updated/)
  await slash('reset')
  await change()
  assert.equal(active().length,4)
  assert.equal((await invoke('status',{})).persistent,false)
  const run=async fn=>{
    callback=fn
    const {results}=await executor.execute({agent,signal,toolSet:set,log:{turn:1,step:1},calls:[
      {id:'outer'+ ++seq,name:'run_code',arguments:JSON.stringify({description:'Test the tool snapshot',code:'fixture'})}
    ]})
    const r=results[0].result
    assert(!r.isError,r.error?.message)
    return r.value.result
  }
  assert.equal(await run(async tools=>{
    const v=await tools.ops_load_sdk({tools:['stat']})
    assert.equal(v.status,'completed')
    assert.equal(tools.ops_stat,undefined)
    const selected=await tools.ops_status({})
    assert.deepEqual(selected.active,[])
    assert.deepEqual(selected.nextActive,['stat'])
    return v.data.nextTurn
  }),true)
  await change()
  const activated=await run(async tools=>await tools.ops_status({}))
  assert.deepEqual(activated.active,['stat'])
  assert.deepEqual(activated.nextActive,['stat'])
  assert.equal(await run(async tools=>(await tools.ops_stat({path})).data.revision),hash)
  assert.equal(await run(async tools=>(await tools.ops_bash({description:'Check state',persistent:true,command:'printf "roundtrip"'})).stdout.text),'roundtrip')
  const unguard=ctx.tools.guard(ex=>ex.name==='pwsh'?'native-denied':undefined)
  await assert.rejects(sh('printf "denied"'),/native-denied/)
  await assert.rejects(sh('printf "denied"',{persistent:true}),/native-denied/)
  unguard()
  await slash('off')
  await change()
  assert.equal(active().length,0)
  await slash('on')
  await change()
  assert.equal(active().length,4)
  set.dispose()
  console.log('PASS native scoped registration, Bash, SDK, file guards, batch, search, table, reset, on/off')
} finally {
  process.chdir(original)
  try {if(ctx) await ctx.fiber.dispose()} finally {rmSync(root,{recursive:true,force:true,maxRetries:3})}
}
