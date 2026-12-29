// DSH 0.3+ integration. Real Cordis, prompt, PTC registry, guards and file search.
// Synthetic agent and TypeScript runtime. No model calls, user profile or shell execution.
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

if (!process.env.DSH_TEST_APP) throw Error('Set DSH_TEST_APP to a DSH installation with node_modules')
const host = resolve(process.env.DSH_TEST_APP)
const entry = pathToFileURL(join(host, 'package.json')).href
const url = id => new URL('./node_modules/@deepseek-ai/dsh-' + id + '/lib/index.js', entry)
const load = id => import(url(id))
const version = JSON.parse(readFileSync(new URL('../package.json', url('app-boot')), 'utf8')).version
const archive = process.argv[2] && realpathSync(process.argv[2])
const original = process.cwd()
const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'flowkit-modern-'))
const work = join(root, 'workspace')
process.env.DSH_HOME = join(root, 'home')
process.env.DSH_TELEMETRY_DISABLED = '1'
// With a .tgz argument, let DSH install and resolve the actual published files.
// Only use a fresh temporary home, never the caller's profile.
async function installBundle(bootApi) {
  const { loadProfileDirectory, createRuntimeResolution, readBundlePatches, PluginPackages } = bootApi
  const name = 'flowkit-check', home = process.env.DSH_HOME, dir = join(home, 'profiles', name)
  const cli = join(host, 'node_modules', '@deepseek-ai', 'dsh')
  const installAnchor = join(cli, 'package.json')
  delete process.env.DSH_TEST_APP
  execFileSync(process.execPath, [join(cli, 'lib/bin.js'), 'plugin', '--profile', name, 'add', archive],
    { cwd: root, stdio: 'inherit', timeout: 120000, windowsHide: true })
  const profile = loadProfileDirectory(name, dir, installAnchor, { userLayer: false })
  const layers = profile.layers.filter(layer => layer.packageName === manifest.name)
  assert.equal(layers.length, 1)
  const context = { name, dir, home, installAnchor, patchPath: profile.patchPath,
    startedBundles: [manifest.name], cwd: work, overlayPaths: [], telemetryDisabledEnv: '1' }
  const patches = readBundlePatches(name, context, { ...profile, layers })
  const resolution = await createRuntimeResolution({ installAnchor, profile, home })
  return { dir, patches, async setup(ctx) {
    ctx.provide('profileContext', context)
    await ctx.plugin(PluginPackages, { resolution })
  } }
}

