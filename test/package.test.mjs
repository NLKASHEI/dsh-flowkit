import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {nextVersion} from '../scripts/bump.mjs'
import pkg from '../package.json' with {type:'json'}

test('DSH bundle points to the shipped patch and a named executable ESM entry',async()=>{
  const at=rel=>new URL('../'+rel,import.meta.url)
  assert.equal(pkg.dsh.bundle.patch,'./cordis.patch.yml')
  assert.equal(pkg.exports[pkg.dsh.bundle.patch],pkg.dsh.bundle.patch)
  assert.equal(pkg.dsh.client.platform,'web')
  assert.ok(existsSync(at(pkg.exports['./client'])))
  assert.equal(pkg.main,pkg.exports['.'])
  assert.ok(pkg.engines.dsh)
  assert.equal(pkg.type,'module')
  for(const file of pkg.files) assert(existsSync(at(file)),file)
  const patch=readFileSync(at(pkg.dsh.bundle.patch),'utf8')
  assert.equal(pkg.name,'dsh-flowkit')
  assert.ok(patch.includes('id: '+pkg.name+'\n'))
  assert.ok(patch.includes('name: '+pkg.name+'\n'))
  assert.ok(pkg.files.includes('locale'))
  for(const lang of ['zh','en']){
    const {meta}=JSON.parse(readFileSync(at('locale/'+lang+'.json'),'utf8'))
    assert.equal(meta.title,'DSH FlowKit')
    assert.ok(meta.description.length>0)
  }
  assert.doesNotMatch(patch,/file:|[a-z]:[\\/]/i)
  const plugin=await import(at(pkg.main))
  assert.equal(plugin.name,pkg.name)
  assert.equal(typeof plugin.apply,'function')
  for(const step of ['preinstall','install','postinstall','prepare']) assert(!Object.hasOwn(pkg.scripts,step))
})

test('three single-digit version components carry in base 10',()=>{
  assert.match(pkg.version,/^\d\.\d\.\d$/)
  assert.equal(nextVersion('3.0.0'),'3.0.1')
  assert.equal(nextVersion('3.0.9'),'3.1.0')
  assert.equal(nextVersion('3.9.9'),'4.0.0')
  assert.throws(()=>nextVersion('3.0.10'))
})

test('setup migrates a manual Lean block and refuses a second manager installation',t=>{
  const dir=mkdtempSync(join(tmpdir(),'flowkit-profile-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const run=arg=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/setup.mjs',import.meta.url)),arg,'--profile='+dir],{encoding:'utf8'})
  const patch=join(dir,'cordis.patch.yml')
  const unrelated='- insert: []\n'
  const old=['# BEGIN dsh-prompt-lean managed entry','- insert:','    - id: dsh-prompt-lean',
    '      name: "file:///local-plugins/dsh-prompt-lean/1234abcd/src/index.mjs"',
    '      config:','        compact: true','        approval: true','        progress: true','# END dsh-prompt-lean managed entry',''].join('\n')
  writeFileSync(join(dir,'cordis.yml'),'[]\n')
  writeFileSync(patch,unrelated+old)
  assert.equal(run('--install').status,0)
  const updated=readFileSync(patch,'utf8')
  assert.ok(updated.startsWith(unrelated))
  assert.equal(updated.split('id: dsh-flowkit').length,2)
  assert.doesNotMatch(updated,/dsh-prompt-lean/)
  assert.equal(JSON.parse(run('--status').stdout).currentSource,true)
  assert.equal(run('--remove').status,0)
  assert.equal(readFileSync(patch,'utf8'),unrelated)
  for(const name of ['dsh-prompt-lean',pkg.name]){
    writeFileSync(join(dir,'package.json'),JSON.stringify({dsh:{profile:{bundles:[name]}}}))
    assert.match(run('--install').stderr,/plugin manager/)
    assert.equal(readFileSync(patch,'utf8'),unrelated)
  }
})
