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

test('modern recipes inspect visible output and only use complete fenced bindings',async()=>{
  const inspect='declare function inspect(...values: unknown[]): void;'
  const block=key=>'Available `run_code` tool `'+key+'`:\n```ts\ntools.'+key+': (args: {}) => Promise<string>\n```'
  const text=[body,inspect,block('read'),block('grep').replace('tools.grep','tools.other')].join('\n\n')
  const sdk=[{name:'tools:sdk',text}]
  assert.doesNotMatch(workflow(sdk),/grep/)
  assert.deepEqual(availableExamples([{name:'tools:sdk',text:text.replace(body,'REPL')}]),[])
  const legacyShape=sections(['read'],body+'\n'+inspect)
  const recipes=availableExamples(sdk)
  assert.deepEqual(recipes,availableExamples(legacyShape))
  assert.equal(recipes.length,1)
  const shown=[]
  const sample=new (async()=>{}).constructor('tools','inspect',recipes[0])
  await sample({read:async()=>({lines:[{number:1,text:'yes'}],totalLines:1})},x=>shown.push(x))
  assert.deepEqual(shown[0].map(x=>x.text),['1 yes','1 yes'])
  assert.match(workflow(sections(['ops_grep'],body+'\n'+inspect)),/inspect\(await tools\.ops_grep/)
  const [image]=availableExamples(sections(['glob','read_image'],body+'\n'+inspect))
  const display=new (async()=>{}).constructor('tools','inspect',image)
  const png={width:32,height:24}
  await display({glob:async()=>({paths:['a.png']}),read_image:async()=>({path:'a.png',image:png})},x=>shown.push(x))
  assert.equal(shown[1],png)
  assert.equal(shown[2].found,1)
})
test('only offer recipes that match the active tools and program mode',()=>{
  const full=sections(['glob','read','grep','pwsh','job_output','read_image','job_list','edit'])
  assert.deepEqual(availableExamples(full),[inspectRecipe,searchRecipe,checkRecipe,imageRecipe,jobsRecipe])
  assert.deepEqual(availableExamples(sections(['read'])),[inspectRecipe])
  assert.deepEqual(availableExamples(sections(['read','grep'],'REPL')),[])
  assert.equal(workflow(sections(['grep'])), '')
  assert.doesNotMatch(workflow(sections(['read','grep'],'REPL')),/run_code|pwsh/)
  assert.match(workflow(full),/allSettled/)
  assert.doesNotMatch(workflow(full),/todo_write/)
  assert.match(workflow(sections(['todo_write'])),/todo_write.*完整清单/)
  assert.doesNotMatch(workflow(sections(['read','edit'])),/grep|allSettled|pwsh/)
})
test('search deduplicates, limits the sample and retains partial failures',async()=>{
  const matches=['a','a','b','c','d','e'].map((path,i)=>({path,lineNumber:i+1}))
  const reads=[]
  const result=await run(searchRecipe,{
    grep:async arg=>{assert.equal(arg.pattern,'TODO|FIXME');return {matches}},read:async args=>{
      reads.push(args)
      if(args.file_path==='b') throw new Error('blocked')
      return {lines:[{number:args.offset,text:'context'}],totalLines:100}
    }
  })
  assert.equal(result.files,5)
  assert.equal(result.matches,6)
  assert.equal(result.sample.length,4)
  assert.deepEqual(reads[0],{file_path:'a',offset:1,limit:7})
  assert.equal(reads.length,4)
  assert.equal(result.moreRanges,1)
  assert.equal(result.sample[0].text,'1 context')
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
    assert.deepEqual(await run(checkRecipe,{pwsh:async()=>({...handle,output:'x'.repeat(5000)})}),handle)
  }
})
test('search merges unsorted nearby hits and retains distant ranges in the same file',async()=>{
  const reads=[]
  const matches=[201,10,12,10,18].map(lineNumber=>({path:'a',lineNumber}))
  const result=await run(searchRecipe,{
    grep:async()=>({matches}),
    read:async args=>{
      reads.push(args)
      return {lines:[{number:args.offset,text:'x'.repeat(5000)}],totalLines:230}
    }
  })
  assert.deepEqual(reads,[{file_path:'a',offset:7,limit:15},{file_path:'a',offset:198,limit:7}])
  assert.equal(result.files,1)
  assert.equal(result.moreRanges,0)
  assert.ok(result.sample.every(x=>x.clipped && x.text.length<=1600))
})
test('read example compacts each file and retains individual failures',async()=>{
  const result=await run(inspectRecipe,{read:async ({file_path,offset,limit})=>{
    assert.equal(offset,1)
    assert.equal(limit,40)
    if(file_path==='README.md')throw new Error('x'.repeat(1000))
    return {lines:[{number:1,text:'{}'}],totalLines:1}
  }})
  assert.equal(result[0].error.length,300)
  assert.equal(result[1].text,'1 {}')
})
test('flow separates SDK capabilities, continuation conventions and validation coverage',()=>{
  const base=workflow(sections(['read','grep','edit','pwsh','ops_status','ops_load_sdk']))
  assert.match(base,/多关键词/)
  assert.match(base,/4 项/)
  assert.match(base,/nextActive/)
  assert.doesNotMatch(base,/优先原生|首批检查|ops_logs|ops_grep|ops_read_files/)
  assert.match(base,/语法检查.*实际运行/)
  assert.match(base,/exitCode/)
  assert.doesNotMatch(base,/ops_batch|ops_result|ops_bash|ops_read_files|job_output|data.nextIndex|continuation/)
  const search=workflow(sections(['ops_grep']))
  assert.match(search,/scanComplete.*pageComplete.*continuation/)
  assert.doesNotMatch(search,/ops_load_sdk|ops_read_files|nextIndex/)
  const files=workflow(sections(['ops_read_files']))
  assert.match(files,/ops_read_files.*data.nextIndex/)
  assert.doesNotMatch(files,/continuation/)
  assert.match(workflow(sections(['ops_batch'])),/plan.*resume/)
  assert.match(workflow(sections(['ops_read_pdf'])),/文字层.*\n.*data.nextOffset/)
  assert.doesNotMatch(workflow(sections(['ops_read_table'])),/PDF|continuation|nextIndex/)
  assert.doesNotMatch(workflow(sections(['ops_status'])),/ops_batch|data.nextOffset/)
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

test('tool guidance distinguishes shell scope and advertises only active log fields',()=>{
  const names=['grep','read','ops_load_sdk','write']
  const guide=workflow(sections(names))
  assert.match(guide,/workdir/)
  assert.match(guide,/复用现有校验/)
  assert.doesNotMatch(guide,/logFormat/)
  assert.match(workflow(sections([...names,'ops_grep'])),/logFormat.*invalidRows/)
})

test('shell choice and Git exception follow declared tools and platform',()=>{
  const before=process.env.GIT_CONFIG_COUNT
  try {
    delete process.env.GIT_CONFIG_COUNT
    const shell=sections(['ops_bash','pwsh'])
    const guide=workflow(shell)
    if(process.platform==='win32') assert.match(guide,/^Windows 命令首选原生 pwsh/)
    else assert.doesNotMatch(guide,/Windows/)
    assert.match(guide,/ops_bash 仅用 Bash 语法.*persistent:true/)
    assert.doesNotMatch(guide,/Git 临时配置/)
    process.env.GIT_CONFIG_COUNT='1'
    assert.match(workflow(shell),/Git 临时配置缺键/)
    assert.doesNotMatch(workflow(sections(['pwsh'])),/ops_bash|Git 临时配置/)
    assert.doesNotMatch(workflow(sections(['ops_bash'])),/pwsh/)
  } finally {
    if(before===undefined) delete process.env.GIT_CONFIG_COUNT
    else process.env.GIT_CONFIG_COUNT=before
  }
})
test('combine related operations only in PTC, pair checklist with verified work',()=>{
  const names=['read','grep','write','todo_write']
  const guide=workflow(sections(names))
  assert.match(guide,/同一 run_code.*成功再执行依赖项/)
  assert.match(guide,/todo_write.*随操作.*只勾已核验项/)
  assert.match(guide,/反例.*单一条件.*旧版因目标缺陷失败.*相邻边界.*收尾/)
  assert.doesNotMatch(workflow(sections(names,'REPL')),/run_code|await|allSettled/)
})
test('active log example is executable and limited to the available SDK mode',async()=>{
  const guide=workflow(sections(['ops_grep']))
  const [snippet]=guide.match(/await tools\.ops_grep\(.+?\)/)
  const args=await run('return '+snippet,{ops_grep:async args=>args})
  assert.deepEqual(args,{path:'app.log',pattern:'.',logFormat:'kv',where:['level=error'],fields:['id']})
  assert.match(guide,/jsonl.*行号.*line.*truncatedInLine.*data.invalidRows.*data.nextAction/)
  assert.doesNotMatch(workflow(sections(['ops_grep'],'REPL')),/await tools/)
})

test('stock read guide matches the newer range wording but leaves overrides intact',()=>{
  const read='Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.'
  assert.match(rewriteGuide('tool:read',read),/单文件.*read.*offset.*limit/)
  assert.equal(rewriteGuide('tool:read',read+'!'),read+'!')
})

test('logs sample uses the compact signature on both PTC runtimes',async()=>{
  const inspect='declare function inspect(...values: unknown[]): void;'
  const guide=workflow(sections(['ops_logs'],body+'\n'+inspect))
  const [call]=guide.match(/inspect\(await tools\.ops_logs\(.+?\)\)/)
  let shown
  const tools={ops_logs:async args=>args}
  await new (async()=>{}).constructor('tools','inspect',call)(tools,v=>shown=v)
  assert.deepEqual(shown,{path:'app.log',where:['level=error'],fields:['id']})
  const legacy=workflow(sections(['ops_logs']))
  assert.deepEqual(await run(legacy.match(/return await tools\.ops_logs\(.+?\)/)[0],tools),shown)
  assert.doesNotMatch(guide,/ops_grep|logFormat|outputMode/)
  assert.match(guide,/data.keys.*line.*invalidRows/)
  assert.doesNotMatch(workflow(sections(['read'])),/ops_logs/)
})