let ctx
try {
  const bootApi = await load('app-boot')
  const { boot, evaluatePluginCompatibility } = bootApi
  const { SessionDataService } = await load('session-data')
  const { PtcToolRegistry } = await load('tool-registry-ptc')
  const { ToolStep, NativeToolRegistry } = await import(new URL('pipeline.js', url('tools')))
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
  const bundle = archive && await installBundle(bootApi)
  const config = join(bundle?.dir ?? root, 'cordis.yml')
  writeFileSync(config, '[]\n')
  mkdirSync(work)
  process.chdir(work)
  writeFileSync('sample.txt', 'one\nneedle\nthree\n')
  const longText = 'line of text\n'.repeat(700)
  writeFileSync('preview.txt', longText)
  const insert = ['session-projection', 'system-prompt', 'commands', 'tools', 'subprocess-local', 'fs-local']
    .map(id => ({ id, name: url(id).href }))
  ctx = await boot('flowkit-check', config, [{ insert }, ...(bundle?.patches ?? [])], async host => {
    if (bundle) await bundle.setup(host)
    await host.plugin(SessionDataService)
  }, bundle ? undefined : entry)
  ctx.reflect.provide('workingDirectory', { ensure: async () => work })
  const policy = { mode: 'read-only', workspaceRoot: work }
  ctx.reflect.provide('sandboxPolicy', { resolve: () => policy })
  let history
  ctx.reflect.provide('webServer', {})
  ctx.reflect.provide('connection', { rpc: { handle(channel, callback) {
    if (channel === '/flowkit-history') history = callback
  } } })
  const saved = []
  ctx.reflect.provide('spillStore', { async saveText({ content }) {
    saved.push(content)
    return { locator: 'saved.txt', bytes: Buffer.byteLength(content), retrievalHint: 'read' }
  } })
  const tools = ctx.get('tools')
  const agent = { ctx, id: 'offline', session: {
    id: 'offline', readonlyView() { return this }, snapshotEvents: () => [], inheritedEventCount: 0,
    header: { cwd: work, isSeeded: false, delegationDepth: 0 }, append: () => ({ seq: 1 }),
  } }
  // Drive the functions that the host actually offers this program, without evaluating any code.
  let program, seq = 0
  const runtime = {
    language: 'typescript', programFormat: 'scoped-repl',
    resolve: input => input,
    async run({ bindings }) {
      const { value } = await program(bindings.find(b => b.global === 'tools').functions)
      return { output: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }
    },
    release() {},
  }
  const ptc = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound', runtime })
  const unmount = ptc.mountRoot()
  for (const id of ['tool-fs', 'tool-fs-search']) {
    const mod = await load(id)
    await mod.apply(ctx, mod.Config(id === 'tool-fs-search' ? { sampleOverCapGlobResults: false } : {}))
  }
  tools.register({
    name: process.platform === 'win32' ? 'pwsh' : 'bash', description: 'Shell placeholder',
    parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [] },
    execute() { assert.fail('unexpected shell call') },
  })
  if (!bundle) await ctx.plugin(await import('../src/index.mjs'))
  const slash = (rawInput, name = 'flowkit') => ctx.get('commands').find(agent, name).handler({ agent, rawInput })
  const select = async () => {
    const toolStep = ToolStep.capture(tools, agent)
    const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, toolStep })
    const sdk = assembly.sections.find(s => s.name === 'tools:sdk')?.text
    assert(sdk, 'PTC SDK missing')
    return { toolStep, sdk, sections: assembly.sections }
  }
  const active = ({ toolStep }) => ptc.bindings(agent, toolStep).map(t => t.name).filter(n => n.startsWith('ops_')).sort()
  async function execute({ toolStep }, callback) {
    program = callback
    const args = { code: 'fixture', description: 'Check offline PTC bindings' }
    const calls = [{ id: 'check-' + ++seq, name: 'run_code', arguments: JSON.stringify(args) }]
    const { results } = await tools.execute({ agent, toolStep, signal: AbortSignal.timeout(12000), calls })
    const { result } = results[0]
    assert(!result.isError, result.error?.message)
    return result
  }
  const invoke = async (step, callback) => JSON.parse((await execute(step, callback)).value.logs[0])

  const base = ['ops_bash', 'ops_inspect_local_file', 'ops_load_sdk', 'ops_status']
  // Host hooks can be ready before the plugin's asynchronous tools import settles.
  let first = await select()
  for (let i = 0; i < 80 && !active(first).includes('ops_status'); i++) {
    await delay(20)
    first = await select()
  }
  assert.deepEqual(active(first), base)
  assert.match(first.sdk, /ops_bash/)
  assert.match(first.sdk, /上限均为 2000 行/)
  assert(first.sections.some(s => s.name === 'prompt-lean:flow'))
  assert.match((await slash('examples')).text, /inspect\(/)
  assert.doesNotMatch(first.sdk, /ops_(?:grep|logs):/)
  assert((await slash('status')).text.includes(String(first.sdk.length)))
  const status = t => t.ops_status({})
  const initial = await invoke(first, status)
  assert.equal(initial.available.length, 17)
  assert.deepEqual(initial.active, [])
  assert.equal(initial.bash, true)

  // Exercise the real nested read and post-execute hooks, simulating only storage and display.
  const preview = await execute(first, async t => {
    const { value } = await t.read({ file_path: 'preview.txt', limit: 700 })
    return { value: value.lines.map(line => line.text + '\n').join('') }
  })
  assert.deepEqual(saved, [longText])
  assert.equal(preview.value.logs[0], longText)
  assert(preview.content[0].text.length < longText.length)
  assert.match(preview.content[0].text, /inspect\(await tools\.read\(.*saved\.txt/)

  // Inbox text alone must leave the base SDK unchanged.
  const claim = text => ctx.emit('agent/inbox/claimed', { agent, turn: 1,
    message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  claim('筛选两份日志并关联请求')
  const plain = await select()
  assert.deepEqual(active(plain), base)
  assert.equal(plain.sdk, first.sdk)
  assert.doesNotMatch(plain.sdk, /异步 TypeScript 函数体/)
  assert.deepEqual((await invoke(plain, status)).nextActive, [])
  const loaded = await invoke(plain, t => t.ops_load_sdk({ tools: ['logs'] }))
  assert.equal(loaded.data?.nextTurn, true)
  assert.deepEqual(active(plain), base)
  const selected = await select()
  assert.deepEqual(active(selected), [...base, 'ops_logs'].sort())
  assert.match(selected.sdk, /ops_logs:/)
  writeFileSync('events.log','id=A ok=true\nid=B ok=false\n')
  const matching = await invoke(selected, t => t.ops_logs({path:'events.log', where:['ok=false'], fields:['id']}))
  assert.equal(matching.data.items[0].line, 2)
  assert.equal(matching.data.items[0].fields.id, 'B')
  assert.match((await slash('status')).text, /专属工具调用 1 次/)
  const query = {path:'events.log'}
  writeFileSync(query.path,'id=A ok=true\n'.repeat(150))
  const logs = args => invoke(selected, t => t.ops_logs({...query,...args}))
  const keys = await logs({})
  assert.deepEqual(keys.data.keys,['id','ok'])
  assert.equal(keys.data.items.length,0)
  const empty = await logs({fields:['line']})
  assert.equal(empty.data.logHint,'empty-fields')
  assert.equal(empty.data.items.length,3)
  const wide = await logs({fields:['id']})
  assert.equal(wide.data.logHint,'wide-query')
  assert.equal(wide.data.matchedTotal,150)
  const next = await logs({fields:['id'],continuation:wide.continuation})
  assert.equal(next.data.items[0].line,wide.data.items.length+1)
  const { createScope } = await load('scope')
  const scope = createScope(ctx, agent)
  const scopedTools = scope.ctx.get('tools')
  for (const forbidden of ['read', 'grep', 'ops_grep', 'ops_logs']) {
    const lift = scopedTools.restrict({ deny: [forbidden] })
    const restricted = await select()
    assert(!(await invoke(restricted, status)).available.includes('logs'), forbidden + ' denied but listed')
    const rejected = await invoke(restricted, t => t.ops_load_sdk({ tools: ['logs'] }))
    assert.equal(rejected.error?.code, 'INVALID_ARGUMENT')
    if (forbidden!=='ops_logs') assert(!(await invoke(restricted, status)).available.includes('grep'))
    assert(!active(await select()).includes('ops_logs'))
    lift()
  }
  await scope.dispose()
  ctx.emit('session/event',agent.session,{type:'turn/end',seq:0,data:{turn:1},time:Date.now()})

  const ready = await select()
  const change = await invoke(ready, t => t.ops_load_sdk({ tools: ['grep'] }))
  assert.equal(change.data?.nextTurn, true)
  claim('读取 report.pdf')
  assert.deepEqual(active(ready), [...base, 'ops_logs'].sort())
  const pending = await invoke(ready, status)
  assert.deepEqual(pending.active, ['logs'])
  assert.deepEqual(pending.nextActive, ['grep'])
  const second = await select()
  assert.deepEqual(active(second), [...base, 'ops_grep'].sort())
  assert.match(second.sdk, /ops_grep:/)
  assert.deepEqual((await invoke(second, status)).active, ['grep'])

  const legacy = await invoke(second, t => t.ops_grep({...query,pattern:'.',logFormat:'kv',fields:['id']}))
  assert.equal(legacy.data.logHint,'wide-query')
  const grep = t => t.ops_grep({ pattern: 'needle' })
  const observed = []
  ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'grep') observed.push({ nested: !!exec.parent, denied: result.isError })
  })
  const hit = await invoke(second, grep)
  assert.equal(hit.data?.items[0]?.text, 'needle', JSON.stringify(hit))
  let checked = 0
  const lift = tools.guard(exec => {
    if (exec.name === 'grep') { checked++; return 'blocked by fixture' }
  })
  const denied = await invoke(second, grep)
  lift()
  assert.equal(checked, 1)
  assert.match(denied.error?.message ?? '', /blocked by fixture/)
  assert.deepEqual(observed, [{ nested: true, denied: false }, { nested: true, denied: true }])

  await slash('off', 'lean')
  assert.deepEqual(active(await select()), [])
  await slash('on')
  assert.deepEqual(active(await select()), base)
  // Real PTC dispatch + local fs + Cordis hooks. Only the UI transport and
  // agent are stand-ins, and all writes are confined to the test workspace.
  assert.equal(typeof history, 'function')
  policy.mode = 'workspace-write'
  const event = (type, seq) => ctx.emit('session/event', agent.session, { type, seq, data: { turn: 1 } })
  event('turn/start', 0)
  await execute(await select(), t => t.write({ file_path: 'sample.txt', content: 'changed' }))
  event('turn/end', 1)
  const rpc = async (method, token) => {
    const reply = await history(method, { sessionId: agent.id, turn: 1, start: 0, end: 1, token },
      new AbortController().signal, { id: 'offline', principal: { kind: 'owner' }, interactions: 'answer' })
    assert(reply.ok, reply.error?.message)
    return reply.value
  }
  const plan = await rpc('preview')
  assert.equal(plan.files[0]?.path, 'sample.txt')
  assert.equal(readFileSync('sample.txt', 'utf8'), 'changed')
  await rpc('confirm', plan.token)
  assert.equal(readFileSync('sample.txt', 'utf8'), 'one\nneedle\nthree\n')
  console.log('PASS', version, 'native file-tool preview and restore')
  unmount()
  tools.setRoot(new NativeToolRegistry())
  for (const viewer of [agent, undefined]) assert(!tools.getAll(viewer).some(t => t.name.startsWith('ops_')))
  console.log('PASS', version, 'PTC SDK, read preview, 4+17, explicit logs and grep selection, scoped restrictions, guarded grep, toggles, native isolation')
} finally {
  try { await ctx?.fiber?.dispose() } finally {
    process.chdir(original)
    rmSync(root, { recursive: true, force: true })
  }
}
