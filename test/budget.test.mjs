import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/index.mjs'
import { planPreview, mountBudget } from '../src/budget.mjs'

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
