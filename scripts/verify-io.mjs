// Offline smoke test of native DSH IO. Only the host registry, current directory
// and service wiring are simulated. No user session or model is used.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, dirname, basename } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/verify-io.mjs <@deepseek-ai directory>')
  process.exit(2)
}

const host = resolve(process.argv[2])
const load = pkg => import(pathToFileURL(join(host, 'dsh-' + pkg, 'lib', 'index.js')).href)
const {searchRecipe,inspectRecipe}=await import('../src/flow.mjs')
const original = process.cwd()
const temp = await realpath(tmpdir())
const root = await mkdtemp(join(temp, 'dsh-native-io-'))
const cleanup = []
try {
  process.chdir(root)
  for (const key of ['TMP', 'TEMP', 'TMPDIR', 'DSH_HOME', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE']) {
    process.env[key] = root
  }
  process.env.POWERSHELL_TELEMETRY_OPTOUT = '1'
  process.env.PSModuleAnalysisCachePath = join(root, 'module-analysis-cache')
  process.env.POWERSHELL_UPDATECHECK = 'Off'

  const tools = new Map()
  const ctx = {
    reflect: { provide(key, instance) { ctx[key] = instance } },
    logger: { warn: console.warn, debug() {}, error: console.error },
    systemPrompt: { section() {}, getSectionOrder: () => 1 },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    workingDirectory: { ensure: async () => root },
    shellEnv: { collect: () => ({}) },
    on() {}, emit() {}, get: name => ctx[name],
    waterfall: (_event, ...args) => args.at(-1)(),
    effect(setup) { cleanup.push(setup()) },
  }
  const { LocalSubprocessRuntime } = await load('subprocess-local')
  const { LocalFileSystem } = await load('fs-local')
  new LocalSubprocessRuntime(ctx)
  new LocalFileSystem(ctx, LocalFileSystem.Config({ cwd: root }))
  const launch = ctx.subprocess.spawn.bind(ctx.subprocess)
  let rgRuns = 0
  ctx.subprocess.spawn = spec => {
    assert.equal(resolve(spec.cwd), root, 'Every subprocess must start inside the test folder')
    const exe = basename(spec.argv[0]).toLowerCase()
    if (/^rg(?:\.exe)?$/.test(exe)) {
      assert(spec.argv.includes('--no-config'))
      assert.match(spec.argv[0], /[\\/]@vscode[\\/]ripgrep(?:-[^\\/]+)?[\\/]/i, 'Expected the packaged ripgrep')
      rgRuns++
    } else assert.match(exe, /^(pwsh|powershell)(?:\.exe)?$/)
    return launch(spec)
  }
  async function mount(name, options) {
    const mod = await load('tool-' + name)
    await mod.apply(ctx, mod.Config(options))
  }
  await mount('fs', { readImage: false })
  await mount('fs-search', { sampleOverCapGlobResults: false })
  let callId = 0
  function run(name, args) {
    const tool = tools.get(name)
    assert(tool, 'Missing tool ' + name)
    return tool.execute(args, { name, callId: 'test-' + ++callId, signal: AbortSignal.timeout(20000) })
  }
  const names = ['alpha.txt', 'two words.txt', '子目录/测试.txt']
  await mkdir('子目录')
  for (const [i, file_path] of names.entries()) {
    const content = 'Line 1\nMARK-' + i + '\n中文\n'
    await run('write', { file_path, content })
    assert.equal(await readFile(file_path, 'utf8'), content)
  }
  const pages = await Promise.all(names.map(file_path => run('read', { file_path, offset: 2, limit: 1 })))
  for (const [i, page] of pages.entries()) {
    assert.equal(page.offset, 2)
    assert.equal(page.totalLines, 3)
    assert.deepEqual(page.lines, [{ number: 2, text: 'MARK-' + i }])
  }
  await run('edit', { file_path: names[1], old_string: 'MARK-1', new_string: 'EDIT-1' })
  assert.equal(await readFile(names[1], 'utf8'), 'Line 1\nEDIT-1\n中文\n')
  const listing = await run('glob', { pattern: '*.txt' })
  const search = await run('grep', { pattern: '^MARK-[0-9]$', include: '*.txt' })
  const normalize = path => path.replaceAll('\\', '/')
  assert.deepEqual(listing.paths.map(normalize).sort(), [...names].sort())
  const matches = search.matches.map(item => [normalize(item.path), item.lineNumber, item.line])
  assert.deepEqual(matches.sort(), [[names[0], 2, 'MARK-0'], [names[2], 2, 'MARK-2']].sort())
  assert.equal(rgRuns, 2)

  if (process.platform === 'win32') {
    const { PwshLocalExecutor } = await load('pwsh-local')
    new PwshLocalExecutor(ctx, PwshLocalExecutor.Config({ cwd: root }))
    await mount('pwsh', { enableRunInBackground: false })
    const result = await run('pwsh', {
      description: 'Read the temporary fixture',
      command: "[System.IO.File]::ReadAllLines((Join-Path $PWD 'two words.txt'))[1]",
      workdir: root,
      timeoutMs: 15000,
    })
    assert.equal(result.kind, 'foreground')
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.text.trim(), 'EDIT-1')
  }
  // The only sources here are static, local example strings shipped with the project.
  const AsyncFunction = (async()=>{}).constructor
  const runtime={grep:a=>run('grep',a), read:a=>run('read',a)}
  const joined=await new AsyncFunction('tools',searchRecipe.replace('"TODO|FIXME"','"^MARK-0|^MARK-2"'))(runtime)
  assert.equal(joined.files,2)
  assert.equal(joined.sample.length,2)
  assert.ok(joined.sample.every(row=>row.text.includes('2 MARK-') && !row.clipped))
  assert.equal(joined.moreRanges,0)
  assert.equal(rgRuns,3,'Two patterns should take one additional search')
  const batch=await new AsyncFunction('tools',inspectRecipe.replace('README.md','alpha.txt'))(runtime)
  assert.equal(batch[0].totalLines,3)
  assert.ok(batch[1].error)
  console.log(JSON.stringify({flowSearchRead:joined.sample.length,partialFailure:true,
    write: names.length, parallelReads: pages.length, edits: 1, glob: listing.paths.length,
    grep: search.matches.length, packagedRipgrepRuns: rgRuns,
    pwsh: process.platform === 'win32' ? 'foreground ok' : 'skipped (Windows only)',
  }))
} finally {
  try {
    for (const dispose of cleanup.reverse()) if (typeof dispose === 'function') await dispose()
  } finally {
    process.chdir(original)
    assert.equal(dirname(root), temp)
    assert(basename(root).startsWith('dsh-native-io-'))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
