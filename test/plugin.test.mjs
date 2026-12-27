import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, clarifyNotice } from '../src/index.mjs'
import { progressText, scopeText } from '../src/session.mjs'
import { compactSdk } from '../src/compact.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const notice = { role:'user', source:{kind:'user-approval'}, id:'synthetic',
  content:[{type:'text',text:'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".'}] }
const reverse = { ...notice,content:[{type:'text',text:'The approval policy changed from "never" to "ask" (changed by the user).'}] }
function plugin(config) {
  const hooks = new Map()
  apply({on:(k,f)=>hooks.set(k,f)},config)
  return (key, original, ctx={agent:{session:{header:{}}}}) => {
    const fn = hooks.get(key)
    if (!fn) return original
    return key==='agent/pre-step' ? fn({}, async()=>original) : fn(original,ctx, async()=>original)
  }
}
test('/flowkit and /lean accept the same arguments and share session state', async () => {
  const commands = new Map(), agent = { session: {} }
  const ctx = {
    on() {},
    inject([service], setup) {
      if (service === 'commands') setup({ commands: { register: c => commands.set(c.name, c) } })
    }
  }
  apply(ctx)
  const run = (name, rawInput) => commands.get(name).handler({ agent, rawInput })
  for (const input of ['', 'status', 'examples', 'bash', 'reset', 'off', 'on', 'unknown']) {
    const result = await run('flowkit', input)
    assert.equal(result.kind, input === 'unknown' ? 'error' : 'success')
    assert.deepEqual(await run('lean', input), result)
  }
  await run('lean', ' off ')
  assert.match((await run('flowkit')).text, /已关闭/)
  await run('flowkit', 'on')
  assert.match((await run('lean')).text, /DSH FlowKit 已加载/)
  commands.clear()
  apply(ctx, { command: false })
  assert.equal(commands.size, 0)
})
test('only generated approval notices change and original messages stay intact',async()=>{
  const original=structuredClone(notice)
  const user={...notice,source:{kind:'user'}}
  const runtime={...notice,source:{kind:'runtime-context'}}
  const result={kind:'enter',messages:[notice,user,runtime,reverse],startsRequestSeries:true}
  const run=plugin()
  const after=await run('agent/pre-step',result)
  assert.equal(after.messages.length,4)
  assert.equal(after.messages[1],user)
  assert.equal(after.messages[2],runtime)
  assert.equal(after.messages[0].id,notice.id)
  assert.equal(after.startsRequestSeries,true)
  assert.match(after.messages[0].content[0].text,/ask → never.*进度汇报/)
  assert.match(after.messages[3].content[0].text,/never → ask/)
  assert.deepEqual(notice,original)
  assert.equal(await run('agent/pre-step',after),after)
  for(const x of [null,{}, {...notice,content:[]},{...notice,content:[...notice.content,...notice.content]},
    {...notice,content:[{type:'text',text:'unrecognized notice'}]}]) assert.equal(clarifyNotice(x),x)
  const rejected={kind:'reject',messages:[notice]}
  assert.equal(await run('agent/pre-step',rejected),rejected)
})
test('progress is single, scoped, and preserves custom sections, contexts and tools',async()=>{
  const run=plugin()
  const sections=[{name:'custom:persona',text:'Keep exactly as written.'}]
  const base={sections,contexts:[{name:'approval:policy',text:'unchanged'}],tools:[{}]}
  const out=await run('system-prompt/assemble',base)
  assert.equal(out.sections.length,2)
  assert.equal(out.sections[0],sections[0])
  assert.equal(out.contexts,base.contexts)
  assert.equal(out.tools,base.tools)
  assert.equal((await run('system-prompt/assemble',out)).sections.length,2)
  assert.equal(await run('system-prompt/assemble',base,{agent:{session:{header:{delegationDepth:1}}}}),base)
  for(const name of ['tool:structured_output','tool:report','progress-updates:policy']) {
    const shape={sections:[{name,text:'x'}]}
    assert.equal(await run('system-prompt/assemble',shape),shape)
  }
})
test('native progress guidance keeps only the extra cadence and scope rules',async()=>{
  const assemble='system-prompt/assemble'
  const run=plugin()
  const native={name:'behavior:progress-updates',text:'Send updates before starting and at natural checkpoints.',order:1100}
  const base={sections:[native]}
  const out=await run(assemble,base)
  assert.equal(out.sections[0],native)
  assert.equal(out.sections.length,2)
  const extra=out.sections[1].text
  assert(extra.includes(scopeText))
  assert(!extra.includes(progressText))
  assert.match(extra,/合并.*静默.*频率/)
  assert.equal(await run(assemble,out),out)
  assert.equal(await run(assemble,base,{agent:{parent:{}}}),base)
  assert.equal(await run(assemble,base,{agent:{},outputSchema:{}}),base)
  assert.equal(await plugin({progress:false})(assemble,base),base)
  const cadence=(await plugin({flow:false})(assemble,base)).sections[1].text
  assert.equal(extra,scopeText+'\n'+cadence)
  for (const sections of [[],[{...native,text:'  '}],[{...native,name:'custom:progress-updates'}]]) {
    assert.equal((await run(assemble,{sections})).sections.at(-1).text,scopeText+'\n'+progressText)
  }
})
test('native progress does not disable timed reminders or their counters',async()=>{
  const hooks={},commands={},agent={session:{header:{}}}
  apply({on:(name,fn)=>hooks[name]=fn,inject:(_,fn)=>fn({commands:{register:c=>commands[c.name]=c}})},
    {compat:false})
  const base={sections:[{name:'behavior:progress-updates',text:'Send updates at checkpoints.'}]}
  await hooks['system-prompt/assemble'](base,{agent},async()=>base)
  const step=n=>hooks['agent/pre-step']({agent,turn:1,step:n},async()=>({kind:'enter',messages:[]}))
  await step(1)
  hooks['session/event'](agent.session,{type:'assistant/message',time:Date.now()-60000,
    data:{turn:1,step:1,message:{content:[{type:'text',text:'开始核对'},{type:'tool-call'}]}}})
  assert.equal((await step(2)).messages.at(-1)?.source.kind,'dsh-flowkit')
  assert.match(commands.flowkit.handler({agent}).text,/进度提醒 1 次，带可见正文的工具步骤 1 次/)
})
test('step declarations feed native guidance and additions have explicit section order',async()=>{
  const run=plugin()
  const ctx={agent:{session:{header:{}}},toolStep:{declarations:[{name:'todo_write'}]}}
  const base={sections:[{name:'tools:sdk',text:'custom',order:7200}]}
  const out=await run('system-prompt/assemble',base,ctx)
  assert.match(out.sections[1].text,/todo_write/)
  assert.deepEqual(out.sections.map(s=>s.order),[7200,7201,7202])
  assert.equal((await run('system-prompt/assemble',out,ctx)).sections.length,3)
})
test('flags let users disable each transformation', async()=>{
  const base={sections:[]}, step={kind:'enter',messages:[notice]}
  for(const config of [{enabled:false},{progress:false,approval:false,compact:false}]){
    const run=plugin(config)
    assert.equal(await run('system-prompt/assemble',base),base)
    assert.equal(await run('agent/pre-step',step),step)
  }
})
test('unknown formats and alias collisions stay untouched',()=>{
  for(const x of [undefined,null,123,'','interface ToolOutputMap {}','type DshLeanJob = 42',
    'interface ToolArgsMap {}\ninterface ToolOutputMap {\n  unrelated: string;\n}\n\ntype ToolName = keyof ToolOutputMap'])assert.equal(compactSdk(x),x)
})
test('distinct error branches and list wrappers stay unchanged, even for a partial SDK',()=>{
  const fields='    id: string;\n    scheduledAt: string;\n    target: string;\n    title: string;\n    payload: string;\n    metadata: string;\n    updatedAt: string;\n'
  const task=['daily','weekly'].map(k=>'{\n'+fields+'    kind: "'+k+'";\n  }').join(' | ')
  const sdk='interface ToolArgsMap {}\ninterface ToolOutputMap {\n  schedule_list: {\n    items: ('+
    task.replaceAll('\n','\n  ')+')[];\n    shown: number;\n  };\n  schedule_view: '+task+' | { code: "missing" };\n}\n\ntype ToolName = keyof ToolOutputMap'
  const out=compactSdk(sdk)
  assert.ok(out.length<sdk.length)
  assert.ok(out.includes('DshLeanScheduledTask | { code: "missing" }'))
  assert.ok(out.includes('items: DshLeanScheduledTask[];'))
  assert.equal(compactSdk(out),out)
  const diff=sdk.replace('schedule_view: {\n    id: string;', 'schedule_view: {\n    id: number;')
  assert.equal(compactSdk(diff),diff)
  const collision='type DshLeanScheduledTask = 42;\n'+sdk
  assert.equal(compactSdk(collision),collision)
})
test('isolated installation, toggle, reinstallation, and removal preserve other entries',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh lean '));t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const patch=join(dir,'cordis.patch.yml')
  const script=fileURLToPath(new URL('../scripts/setup.mjs',import.meta.url))
  const setup=(...flags)=>execFileSync(process.execPath,[script,'--profile='+dir,...flags],{stdio:'pipe'})
  const before='# 我的配置\r\n- id: some-setting\r\n  disabled: true\r\n'
  writeFileSync(join(dir,'cordis.yml'),'[]\n')
  writeFileSync(patch,before)
  setup('--install')
  const installed=readFileSync(patch,'utf8')
  assert.ok(installed.startsWith(before))
  setup('--install')
  assert.equal(readFileSync(patch,'utf8'),installed)
  setup('--install','--no-progress')
  assert.match(readFileSync(patch,'utf8'),/progress: false/)
  setup('--remove')
  assert.equal(readFileSync(patch,'utf8'),before)
  setup('--install')
  writeFileSync(patch,installed.replace('enabled: true','enabled: false').replace('approval: true','approval: customized'))
  assert.throws(()=>setup('--remove'))
})
