import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/index.mjs'
import { rewriteGuide, workflow, availableExamples, searchRecipe, inspectRecipe, checkRecipe, imageRecipe, jobsRecipe } from '../src/flow.mjs'

const body='the body of an async TypeScript function'
const sections=(keys,mode=body)=>[{name:'tools:sdk', text:mode+'\ninterface ToolArgsMap {\n'+keys.map(k=>'  '+k+': {};').join('\n')+'\n}\n\n'}]
const run=(program,tools)=>new (async()=>{}).constructor('tools',program)(tools)

test('custom instructions and unknown SDK preambles stay literal',()=>{
  for(const key of ['tool:read','tools:sdk','tool:jobs','tool:pwsh','custom']){
    const text='Workspace-specific instructions.\nProgram-only SDK bindings:\nKeep literal.'
    assert.equal(rewriteGuide(key,text),text)
  }
})
test('only offer recipes that match the active tools and program mode',()=>{
  const full=sections(['glob','read','grep','pwsh','job_output','read_image','job_list','edit'])
  assert.deepEqual(availableExamples(full),[inspectRecipe,searchRecipe,checkRecipe,imageRecipe,jobsRecipe])
  assert.deepEqual(availableExamples(sections(['read'])),[inspectRecipe])
  assert.deepEqual(availableExamples(sections(['read','grep'],'REPL')),[])
  assert.equal(workflow(sections(['grep'])), '')
  assert.doesNotMatch(workflow(sections(['read','grep'],'REPL')),/run_code|pwsh/)
  assert.match(workflow(full),/allSettled/)
  assert.doesNotMatch(workflow(sections(['read','edit'])),/grep|allSettled|pwsh/)
})
test('search deduplicates, limits the sample and retains partial failures',async()=>{
  const matches=['a','a','b','c','d','e'].map((path,i)=>({path,lineNumber:i+1}))
  const result=await run(searchRecipe,{
    grep:async()=>({matches}),read:async args=>{
      if(args.file_path==='b') throw new Error('blocked')
      return args
    }
  })
  assert.equal(result.files,5)
  assert.equal(result.matches,6)
  assert.equal(result.sample.length,4)
  assert.deepEqual(result.sample[0],{file_path:'a',offset:1,limit:7})
  assert.match(result.sample[1].error,/blocked/)
})
test('shell distinguishes foreground errors from background handles',async()=>{
  const result={kind:'foreground',exitCode:1,timedOut:false,aborted:false,
    stdout:{text:'a'.repeat(2020)},stderr:{text:'failure'}}
  const out=await run(checkRecipe,{pwsh:async()=>result})
  assert.equal(out.exit,1)
  assert.equal(out.out.length,2000)
  assert.equal(out.truncated,true)
  assert.equal(out.err,'failure')
  for (const kind of ['promoted','background']){
    const handle={kind,jobId:'demo'}
    assert.equal(await run(checkRecipe,{pwsh:async()=>handle}),handle)
  }
})
test('image and job examples extract only the selected details',async()=>{
  assert.deepEqual(await run(imageRecipe,{glob:async()=>({paths:[]})}),{found:0})
  assert.deepEqual(await run(imageRecipe,{glob:async()=>({paths:['a.png','b.png']}),
    read_image:async({file_path})=>({path:file_path,image:{width:1,height:2,bytes:8}})}),
      {found:2,path:'a.png',width:1,height:2})
  const job={id:'1',status:'running',label:'demo'}
  assert.deepEqual(await run(jobsRecipe,{job_list:()=>[{...job,extra:'hidden'}]}),[job])
})
test('meter is per agent, handles interleaved runs and never observes payloads',async()=>{
  const hooks={}, first={}, other={}
  let cmd
  apply({on:(key,f)=>hooks[key]=f,inject:(_,fn)=>fn({commands:{register:c=>cmd=c}})})
  for (const agent of [first,other]) {
    const base={sections:sections(['read'])}
    await hooks['system-prompt/assemble'](base,{agent},async()=>base)
  }
  const show=(agent,rawInput='')=>cmd.handler({agent,rawInput}).text
  const report=(name,id,nested,isError=false)=>hooks['tools/result']({
    agent:first,rootCallId:id,name,...nested?{parent:{}}:{},
    get arguments(){throw Error('unexpected argument access')}
  },{isError,get content(){throw Error('unexpected content access')}})
  report('read',1,true)
  report('read',2,true,true)
  report('grep',1,true)
  report('run_code',2,false)
  report('run_code',1,false)
  report('other',3,false)
  assert.match(show(first),/run_code 2 次，子调用 3 次（其中读文件 2 次），单次最多 2 个子调用。其他直接调用 1 次，错误结果共 1 个/)
  assert.doesNotMatch(show(other),/run_code/)
  assert.ok(show(first,'examples').includes(inspectRecipe))
  show(first,'off')
  assert.match(show(first),/关闭/)
  show(first,'on')
  assert.doesNotMatch(show(first),/run_code/)
})
