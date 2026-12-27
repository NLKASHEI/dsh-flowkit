import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/index.mjs'
import { planPreview, mountBudget, sourceRead } from '../src/budget.mjs'

test('budget preserves complete numbered lines and gives an exact first page for recovery', () => {
  const rows = Array.from({length:410}, (_,i)=>'sample.ts:'+(i+1)+': 示例文本 🐋 '+'.'.repeat(i%32))
  for (const separator of ['\n','\r\n']) for (const eof of [separator,'']) {
    const text = rows.join(separator) + eof
    const {end,start,first,last,lines,limit} = planPreview(text)
    assert.equal(lines,rows.length)
    assert.equal(text.slice(0,end), rows.slice(0,first-1).join(separator)+separator)
    assert.equal(text.slice(start), rows.slice(last).join(separator)+eof)
    assert.equal(text.slice(end,start), rows.slice(first-1,last).join(separator)+separator)
    assert(end+text.length-start+1024 <= 8000)
    assert(limit > 0 && first+limit-1 <= last)
    assert(rows.slice(first-1,first-1+limit).join(separator).length <= 6000)
  }
})

test('short, structured, native omissions and unreadable ranges retain the original', () => {
  const line = 'sample entry\n'
  for (const text of [
    line.repeat(615), line.repeat(1000)+'Full formatted result stored at: host',
    line.repeat(600)+'x'.repeat(2001)+'\n'+line.repeat(600),
    'x'.repeat(10000), 'x'.repeat(2000001),
    line.repeat(900)+'\0', line.repeat(900)+'\ud800',
    JSON.stringify({items:Array(500).fill({text:'a'})},null,2),
    JSON.stringify(Array(600).fill({text:'b'}),null,2),
  ]) assert.equal(planPreview(text),undefined)
})

test('budget disabled mounts no listeners; counters are independent snapshots', () => {
  const agent = {}
  const stats = mountBudget({on:()=>assert.fail('disabled')},{budget:false})
  stats(agent).count = 99
  assert.deepEqual(stats(agent),{count:0,before:0,after:0,saved:0})
  stats.reset(agent)
  assert.equal(stats(agent).saved,0)
})

function sources(n, ext='mjs') {
  return Array.from({length:n},(_,k)=>{
    const path='src/code-'+k+'.'+ext
    const lines=Array.from({length:24},(_,i)=>({number:i+1,text:('const line'+i+' = '+k+';').padEnd(31,' ')}))
    const read={path,offset:1,totalLines:lines.length,lines}
    return {read,doc:sourceRead(read),text:'--- '+path+' ---\n'+lines.map(l=>l.text).join('\n')}
  })
}

test('short multi-source returns survive; single reads, logs and incomplete reads remain capped',()=>{
  const files=sources(14)
  const text=files.map(f=>f.text).join('\n\n')
  assert(text.length>11000 && text.length<11500)
  assert.equal(planPreview(text,files.map(f=>f.doc)),undefined)
  assert(planPreview(text,[files[0].doc]))
  assert(planPreview(text,[files[0].doc,files[0].doc]))
  assert.equal(sources(1,'log')[0].doc,undefined)
  assert.equal(sourceRead({...files[0].read,offset:2}),undefined)
  assert.equal(sourceRead({...files[0].read,totalLines:30}),undefined)
  const {path,offset,totalLines,lines}=files[0].read
  const inspected={path,offset,lineCount:totalLines,view:'text',items:lines.map(l=>({line:l.number,text:l.text}))}
  assert.deepEqual(sourceRead(inspected),files[0].doc)
  assert.equal(sourceRead({...inspected,view:'hex'}),undefined)
  assert.equal(sourceRead({...inspected,truncated:true}),undefined)
  assert(!JSON.stringify(files[0].doc).includes('code-0'))
})

