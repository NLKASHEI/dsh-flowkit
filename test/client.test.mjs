import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { initialProgress, mountProgress, progressView, reduceProgress } from '../src/client-state.mjs'

const start = { type: 'turn/start', data: { turn: 1 } }
const root = (callId = 'a', name = 'run_code') => ({
  type: 'tool/call', data: { turn: 1, callId, name, arguments: 'PRIVATE_COMMAND' }
})
const child = (subCallId, name = 'read', rootCallId = 'a') => ({
  type: 'tool/ptc-dispatch-start', data: { rootCallId, subCallId, name, arguments: { path: 'PRIVATE_PATH' } }
})
const settled = (subCallId, isError = false) => ({
  type: 'tool/ptc-dispatch', data: { subCallId, isError, content: [{ text: 'PRIVATE_OUTPUT' }] }
})
const end = (callId, isError = false) => ({
  type: 'tool/result', data: { turn: 1, message: { source: { callId }, isError } }
})
const replay = (...events) => events.reduce(reduceProgress, initialProgress({ delegationDepth: 0 }))
const view = (...events) => progressView(replay(start, ...events))

test('PTC batches count actual returns, retain concurrent roots and keep inputs private', () => {
  const events = [root(), child('one'), child('two', 'PRIVATE_UNKNOWN_TOOL'), root('b'), child('three', 'glob', 'b')]
  assert.deepEqual(view(...events), { batches: 2, batchErrors: 0, returned: 0, errors: 0, active: 3, kind: 'search' })
  events.push(settled('one', true), settled('one', true), settled('three'), end('b'))
  const state = replay(start, ...events)
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE/)
  assert.deepEqual(progressView(state), { batches: 2, batchErrors: 0, returned: 2, errors: 1, active: 1, kind: 'tool' })
  assert.deepEqual(view(...events, settled('two'), end('a', true)),
    { batches: 2, batchErrors: 1, returned: 3, errors: 1, active: 0, kind: 'idle' })
  assert.equal(reduceProgress(state, { type: 'assistant/message', data: {} }), state)
})

test('direct tools, aborted steps, cancellation and new turns do not leak pending work', () => {
  assert.equal(view(), null)
  assert.equal(view(root('a', 'pwsh')).kind, 'shell')
  assert.equal(view(root('a', 'write'), end('a', true)).errors, 1)
  const work = [root(), child('one')]
  const step = view(...work, { type: 'step/end', data: { turn: 1 } }, settled('one'))
  assert.equal(step.active, 0)
  assert.equal(step.returned, 0)
  for (const kind of ['completed', 'aborted', 'error']) {
    assert.equal(view(...work, { type: 'turn/end', data: { turn: 1, reason: { kind } } }, settled('one')), null)
  }
  assert.equal(view(...work, { type: 'turn/start', data: { turn: 2 } }, end('a'), child('late')), null)
  for (const header of [{ delegationDepth: 2 }, { isSeeded: true }]) {
    assert.equal([start, root()].reduce(reduceProgress, initialProgress(header)), null)
  }
})

test('only successful /flowkit and /lean commands toggle the same indicator, including replay', () => {
  const toggle = (name, args, kind = 'success') => [
    { type: 'command/run', data: { commandId: name, name, args } },
    { type: 'command/done', data: { commandId: name, kind } }
  ]
  for (const name of ['lean', 'flowkit']) {
    assert.equal(view(root(), ...toggle(name, 'off')), null)
    assert.equal(view(...toggle(name, ' off '), start, root()), null)
    assert.equal(view(...toggle(name, 'off', 'error'), root()).kind, 'batch')
  }
  assert.equal(view(...toggle('lean', 'off'), ...toggle('flowkit', 'on'), root()).kind, 'batch')
  assert.equal(view(...toggle('other', 'off'), root()).kind, 'batch')
  const ctx = { inject: () => assert.fail('projection unexpectedly requested') }
  mountProgress(ctx, { progress: false })
  mountProgress(ctx, { enabled: false })
})

