// Offline integration test using DSH's real managed subprocess pipes. No model or profile.
import assert from 'node:assert/strict'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPersistent } from '../src/persistent.mjs'

if (process.argv.length !== 4) {
  console.error('Usage: node scripts/verify-persistent.mjs <@deepseek-ai directory> <absolute path to bash>')
  process.exit(2)
}
const host = resolve(process.argv[2])
const bash = resolve(process.argv[3])
const { LocalSubprocessRuntime } = await import(pathToFileURL(join(host,'dsh-subprocess-local','lib','index.js')).href)
const cwd = process.cwd()
const cleanup = []
const ctx = {
  reflect: { provide(key, value) { ctx[key] = value } },
  logger: { warn: console.warn, debug() {}, error: console.error },
  get: name => ctx[name],
  workingDirectory: { ensure: async () => cwd },
  sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) },
  on() {}, effect: setup => cleanup.push(setup())
}
new LocalSubprocessRuntime(ctx)
const owner = () => ({ ctx, session: {} })
const a = owner(), b = owner()
const manager = createPersistent(ctx, bash)
const run = (command, agent = a, rest = {}) => manager.run({ command, ...rest }, { agent, signal: AbortSignal.timeout(15000) })
try {
  const initial = await run("export TEST_DSH_PERSIST=世界\nprintf '你好%s' \"$TEST_DSH_PERSIST\"\nprintf '独立错误流' >&2")
  assert.equal(initial.error, undefined, JSON.stringify(initial))
  assert.equal(initial.stdout.text, '你好世界')
  assert.equal(initial.stderr.text, '独立错误流')
  const next = await run('printf "%s" "$TEST_DSH_PERSIST"', a, { workdir: 'src' })
  assert.equal(next.stdout.text, '世界')
  assert.equal(basename(next.cwd), 'src')
  assert.equal((await run('printf "%s" "$PWD"')).stdout.text, next.cwd)
  assert.equal((await run('printf "%s" "$TEST_DSH_PERSIST"', b)).stdout.text, '')
  assert.equal((await run('false')).exitCode, 1)
  assert.equal((await run('sleep 4', a, { timeoutMs: 200 })).timedOut, true)
  assert.equal(manager.active(a), false)
  assert.equal((await run('printf "%s" "$TEST_DSH_PERSIST"')).stdout.text, '')
  await manager.reset(a)
  assert(!manager.active(a) && manager.active(b))
  console.log('PASS DSH managed Bash pipes, multiline UTF-8, stderr, cwd, export, isolation, exit code, timeout and reset')
} finally {
  await manager.close()
  for (const fn of cleanup.reverse()) await fn?.()
}
