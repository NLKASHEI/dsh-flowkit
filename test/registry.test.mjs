import { test } from 'node:test'
import assert from 'node:assert/strict'
import { includeTools, stepBindings } from '../src/registry.mjs'

test('PTC step excludes another agent, another root, missing and replaced definitions', () => {
  const agent={}, step={agent}, keep={name:'grep'}, stale={name:'read'}
  const root={
    declaredBy:s=>s===step,
    bindings:(_,s)=>s ? [keep,stale,{name:'absent'}] : [keep,{...stale}]
  }
  const tools={selectBaseRoot:()=>root}
  assert.deepEqual([...stepBindings(tools,agent,step).values()],[keep])
  assert.equal(stepBindings(tools,{},step).size,0)
  assert.equal(stepBindings(tools,agent,{agent}).size,0)
  root.declaredBy=()=>{throw Error('incompatible')}
  assert.equal(stepBindings(tools,agent,step).size,0)
})

test('catalog fails closed on unknown host bindings and recovers on a new step', () => {
  const agent={}, def={name:'ops_status'}, disabled=new WeakSet()
  let provider, catalog, warnings=0
  const root={declaredBy:()=>true,bindings(){throw Error('no bindings')}}
  const tools={include:c=>{catalog=c},selectBaseRoot:()=>root}
  const ctx={tools,systemPrompt:{tools:p=>{provider=p}},logger:{warn(){warnings++}}}
  const permitted=includeTools(ctx,[def],()=>true,disabled)
  const select=()=>provider({toolStep:{agent}})
  select()
  select()
  assert.equal(warnings,1)
  assert.deepEqual(catalog.getAll(agent),[])
  assert.equal(permitted(def.name,agent),false)
  assert.equal(stepBindings(tools,agent,{agent}).size,0)
  root.bindings=a=>new Set(catalog.getAll(a))
  select()
  assert.equal(catalog.get(def.name,agent),def)
  assert.equal(permitted('unknown',agent),false)
  assert.equal(permitted(def.name,agent),true)
  disabled.add(agent)
  assert.deepEqual(catalog.getAll(agent),[])
  assert.equal(permitted(def.name,agent),false)
})