test('native input dock only renders counters for an active primary session', () => {
  let module, Dock
  runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'),
    { window: { __ModuleLoader__: { load: entry => { module = entry } } } })
  assert.equal(module.id, 'dsh-flowkit')
  const plugin = module.factory(name => {
    assert.equal(name, 'react')
    return { createElement: (tag, props, ...children) => ({ tag, props, children }) }
  })
  plugin.apply({ slots: {
    inject: (name, register) => { assert.equal(name, 'conversation.input.dock'); register() },
    register: (options, Component) => { assert.equal(options.id, 'dsh-flowkit'); Dock = Component }
  } })
  const data = view(root(), child('one'), child('two'), settled('one', true))
  const render = (state = {}, snapshot = data) => Dock({
    useSession: select => select({ running: true, ...state }),
    useProjection: key => { assert.equal(key, 'leanProgress'); return snapshot }
  })
  assert.equal(render({ running: false }), null)
  assert.equal(render({ subagent: {} }), null)
  assert.equal(render({ removed: true }), null)
  assert.equal(render({}, null), null)
  assert.equal(render().props.role, 'status')
  const result = JSON.stringify(render())
  assert.match(result, /读取文件/)
  assert.match(result, /1 次工具报错/)
  assert.doesNotMatch(result, /PRIVATE/)
})

// Run in plain Node with an unpacked desktop app, or in Electron's Node
// mode with DSH_TEST_APP pointing to its app.asar.
if (process.env.DSH_TEST_APP && (process.versions.electron || /[\\/]app$/.test(process.env.DSH_TEST_APP))) test('desktop registry to client module', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const { join } = await import('node:path')
  const { default: manifest } = await import('../package.json', { with: { type: 'json' } })
  const app = process.env.DSH_TEST_APP
  const host = (id, file = 'index.js') => pathToFileURL(join(app, 'node_modules', '@deepseek-ai', id, 'lib', file))
  const { Context } = await import(host('cordis'))
  const { default: Registry } = await import(host('dsh-session-projection'))
  const react = createRequire(join(app, 'package.json'))('react')
  const loader = { mode: 'queue', pendingQueue: [], load(registration) { this.pendingQueue.push(registration) } }
  const env = { window: { __ModuleLoader__: loader }, document: { querySelectorAll: () => [] } }
  const script = url => runInNewContext(readFileSync(url, 'utf8'), env)
  script(host('dsh-client-modules', 'client.js'))
  const bootstrap = loader.pendingQueue.shift()
  const api = bootstrap.factory(() => assert.fail('unexpected bootstrap import'))
  const id = manifest.name
  const runtime = api.createClientModuleSystem(loader, { id: bootstrap.id, exports: api }, {
    boot: {
      rev: '1', release: { version: 'test' },
      entries: [{ id, url: 'plugin', rev: '1', ...manifest.dsh.client }],
      batches: [{ phase: 'application', url: 'plugin', rev: '1', entries: [id] }]
    },
    staticModules: { react },
    loadBundle: async () => { script(new URL('../' + manifest.exports['./client'], import.meta.url)) }
  })
  const plugin = await runtime.import(id)
  const slots = new Map()
  const ui = {
    slots: { inject: (name, fn) => fn(), register: (options, fn) => slots.set(options.name, fn) },
    inject: (deps, fn) => fn(ui), sessions: {}, uiWorkspace: {}, connection: {}
  }
  plugin.apply(ui)
  const dock = slots.get('conversation.input.dock')
  assert.equal(typeof slots.get('conversation.chat.turnTail'), 'function')
  assert.equal(typeof slots.get('conversation.chat.assistant-actions'), 'function')

  const ctx = new Context()
  try {
    await ctx.plugin(Registry)
    await ctx.plugin({ apply: child => mountProgress(child) })
    await new Promise(resolve => setImmediate(resolve))
    const projections = ctx.get('sessionProjections')
    const events = [], changes = []
    const session = { header: { delegationDepth: 0 }, inheritedEventCount: 0,
      get seq() { return events.length }, eventAt: seq => events[seq],
      snapshotEvents: (from, to) => events.slice(from, to) }
    const stop = projections.onEventChanged((source, updates) => changes.push(...updates))
    function emit(...inputs) {
      for (const event of inputs) {
        const logged = { ...event, seq: events.length, time: events.length }
        events.push(logged)
        ctx.emit('session/event', session, logged)
      }
      return dock({ useSession: select => select({ running: true }),
        useProjection: key => projections.snapshot(session).values[key] })
    }
    assert(react.isValidElement(emit(start, root(), child('x'))))
    assert.equal(changes.at(-1).val.active, 1)
    assert(react.isValidElement(emit(settled('x', true), end('a'))))
    assert.equal(changes.at(-1).val.errors, 1)
    assert.equal(emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }), null)
    assert.doesNotMatch(JSON.stringify(changes), /PRIVATE/)
    stop()
  } finally {
    await ctx.fiber.dispose()
  }
})
