import test from 'node:test'
import assert from 'node:assert/strict'
import {mountBudget} from '../src/budget.mjs'
import {summarizeTestReport} from '../src/test-report.mjs'

function sample() {
  const names=Array.from({length:17},(_,i)=>'✖ example '+i+' fails (2.1ms)')
  const totals=['ℹ tests 18','ℹ suites 0','ℹ pass 1','ℹ fail 17','ℹ cancelled 0',
    'ℹ skipped 0','ℹ todo 0','ℹ duration_ms 319.5']
  const stack=Array.from({length:9},(_,i)=>'      at Test.run (node:internal/test_runner/test:100:'+i+')')
  const blocks=names.map((name,i)=>[
    '', 'test at tests/example.test.mjs:'+(i+1)+':1', name,
    i ? '  AssertionError [ERR_ASSERTION]: not equal' : '  TypeError [ERR_INVALID_RETURN_VALUE]: invalid result',
    ...stack.slice(0,-1), stack.at(-1)+' {', "    code: 'ERR_ASSERTION',",
    '    actual: 41,','    expected: 42,',"    operator: 'strictEqual',","    diff: 'simple'",'  }',
  ])
  return ['✔ control (1ms)',...names,...totals,'','✖ failing tests:',...blocks.flat(),''].join('\n')
}

test('spec keeps every failure once, all totals, locations and error types across LF and CRLF',()=>{
  const text=sample()
  const summary=summarizeTestReport(text)
  assert.equal(summarizeTestReport(text.replaceAll('\n','\r\n')),summary)
  assert(summary.length<=6800 && summary.endsWith('\n'))
  for(const line of text.split('\n').filter(l=>l.startsWith('ℹ'))) assert(summary.includes(line))
  for(let i=0;i<17;i++) {
    assert.equal(summary.split('✖ example '+i+' fails').length,2)
    assert(summary.includes('test at tests/example.test.mjs:'+(i+1)+':1'))
  }
  assert.match(summary,/TypeError \[ERR_INVALID_RETURN_VALUE\]/)
  assert.match(summary,/AssertionError \[ERR_ASSERTION\]/)
  assert.match(summary,/actual: 41,\n    expected: 42,/)
  assert.doesNotMatch(summary,/node:internal/)
})

test('foreign, incomplete, noisy, inconsistent and unsafe reports pass through',()=>{
  const s=sample()
  for(const input of [null,'',s.slice(0,7999),s.slice(0,-1),s.slice(0,-4),s+s,'TAP version 13\n'+s,
    s.replace('ℹ fail 17','ℹ fail 16'),s.replace('ℹ pass 1','ℹ pass 0'),s.replace('ℹ todo 0','ℹ todo 1'),
    s.replace('example 1 fails','other failure'),s.replace('✖ failing tests:','unexpected'),
    s.replace('test at tests','test at tests\noutput\ntest at tests'),s.replace('    actual:','noise\n    actual:'),
    s.replace('    actual:','    Warning: unrelated\n    actual:'),s.replace('    actual:','    \x1b[31mred'),
    s.replace('    actual:','    '+'x'.repeat(2001)),s.replace('    actual:','    \0'),
    s.replaceAll('    actual:', '    '+'y'.repeat(500))]) {
    assert.equal(summarizeTestReport(input),undefined)
  }
})

test('mixed test output requires matching native stdout, policy approval and recovery',async()=>{
  const stdout=sample(), label='wrote spec file\nexit=1\n', display=label+stdout+'done'
  async function run({cmd='node --test',other='edit',value,wrapper=display,decision={kind:'accept'},
      extra={},read=true,store=true}={}) {
    const hooks={},agent={session:{header:{id:'test'}}},root={agent,token:Symbol(),name:'run_code'}
    const stats=mountBudget({on:(key,fn)=>hooks[key]=fn,get:key=>key==='tools'?{executable:()=>read}:
      store?{saveText:async({content})=>({locator:'test.txt',bytes:Buffer.byteLength(content),retrievalHint:'read'})}:undefined})
    const child=(name,result)=>hooks['tools/result']({agent,parent:root.token,token:Symbol(),name,arguments:{command:cmd}},result)
    const shell={value:{kind:'foreground',exitCode:1,stdout:{text:stdout,truncated:false},stderr:{text:'',truncated:false},...value},
      content:[{type:'text',text:stdout+'[exit code: 1]'}],...extra}
    child(other,other==='pwsh'?shell:{content:[{type:'text',text:'ok'}]})
    child('pwsh',shell)
    const input={value:{logs:[wrapper]},content:[{type:'text',text:wrapper}]}
    const out=await hooks['tools/post-execute'](root,input,async()=>decision)
    assert.equal(input.content[0].text,wrapper)
    hooks['tools/result'](root,{...input,...out})
    if(out===decision) assert.equal(stats(agent).count,0)
    else assert.equal(stats(agent).tests,1)
    return out===decision?undefined:out.content[0].text
  }
  const summary=await run()
  assert(summary.startsWith(label+'[测试报告摘要') && summary.endsWith('\ndone'))
  assert.match(summary,/"offset":3/)
  for(const options of [
    {cmd:'node --test; echo more'}, {cmd:'echo node --test'}, {other:'pwsh'}, {other:'custom'},
    {value:{kind:'background'}}, {value:{exitCode:0}}, {value:{timedOut:true}}, {value:{aborted:true}},
    {value:{stdout:{text:stdout,truncated:true}}}, {value:{stderr:{text:'warning'}}},
    {value:{sandbox:{denied:true}}}, {value:{sandbox:{enforcement:'partial'}}},
    {wrapper:display.replace('actual: 41','actual: 99')}, {extra:{isError:true}}, {extra:{content:[]}},
    {decision:{kind:'reject'}},{decision:{kind:'accept',content:[]}}, {store:false}, {read:false}
  ]) assert.equal(await run(options),undefined)
})
