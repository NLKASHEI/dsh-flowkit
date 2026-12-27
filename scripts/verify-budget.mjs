// Boot isolated, real DSH PTC, read, spill and policy components. The model
// and program are replaced by deterministic callbacks. Never use a profile.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mountBudget } from '../src/budget.mjs'

const app = process.argv[2] || process.env.DSH_TEST_APP
if (!app) throw Error('Usage: node scripts/verify-budget.mjs <app or app.asar root>')
const entry = pathToFileURL(resolve(app,'package.json')).href
const url = id => new URL('./node_modules/@deepseek-ai/dsh-'+id+'/lib/index.js',entry).href
const {boot} = await import(url('app-boot'))
const {PtcExecutor} = await import(url('tool-executor-ptc'))
async function verify(withStore) {
  const original = process.cwd()
  const root = mkdtempSync(join(realpathSync(tmpdir()),'lean-budget-'))
  const spill = join(root,'spill')
  let ctx
  try {
    process.chdir(root)
    const file = join(root,'synthetic.txt')
    const source = Array.from({length:480},(_,i)=>'第 '+(i+1)+' 行 / sample abc123 🐋').join('\n')
    writeFileSync(file,source)
    const cfg = join(root,'cordis.yml')
    writeFileSync(cfg,'[]\n')
    const rows = ['system-prompt','tools','fs-local','spill-local','spill-policy'].map(id => ({
      id, name:url(id), config:id==='fs-local' ? {cwd:root} :
        id==='spill-local' ? {root:spill,cleanupPeriodDays:0} :
        id==='spill-policy' ? {maxInlineTokens:12500} : {},
    }))
    ctx = await boot('lean-budget',cfg,[{insert:rows.filter(row=>withStore || row.id!=='spill-local')}],undefined,entry)
    assert.equal(!!ctx.get('spillStore'),withStore)
    let program
    ctx.reflect.provide('workingDirectory',{ensure:()=>root})
    ctx.reflect.provide('ptcRuntime',{language:'typescript',programFormat:'function-body',resolve:r=>r,
      async run({bindings}) {
        return {logs:[], value:await program(bindings.find(b=>b.global==='tools').functions)}
      }, release(){}})
    const fs = await import(url('tool-fs'))
    await fs.apply(ctx,fs.Config({readImage:false}))
    const executor = new PtcExecutor(ctx)
    ctx.tools.setExecutor(executor)
    const events = []
    const agent = {ctx,id:'budget-test',session:{id:'budget-test',header:{id:'budget-test'},
      append(type,data) { events.push({type,data});return {seq:events.length} }}}
    const disabled = new WeakSet()
    const stats = mountBudget(ctx,{},disabled)
    const marked = [], sourceBatches = []
    ctx.on('tools/result',exec=>{
      if (exec.parent === undefined) {
        marked.push(stats.wasPreview(exec))
        sourceBatches.push(stats.isSourceBatch(exec))
      }
    })
    let n = 0
    async function run(fn) {
      program = fn
      const signal = AbortSignal.timeout(10000)
      const toolSet = await ctx.tools.resolve({agent,signal})
      try {
        const call = {id:'fixture-'+(++n),name:'run_code',arguments:JSON.stringify({description:'Budget test',code:'fixture'})}
        const {results} = await executor.execute({agent,signal,toolSet,calls:[call],log:{turn:1,step:n}})
        const outcome = results[0].result
        assert.equal(outcome.isError,false,outcome.error?.message)
        return outcome
      } finally {toolSet.dispose()}
    }
    const read = tools => tools.read({file_path:file})
    const display = async tools => (await read(tools)).lines.map(l=>l.text).join('\n')
    const shown = await run(display)
    const text = shown.content[0].text
    assert.equal(shown.value.result,source)
    if (!withStore) {
      assert.equal(text,source)
      assert.equal(stats(agent).count,0)
      console.log('PASS missing spill backend preserved original text')
      return
    }
    assert(text.length<=8000 && text.startsWith('第 1 行') && text.endsWith('abc123 🐋'))
    const hint = JSON.parse(text.match(/await tools\.read\((\{.*?\})\)/)[1])
    assert.equal(readFileSync(hint.file_path,'utf8'),source)
    assert(events.some(e=>e.type==='tool/ptc-dispatch' && e.data.content.some(c=>c.text?.includes('第 240 行'))))
    assert(events.some(e=>e.type==='tool/result' && e.data.message.content[0].text===text))
    const recovered = (await run(tools=>tools.read(hint))).value.result
    assert.equal(recovered.lines[0].text,source.split('\n')[hint.offset-1])
    assert.equal(recovered.lines.length,hint.limit)
    const ordinary = await run(async tools=>(await display(tools)).repeat(12))
    assert(ordinary.content[0].text.includes('Full formatted result stored at:'),'Respect native spill policy')
    assert.equal(readdirSync(spill,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).length,2)
    assert((await run(read)).content[0].text.length>8000,'Preserve structured output')
    assert.equal((await run(()=>source)).content[0].text,source,'No read activity')
    const mixed = await run(async tools=>{
      const s = await display(tools)
      await tools.write({file_path:join(root,'output.txt'),content:'fixture'})
      return s
    })
    assert.equal(mixed.content[0].text,source,'Mixed writes remain visible')
    const failed = await run(async tools=>{
      try {await tools.read({file_path:join(root,'missing.txt')})} catch {}
      return display(tools)
    })
    assert.equal(failed.content[0].text,source,'Preserve nested failures')
    disabled.add(agent)
    assert.equal((await run(display)).content[0].text,source)
    disabled.delete(agent)
    const saved = stats(agent)
    assert.deepEqual(saved,{count:1,before:source.length,after:text.length,saved:source.length-text.length})
    assert.equal(readdirSync(spill,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).length,2)
    assert.deepEqual(marked,[true,...marked.slice(1).map(()=>false)])
    assert(!sourceBatches.some(Boolean))

    // Exercise the actual native read return schema, independently of the
    // order in which parallel reads settle. No filenames go into the notice.
    const files=Array.from({length:24},(_,id)=>{
      const path='doc-'+id+(id%2?'.md':'.mjs')
      const body=Array.from({length:24},(_,i)=>('const n'+i+' = '+id+';').padEnd(31,' ')).join('\n')
      return {path,body,header:'--- '+path+' ---\n'}
    })
    const material=n=>files.slice(0,n).map(f=>f.header+f.body).join('\n\n')
    files[0].body+='//'.padEnd(11140-material(14).length,'x')
    for (const f of files) writeFileSync(join(root,f.path),f.body)
    const print=n=>async tools=>(await Promise.all(files.slice(0,n).map(async f=>{
      const response=await tools.read({file_path:f.path})
      return f.header+response.lines.map(l=>l.text).join('\n')
    }))).join('\n\n')
    const kept=(await run(print(14))).content[0].text
    assert.equal(kept.length,11140)
    assert.equal(kept,material(14))
    assert.equal(marked.at(-1),false)
    assert.equal(sourceBatches.at(-1),true)
    const large=await run(print(24))
    const cut=large.content[0].text
    assert.equal(large.value.result,material(24))
    assert.equal(marked.at(-1),true)
    assert.equal(sourceBatches.at(-1),true)
    assert(cut.length<=13000 && cut.includes('整文件省略'))
    const lookup=JSON.parse(cut.match(/await tools\.read\((\{.*?\})\)/)[1])
    const firstFile=(await run(tools=>tools.read(lookup))).value.result
    assert.equal(firstFile.lines[0].text,material(24).split('\n')[lookup.offset-1])
    assert.match(firstFile.lines[0].text,/^--- doc-/)
    assert.equal(stats(agent).count,2)
    assert.equal(readdirSync(spill,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).length,3)
    if (process.platform==='win32') {
      const {LocalSubprocessRuntime}=await import(url('subprocess-local'))
      const {PwshLocalExecutor}=await import(url('pwsh-local'))
      ctx.reflect.provide('shellEnv',{collect:()=>({})})
      new LocalSubprocessRuntime(ctx)
      new PwshLocalExecutor(ctx,PwshLocalExecutor.Config({cwd:root}))
      const pwsh=await import(url('tool-pwsh'))
      await pwsh.apply(ctx,pwsh.Config({enableRunInBackground:false}))
      const fixture="import test from 'node:test'\nimport assert from 'node:assert/strict'\n"+
        "for(let i=0;i<14;i++) test('example '+i,()=>assert.equal(i,i+1))\n"
      const report=await run(async tools=>{
        await tools.write({file_path:join(root,'check.test.mjs'),content:fixture})
        const r=await tools.pwsh({description:'Run failing fixture',workdir:root,command:'node --test --test-reporter=spec check.test.mjs'})
        return 'file saved\nexit='+r.exitCode+'\n'+r.stdout.text+'\nend of run'
      })
      const summary=report.content[0].text
      assert.match(summary.slice(0,150),/^file saved\nexit=1\n\[测试报告摘要/)
      assert(summary.endsWith('\nend of run'))
      assert.equal(summary.match(/test at /g).length,14)
      assert(summary.includes('ℹ fail 14') && summary.length<report.value.result.length)
      const args=JSON.parse(summary.match(/await tools\.read\((\{.*?\})\)/)[1])
      assert.equal(readFileSync(args.file_path,'utf8'),report.value.result)
      const page=(await run(tools=>tools.read(args))).value.result
      assert.equal(page.lines[0].text,report.value.result.split(/\r?\n/)[args.offset-1])
      assert.equal(stats(agent).tests,1)
      console.log('PASS native pwsh, mixed write + node --test, failure locations and spill read',report.value.result.length,summary.length)
    }
    stats.reset(agent)
    assert.equal(stats(agent).count,0)
    console.log(JSON.stringify({executor:'PtcExecutor',runtime:'deterministic',spill:'LocalSpillStore',
      recovery:'native read',range:[hint.offset,hint.limit],...saved,
      kept:kept.length,bundle:[large.value.result.length,cut.length]}))
  } finally {
    process.chdir(original)
    try {if(ctx) await ctx.fiber.dispose()} finally {rmSync(root,{recursive:true,force:true,maxRetries:3})}
  }
}
await verify(true)
await verify(false)
