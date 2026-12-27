// Isolated boot with the real host services. No model or profile credentials.
import { pathToFileURL } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
const base = process.env.DSH_TEST_APP
if (!base) throw new Error('Set DSH_TEST_APP to the app root or its Electron app.asar path')
const entry = pathToFileURL(resolve(base, 'package.json')).href
const load = id => new URL('./node_modules/@deepseek-ai/' + id + '/lib/index.js', entry).href
const pluginUrl = new URL('../src/index.mjs', import.meta.url).href
const { boot, loadOptionalPatches, composeEntries } = await import(load('dsh-app-boot'))
const { renderToolsSdk } = await import(load('dsh-tool-executor-ptc'))
const { projectToolSchema } = await import(load('dsh-tools'))
const fixture = { inject: (_, cb) => cb(fixture), schedule: { deliveryLimits: () => ({newSessionIntervalSeconds: 3600}) },
  systemPrompt: { section(){}, getSectionOrder: () => 1 }, tools: { register: t => tools.push(t) } }
const tools = []
;(await import(load('dsh-tool-schedule'))).apply(fixture)
const sdk = renderToolsSdk(tools.map(t => ({...projectToolSchema(t, false), output:t.output.schema})))
const ids = ['dsh-system-prompt', 'dsh-session-projection', 'dsh-user-approval', 'dsh-commands']
const rows = ids.map(id => ({id, name:load(id)}))
if (process.env.DSH_TEST_PATCH) {
  const patches = loadOptionalPatches('lean-local',process.env.DSH_TEST_PATCH)
  const mine = patches.filter(p=>p.insert?.some(v=>v.id==='dsh-flowkit'))
  const selected = composeEntries([mine])
  assert.equal(selected.length,1)
  assert.ok(selected[0].name.startsWith('file:'))
  rows.push(selected[0])
} else {
  rows.push({ id: 'dsh-flowkit', name: pluginUrl, config: {compact:true,approval:true,progress:true} })
}
const work = mkdtempSync(join(tmpdir(), 'dsh-lean-test-'))
const config = join(work,'cordis.yml')
writeFileSync(config, '[]\n')
let ctx
try {
  ctx = await boot('dsh-lean-check',config,[{insert:rows}],undefined,entry)
  const log = [], msgs = []
  const session = {header:{isSeeded:false,delegationDepth:0},inheritedEventCount:0,get seq(){return log.length},
    snapshotEvents(){return log.slice()}, eventAt(i){return log[i]},
    append(type,data){log.push({type,data,seq:log.length})}}
  const agent={session,inject(m){msgs.push(m)}}
  const approval = ctx.get('approval')
  const sys = ctx.get('systemPrompt')
  const pre = (messages) => ctx.waterfall('agent/pre-step', {agent,messages,turn:1,step:1},
    () => Promise.resolve({kind:'enter',messages}))
  for(const policy of ['ask','never','never','ask']) {
    approval.setPolicy(agent,policy)
    assert.equal(approval.effectivePolicy(session), policy)
  }
  assert.equal(msgs.length,2)
  const orig = structuredClone(msgs)
  const result = await pre(msgs)
  assert.deepEqual(msgs,orig)
  assert.match(result.messages[0].content[0].text, /ask → never/)
  assert.match(result.messages[1].content[0].text, /never → ask/)
  assert.match(result.messages[0].content[0].text, /进度汇报/)
  assert.equal(result.messages[0].id, msgs[0].id)
  assert.equal(result.messages[0].source.kind,'user-approval')
  assert.deepEqual(log.map(e=>e.data.policy),['never','ask'])
  sys.section({name:'tools:sdk', text:sdk, order:5000, interpolate:false})
  sys.section({name:'test:user-style',text:'untouched',order:3})
  const ass=await sys.assemble({agent})
  const lean=ass.sections.find(s=>s.name==='tools:sdk').text
  assert.ok(lean.length<sdk.length)
  assert.ok(ass.sections.some(s=>s.name==='prompt-lean:progress'))
  assert.equal(ass.sections.find(s=>s.name==='test:user-style')?.text,'untouched')
  const child=await sys.assemble({agent:{session:{...session,header:{delegationDepth:1}}}})
  assert.ok(!child.sections.some(s=>s.name==='prompt-lean:progress'))
  const cmd=ctx.get('commands').find(agent,'lean')
  const primary=ctx.get('commands').find(agent,'flowkit')
  assert.ok(cmd && primary, 'Expected both /flowkit and /lean')
  const enter=step=>ctx.waterfall('agent/pre-step',{agent,turn:2,step},
    async()=>({kind:'enter',messages:step===1 ? [{role:'user',source:{kind:'user'},
      content:[{type:'text',text:'如果我想调整图表，可以吗？'}]}] : []}))
  function emit(event) {
    session.append(event.type,event.data)
    ctx.emit('session/event',session,{...event,seq:session.seq-1})
  }
  emit({type:'turn/start',data:{turn:2}})
  const initial=await enter(1)
  assert.equal(initial.messages.at(-1).source.kind,'dsh-flowkit')
  for(let i=1;i<=4;i++){
    emit({type:'assistant/message',time:Date.now(),
      data:{turn:2,step:i,message:{content:[{type:'text',text:'进度'},{type:'tool-call'}]}}})
    const r=await enter(i+1)
    assert.equal(r.messages.length,i===2?1:0)
    if(i===2)assert.match(r.messages[0].content[0].text,/连续汇报/)
  }
  emit({type:'turn/end',data:{turn:2}})
  assert.equal((await enter(6)).messages.length,0)
  const status=cmd.handler({agent,rawInput:''})
  assert.ok(status.text.includes(String(lean.length)))
  cmd.handler({agent,rawInput:'off'})
  assert.equal((await sys.assemble({agent})).sections.find(s=>s.name==='tools:sdk').text,sdk)
  primary.handler({agent,rawInput:'on'})
  assert.equal((await sys.assemble({agent})).sections.find(s=>s.name==='tools:sdk').text,lean)
  console.log(JSON.stringify({command:true,runtime:process.versions.node,approval:log.filter(e=>e.type==='approval/policy').map(e=>e.data.policy),notices:msgs.length,
    sdkBefore:sdk.length,sdkAfter:lean.length,progress:true,stepReminder:true,childSkipped:true}))
}finally{
  try{if(ctx) await ctx.fiber.dispose()}finally{rmSync(work,{recursive:true,force:true})}
}
