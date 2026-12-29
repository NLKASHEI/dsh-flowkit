import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { initialProgress } from '../src/client-state.mjs'

const script = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const copy = value => JSON.parse(JSON.stringify(value))

function fixture() {
  const entries = [], calls = [], state = {}, queue = {}
  const source = { entries, revision: 1 }
  const event = (type, data) => entries.push({ event: { type, seq: entries.length, data } })
  const inbox = (inserted, removedCount) => event('agent/inbox/spliced', { target: 'next-turn', inserted, removedCount })
  const message = text => event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const round = (turn, text) => {
    inbox([{}], 0)
    event('turn/start', { turn })
    inbox([], 1)
    event('user/message', { source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'system' }] })
    message(text)
    event('turn/end', { turn })
  }
  round(1, 'first')
  round(2, 'second')
  round(3, 'third')
  const binding = {
    eventSource: { getSnapshot: () => source },
    session: { getSnapshot: () => state, loadThrough: async () => {} }
  }
  const child = { getSnapshot: () => ({}), projections: { faceOf: () => ({ getSnapshot: () => queue }) },
    prompt(content, mode) { calls.push(['prompt', content, mode]); return { ok: true } } }
  const ctx = {
    get: () => undefined,
    sessions: {
      list: { getSnapshot: () => ({ byId: { a: { cwd: 'project', projectionValues: { agentPreset: 'preset' } } } }) },
      binding: () => binding,
      fork(opts) { calls.push(['fork', opts]); return 'b' },
      create(opts) { calls.push(['create', opts]); return 'b' },
      using: (id, options, fn) => fn({ binding: { session: child } })
    },
    uiWorkspace: { openSession: id => calls.push(['open', id]) },
    connection: { rpc: { call(route, method, params) {
      assert.equal(route, '/flowkit-history')
      calls.push([method, params])
      return { ok: true, value: method === 'confirm' ? { restored: true } : { token: 'preview-token', files: [] } }
    } } }
  }
  const storage = new Map()
  let plugin
  runInNewContext(script, { window: {
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    __ModuleLoader__: { load: m => { plugin = m.factory(() => ({})) } }
  } })
  const api = plugin.createHistory(ctx)
  return { api, source, state, queue, child, calls, storage, reload: () => plugin.createHistory(ctx) }
}

test('inline icons target the closing message, with one fallback row for turns without a final reply', () => {
  const slots = new Map()
  const ctx = {
    inject: (_, run) => run(ctx),
    slots: { inject: (_, run) => run(), register: ({ name }, component) => slots.set(name, component) }
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: () => [null, () => {}]
  }
  const loader = { load: m => m.factory(id => id === 'react' ? react : {}).apply(ctx) }
  runInNewContext(script, { window: { __ModuleLoader__: loader } })
  const inline = slots.get('conversation.chat.assistant-actions')
  const tail = slots.get('conversation.chat.turnTail')
  const turns = new Map([1, 2, 3].map(turn => [turn, {
    turn, status: 'closed', data: new Map([['turn-tail', { closing: turn === 3 ? null : { finalNode: { messageId: 'm' + turn } } }]])
  }]))
  const props = { useChat: select => select({ timeline: { turns } }), useSession: select => select({}), useAccess: () => true }
  const view = inline({ ...props, messageId: 'm2' })
  assert.equal(view.props.turn, turns.get(2))
  assert.equal(tail(view.props), null)
  assert.equal(tail({ ...props, turn: turns.get(3) }).props.turn, turns.get(3))
  const buttons = view.type(view.props).children.filter(child => child?.type === 'button')
  assert.deepEqual(buttons.map(b => b.props['aria-label']), ['重抽回复', '编辑并重发', '回退对话和文件', '从这轮删除对话'])
  assert(buttons.every(b => b.children.length === 1 && b.children[0].type === 'svg'))
})

test('edit only the selected user message and send once after a complete prior turn', async () => {
  const { api, calls, reload, storage } = fixture()
  const preview = await api.preview('a', 2, 'edit')
  assert.equal(preview.count, 2)
  assert.equal(preview.text, 'second')
  await assert.rejects(preview.confirm('  '), /空消息/)
  assert.equal(calls.length, 0)
  await preview.confirm('revised')
  await assert.rejects(preview.confirm('revised'), /重复/)
  assert.deepEqual(copy(calls), [
    ['fork', { sessionId: 'a', atSeq: 5, increaseTitle: true }],
    ['prompt', [{ type: 'text', text: 'revised' }], 'queue'], ['open', 'b']
  ])
  assert.deepEqual(copy(reload().group('b', 2).ids), ['a', 'b'])
  assert.doesNotMatch([...storage.values()].join(''), /second|revised/)
})

test('first-turn reroll creates in the original project and preset without inheriting the queued prompt', async () => {
  const { api, calls } = fixture()
  await (await api.preview('a', 1, 'roll')).confirm('ignored')
  assert.deepEqual(copy(calls), [
    ['create', { cwd: 'project', agentPreset: 'preset' }],
    ['prompt', [{ type: 'text', text: 'first' }], 'queue'], ['open', 'b']
  ])
  assert(initialProgress({ isSeeded: true }, 6))
  assert.equal(initialProgress({ isSeeded: true, origin: 'subagent' }, 6), null)
})

test('delete only changes the conversation, restore previews before forking and confirming', async () => {
  const { api, calls } = fixture()
  await (await api.preview('a', 2, 'remove')).confirm()
  assert.deepEqual(calls.map(c => c[0]), ['fork', 'open'])
  calls.length = 0
  const plan = await api.preview('a', 2, 'restore')
  assert.deepEqual(copy(calls), [['preview', { sessionId: 'a', turn: 2, start: 7, end: 17 }]])
  await plan.confirm()
  assert.deepEqual(calls.map(c => c[0]), ['preview', 'fork', 'confirm', 'open'])
  assert.equal(calls[2][1].token, 'preview-token')
})

test('stale, running, paginated, already queued and multi-input rounds cannot silently replay', async () => {
  const { api, calls, state, source, queue } = fixture()
  const attempt = () => api.preview('a', 2, 'roll')
  const plan = await attempt()
  source.revision++
  await assert.rejects(plan.confirm(), /会话已变化/)
  state.running = true
  await assert.rejects(attempt(), /任务/)
  state.running = false
  source.hasMore = true
  await assert.rejects(attempt(), /历史/)
  source.hasMore = false
  const content = source.entries[10].event.data.content
  content.push({ type: 'image' })
  await assert.rejects(attempt(), /附件/)
  content.pop()
  source.entries[9].event.data.source.kind = 'user'
  await assert.rejects(attempt(), /追加/)
  source.entries[9].event.data.source.kind = 'user-approval'
  source.entries[2].event.data.removedCount = 0
  await assert.rejects(attempt(), /待发/)
  source.entries[2].event.data.removedCount = 1
  assert.equal(calls.length, 0)
  queue['next-turn'] = [{}]
  await assert.rejects((await attempt()).confirm(), /待发/)
  assert.deepEqual(calls.map(c => c[0]), ['fork'])
})
