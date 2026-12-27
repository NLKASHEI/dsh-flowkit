import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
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
  assert.ok(patch.includes('name: '+pkg.name+'\n'))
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