test('reordered source reads yield complete file cuts with exact, numeric-only recovery ranges',()=>{
  const files=sources(24)
  const docs=files.map(f=>f.doc).reverse()
  const numbered=files.map(({read})=>'===== '+read.path+' =====\n'+read.lines.map(l=>l.number+'\t'+l.text).join('\n')).join('\n')
  assert.match(planPreview(numbered,docs).files,/^\d+=/)
  for(const sep of ['\n','\r\n']) {
    const text=files.map(f=>f.text).join('\n\n').replaceAll('\n',sep)
    const plan=planPreview(text,docs)
    assert.match(plan.files,/^\d+=\d+–\d+(、\d+=\d+–\d+)*$/)
    const rows=text.split(sep)
    for(const item of plan.files.split('、')) {
      const [id,a,b]=item.split(/[=–]/).map(Number)
      assert.equal(rows.slice(a-1,b).join('\n'),files[id-1].text)
    }
    assert.equal(rows.slice(plan.first-1,plan.last).join(sep)+sep,text.slice(plan.end,plan.start))
    assert(plan.end+text.length-plan.start+1024<=13000)
    assert.equal(planPreview(text.replace('const line1','modified'),docs).files,undefined)
    assert.equal(planPreview(text.replace('code-0.mjs','forged.mjs'),docs).files,undefined)
  }
})

test('preview is independently switchable and limited to interactive root agents',async()=>{
  const hooks={}, agent={session:{header:{id:'root'}}}, child={parent:agent,session:{header:{id:'child'}}}
  let command, writes=0
  const store={saveText:async({content})=>{
    writes++
    return {locator:'file.txt',bytes:Buffer.byteLength(content),retrievalHint:'read'}
  }}
  apply({on:(name,fn)=>(hooks[name]??=[]).push(fn),
    get:key=>key==='spillStore'?store:key==='tools'?{executable:()=>true}:undefined,
    inject:(_,fn)=>fn({commands:{register:c=>command=c}})},
    {progress:false,flow:false,compat:false,compact:false})
  const run=async agent=>{
    const exec={agent,token:Symbol(),name:'run_code'}
    const result={value:{logs:[]},content:[{type:'text',text:'line of text\n'.repeat(700)}]}
    for (const fn of hooks['tools/result']) fn({agent,token:Symbol(),parent:exec.token,name:'read'},{content:[]})
    const out=await hooks['tools/post-execute'][0](exec,result,async()=>({kind:'accept'}))
    for (const fn of hooks['tools/result']) fn(exec,{...result,...out})
    return out.content?.[0].text
  }
  for(const who of [agent,child]) await hooks['system-prompt/assemble'][0]({},{agent:who},async()=>({sections:[]}))
  assert.equal(await run(child),undefined)
  assert.match(await run(agent),/只读回传预览/)
  assert.match(command.handler({agent}).text,/只读预览 1 次/)
  command.handler({agent,rawInput:'off'})
  assert.equal(await run(agent),undefined)
  assert.equal(writes,1)
})

test('new PTC previews require a live read binding and complete host output',async()=>{
  const agent={session:{header:{id:'root'}}}, toolStep={agent}, hooks={}
  const read={name:'read'}
  let live=[read], saves=0
  const root={declaredBy:step=>step===toolStep,bindings:(_,step)=>step?[read]:live}
  const tools={selectBaseRoot:()=>root}
  const spillStore={saveText:async({content})=>{
    saves++
    return {locator:'file.txt',bytes:Buffer.byteLength(content),retrievalHint:'read'}
  }}
  mountBudget({on:(key,fn)=>hooks[key]=fn,get:key=>({tools,spillStore})[key]})
  const run=async (step,outputTruncated)=>{
    const exec={agent,token:Symbol(),name:'run_code',toolStep:step}
    hooks['tools/result']({agent,token:Symbol(),parent:{token:exec.token,host:root},name:'read'},{content:[]})
    const result={value:{logs:[],outputTruncated},content:[{type:'text',text:'line of text\n'.repeat(700)}]}
    const out=await hooks['tools/post-execute'](exec,result,async()=>({kind:'accept'}))
    return out.content?.[0].text
  }
  assert.match(await run(toolStep),/只读回传预览.*inspect\(await tools\.read\(/)
  assert.equal(await run(toolStep,true),undefined)
  assert.equal(await run({agent}),undefined)
  live=[{...read}]
  assert.equal(await run(toolStep),undefined)
  assert.equal(saves,1)
})
