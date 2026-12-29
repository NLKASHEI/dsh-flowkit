// Run Node on an unpacked app or use Electron in Node mode for app.asar.
// Pass --expose-internals and an isolated <home>/profiles/<name>
// containing the installed package. No account, model, or user overlays.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [app, path] = process.argv.slice(2)
assert(app && path && isAbsolute(app) && isAbsolute(path) && ['app', 'app.asar'].includes(basename(app)),
  'Usage: verify-bundle.mjs <absolute app or app.asar> <absolute temporary profile directory>')
const dir = realpathSync(path)
const home = dirname(dirname(dir))
const pkg = 'dsh-flowkit'
const manifest = folder => JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
const inside = (parent, child) => {
  const part = relative(parent, child)
  return part && part.split(sep)[0] !== '..' && !isAbsolute(part)
}
assert.equal(basename(dirname(dir)), 'profiles')
assert(!/^(desktop|default)$/i.test(basename(dir)) && relative(join(homedir(), '.dsh'), home),
  'Use an isolated test profile, never a live DSH home')
const bundles = manifest(dir).dsh?.profile?.bundles
assert.deepEqual(bundles?.filter(n => n !== '@deepseek-ai/dsh-base'), [pkg],
  'Use a temporary profile with only the installed bundle and optional dsh-base')
const installed = realpathSync(join(dir, 'node_modules', pkg))
assert(inside(join(dir, 'node_modules'), installed), 'Refusing source links or packages outside the test profile')
assert.equal(manifest(installed).name, pkg)
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.DSH_TEST_APP = app

const installAnchor = join(app, 'package.json')
const load = id => pathToFileURL(join(app, 'node_modules', '@deepseek-ai', id, 'lib/index.js')).href
const { boot, loadProfileDirectory, createRuntimeResolution, readBundlePatches, PluginPackages, composeEntries } =
  await import(load('dsh-app-boot'))
const name = 'dsh-bundle-check'
const profile = loadProfileDirectory(name, dir, installAnchor, { userLayer: false })
assert.deepEqual(profile.skippedBundles, [])
const layers = profile.layers.filter(layer => layer.packageName === pkg)
assert.equal(layers.length, 1)
assert.equal(realpathSync(layers[0].packageDir), installed)
const context = {
  name: profile.name, dir, home, installAnchor, patchPath: profile.patchPath,
  startedBundles: [pkg], cwd: dir, overlays: [], telemetryDisabledEnv: '1',
}
const patches = readBundlePatches(name, context, { ...profile, layers })
const entries = composeEntries([patches])
assert.equal(entries.length, 1)
assert.equal(entries[0].name, pkg, 'Expected a bare package specifier')
const resolution = await createRuntimeResolution({ installAnchor, profile, home })
assert(resolution.localPackageNames.includes(pkg), 'Missing direct profile dependency')

const services = ['dsh-system-prompt', 'dsh-session-projection', 'dsh-user-approval', 'dsh-commands', 'dsh-tools']
const insert = services.map(id => ({ id, name: load(id) }))
const work = mkdtempSync(join(dir, '.dsh-flowkit-boot-'))
let ctx
try {
  const config = join(work, 'cordis.yml')
  writeFileSync(config, '[]\n')
  ctx = await boot(name, config, [{ insert }, ...patches], async host => {
    host.provide('profileContext', context)
    await host.plugin(PluginPackages, { resolution })
  })
  const mapped = ctx.get('pluginPackages').packageOf(pkg, pathToFileURL(config).href)
  assert(mapped && realpathSync(mapped.dir) === installed, 'Unexpected package resolution')
  const agent = { session: { header: { isSeeded: false, delegationDepth: 0 } } }
  const commands = ctx.get('commands')
  const command = commands.find(agent, 'flowkit')
  const legacy = commands.find(agent, 'lean')
  assert(command && legacy, 'Expected both /flowkit and /lean')
  // Cordis can finish the loader before the async tool injection imports its host.
  for (let i = 0; i < 100 && !ctx.get('tools').get('ops_status'); i++) await delay(20)
  const tools = ctx.get('tools').definitions().map(t => t.name).filter(n => n.startsWith('ops_')).sort()
  for (const key of ['ops_status', 'ops_bash', 'ops_load_sdk', 'ops_inspect_local_file']) {
    assert(tools.includes(key), 'Missing registered tool ' + key)
  }
  const status = await command.handler({ agent, rawInput: 'bash' })
  assert.equal(status.kind, 'success')
  assert.deepEqual(await legacy.handler({ agent, rawInput: 'bash' }), status)
  console.log(JSON.stringify({ bundle: pkg, version: mapped.version, host: manifest(app).version,
    scope: 'profile', commands: ['/flowkit', '/lean'], tools: tools.length }))
} finally {
  try { if (ctx) await ctx.fiber.dispose() }
  finally { rmSync(work, { recursive: true, force: true }) }
}
