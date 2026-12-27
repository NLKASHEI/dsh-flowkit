// Offline integration with the installed DSH PTC executor and Cordis events.
// A deterministic runtime invokes the executor's actual nested bindings. No
// source code is evaluated and the "read" fixture returns in-memory data.
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../src/index.mjs'

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/verify-pipeline.mjs <@deepseek-ai directory>')
  process.exit(2)
}
const host = resolve(process.argv[2])
const load = name => import(pathToFileURL(join(host, name, 'lib/index.js')).href)
const { Context } = await load('cordis')
const { PtcExecutor } = await load('dsh-tool-executor-ptc')
const { defineTool, ToolsService } = await load('dsh-tools')

const read = defineTool({
  name: 'read',
  description: 'Read a synthetic fixture',
  parameters: { file_path: { type: 'string', required: true } },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  execute: ({ file_path }) => 'value-' + file_path,
  isConcurrencySafe: () => true,
})
const runtime = {
  language: 'typescript', programFormat: 'function-body',
  resolve: input => input,
  async run({ program, bindings }) {
    const tools = bindings.find(b => b.global === 'tools').functions
    const names = program === 'batch' ? ['A', 'B', 'C'] : ['D']
    const value = await Promise.all(names.map(file_path => tools.read({ file_path })))
    return { logs: [], value }
  },
  release() {},
}
const bus = new Context()
bus.reflect.provide('systemPrompt', { tools() {} })
const registry = new ToolsService(bus)
registry.register(read)
const commands = new Map()
const log = []
const ctx = {
  get: name => ctx[name],
  tools: registry,
  ptcRuntime: runtime,
  workingDirectory: { ensure: () => host },
  on: bus.on.bind(bus),
  events: bus.events,
  waterfall: bus.waterfall.bind(bus),
  effect: bus.effect.bind(bus),
  logger: { warn: console.warn },
  systemPrompt: { getSectionOrder: () => 1 },
  commands: { register: c => commands.set(c.name, c) },
  inject: (_deps, register) => register(ctx),
}
const agent = {
  ctx,
  session: {
    header: {}, id: 'test',
    append: name => { log.push(name); return { seq: log.length } },
  },
}
await apply(ctx, {})
const observed = []
ctx.on('tools/result', (exec, result) => observed.push({
  name: exec.name, root: exec.rootCallId, nested: exec.parent !== undefined, error: result.isError,
}))
const ptc = new PtcExecutor(ctx)
const assembly = {
  sections: [{ name: 'tools:sdk', text: ptc.renderSdk([read]), interpolate: false }],
  contexts: [], variables: {}, tools: ptc.describe([read]).schemas,
}
await ctx.waterfall('system-prompt/assemble', assembly, { agent }, async () => assembly)
const command = commands.get('lean')
assert(command, '/lean must be registered')
const status = async () => {
  const result = await command.handler({ agent, rawInput: 'status' })
  assert.equal(result.kind, 'success')
  return result.text
}

async function run(id, code, expected) {
  const { results } = await ptc.execute({
    calls: [{ id, name: 'run_code', arguments: JSON.stringify({ description: 'Fixture', code }) }],
    signal: AbortSignal.timeout(5000), agent, log: { turn: 1, step: 1 },
  })
  const result = results[0].result
  assert.equal(result.isError, false, result.error?.message)
  assert.deepEqual(result.value.result, expected)
}

await run('root1', 'batch', ['value-A', 'value-B', 'value-C'])
await run('root2', 'single', ['value-D'])
const nested = root => ({ name: 'read', root, nested: true, error: false })
const outer = root => ({ name: 'run_code', root, nested: false, error: false })
assert.deepEqual(observed, [
  nested('root1'), nested('root1'), nested('root1'), outer('root1'),
  nested('root2'), outer('root2'),
])
assert.equal(log.filter(name => name === 'tool/ptc-dispatch').length, 4)
assert.equal(log.filter(name => name === 'tool/result').length, 2)
const summary = await status()
assert.match(summary, /run_code 2 次，子调用 4 次（其中读文件 4 次），单次最多 3 个子调用。其他直接调用 0 次，错误结果共 0 个/)
const other = { ctx, session: { header: {}, id: 'separate' } }
await ctx.waterfall('system-prompt/assemble', assembly, { agent: other }, async () => assembly)
const separate = await command.handler({ agent: other, rawInput: 'status' })
assert.equal(separate.kind, 'success')
assert.doesNotMatch(separate.text, /run_code 2 次/)
console.log(JSON.stringify({
  host: 'PtcExecutor + ToolsService + Cordis', runtime: 'simulated', read: 'memory',
  resultEvents: observed.length, agentsIsolated: true, status: summary.split('\n').at(-1),
}))
