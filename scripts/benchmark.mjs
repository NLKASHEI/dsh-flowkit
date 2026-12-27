// Offline latency + calling-thread CPU. Run from the source checkout.
// An empty cache means the first assemble call of a new plugin instance,
// after V8 warm-up. No module import, DSH startup, model, network, tool
// execution, fixture construction or SDK rendering is in the timed region.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { hrtime, threadCpuUsage } from 'node:process'
import { sdkFixture } from './host-fixture.mjs'

const [hostPath] = process.argv.slice(2)
if (!hostPath) {
  console.error('Usage: node scripts/benchmark.mjs <@deepseek-ai directory>')
  process.exit(2)
}
const { apply, native, schemas, base, renderToolsSdk } = await sdkFixture(hostPath)
assert.equal(schemas.length, 19, 'Benchmark expects the 19 native fixture tools')
assert.equal(base.length, 4, 'Benchmark expects four resident compatibility tools')
const version = file => JSON.parse(readFileSync(file, 'utf8')).version
const desktop = version(resolve(hostPath, '../../package.json'))
const executor = version(resolve(hostPath, 'dsh-tool-executor-ptc/package.json'))
const plugin = version(new URL('../package.json', import.meta.url))

function inputFor(tools) {
  const sdk = renderToolsSdk(tools)
  const sections = [...native, {name:'tools:sdk', text:sdk, interpolate:false}]
  return Object.freeze({sections:Object.freeze(sections.map(s => Object.freeze(s))), contexts:[], variables:{}})
}
const stock = inputFor(schemas)
const resident = inputFor([...schemas, ...base])
function counters(input) {
  return {
    sdk:input.sections.find(s => s.name === 'tools:sdk').text.length,
    sections:input.sections.map(s => s.text).join('\n\n').length,
  }
}

function fresh(input) {
  let hook
  apply({
    on(name, handler) {
      if (name === 'system-prompt/assemble') {
        assert.equal(hook, undefined, 'Expected a single plugin assembly hook')
        hook = handler
      }
      return () => {}
    },
  })
  assert.equal(typeof hook, 'function')
  const context = {agent:{}}
  const next = () => input
  return () => hook(input, context, next)
}
const nativeAfter = await fresh(stock)()
const expected = await fresh(resident)()
assert.ok(counters(expected).sdk < counters(resident).sdk)
assert.ok(expected.sections.some(s => s.name === 'prompt-lean:progress'))
assert.ok(expected.sections.some(s => s.name === 'prompt-lean:flow'))
for (const tool of base) assert.ok(expected.sections.find(s => s.name === 'tools:sdk').text.includes(tool.name))

const ms = ns => Number(ns) / 1e6
const round = n => Number(n.toFixed(5))
const warmup = 150
const hot = fresh(resident)
await hot()
const cold = () => fresh(resident)
const cached = () => hot
for (let i=0; i<warmup; i++) {
  await cold()()
  await hot()
}

async function measure(create, samples) {
  // Prebuild handlers and their empty caches, keeping setup outside the timers.
  const calls = Array.from({length:samples}, create)
  const times = new Float64Array(samples)
  let result
  for (let i=0; i<samples; i++) {
    const start = hrtime.bigint()
    result = await calls[i]()
    times[i] = ms(hrtime.bigint() - start)
  }
  assert.deepEqual(result,expected)
  times.sort()
  const quantile = q => times[Math.ceil(q*samples)-1]

  // An OS thread CPU timer can tick much more slowly than one hook call.
  // Measure aggregate CPU separately with the same number of fresh samples.
  const cpuCalls = Array.from({length:samples}, create)
  const start = threadCpuUsage()
  for (const call of cpuCalls) result = await call()
  const {user,system} = threadCpuUsage(start)
  assert.deepEqual(result,expected)
  return {samples,latencyMs:{median:round((times[samples/2-1]+times[samples/2])/2),
    p95:round(quantile(0.95))},cpuMs:{total:round((user+system)/1000),mean:round((user+system)/1000/samples)}}
}

const miss = await measure(cold, 1000)
const hit = await measure(cached, 10000)
console.log(JSON.stringify({
  version:{desktop,executor,plugin,node:process.version,platform:process.platform,arch:process.arch},
  tools:{native:schemas.length,resident:base.length},
  chars:{unit:'UTF-16 code units, blank lines between sections', nativeBefore:counters(stock),
    nativeAfter:counters(nativeAfter), residentBefore:counters(resident), residentAfter:counters(expected)},
  measurement:{target:'plugin assembly only, 19+4 tools and stock guides', warmupPerCase:warmup,
    timing:'monotonic per-call latency and separate same-size CPU batch on current thread',
    emptySdkCache:miss, repeatedSdk:hit},
},null,2))
