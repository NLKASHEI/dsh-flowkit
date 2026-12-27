import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createPersistent } from '../src/persistent.mjs'

function findBash() {
  if (process.env.DSH_TEST_BASH) return process.env.DSH_TEST_BASH
  if (process.platform !== 'win32') return '/bin/bash'
  // The Git bin shim delegates to usr/bin/bash. Use the direct executable in
  // this test stub since a bare child.kill() cannot shut down a Windows tree.
  try {
    const execPath = execFileSync('git', ['--exec-path'], {encoding: 'utf8', windowsHide: true}).trim()
    return join(dirname(dirname(dirname(execPath))), 'usr', 'bin', 'bash.exe')
  } catch { return undefined }
}
const bash = findBash()
const skip = !bash || !existsSync(bash)
function fixture(t) {
  let count = 0
  let change
  const ctx = {
    on(name, fn) { if (name === 'session/event') change = fn },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: session.mode, workspaceRoot: session.cwd }) },
    workingDirectory: { ensure: async agent => agent.session.cwd },
    subprocess: {
      spawn(spec) {
        count++
        const child = spawn(spec.argv[0], spec.argv.slice(1), {
          cwd: spec.cwd, windowsHide: true,
          env: { ...process.env, ...spec.env },
          stdio: [spec.stdio.stdin, spec.stdio.stdout, spec.stdio.stderr]
        })
        const done = once(child, 'close').then(([exitCode, signal]) => ({ exitCode, signal }))
        return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done,
          terminate: () => child.kill(), waitForExit: () => done }
      }
    }
  }
  function owner() {
    return { session: { cwd: process.cwd(), mode: 'danger-full-access' },
      ctx: { effect(setup) { this.dispose = setup() } } }
  }
  const agent = owner()
  const m = createPersistent(ctx, bash || join(process.cwd(), 'missing-bash'))
  t.after(() => m.close())
  const run = (command, who = agent, opts = {}, signal) => m.run({ command, ...opts }, { agent: who, signal })
  return { m, ctx, agent, run, owner, change, count: () => count }
}

test('unavailable sandbox, unsupported policy and plain fallback are rejected before launch', async t => {
  const { ctx, agent, count, run } = fixture(t)
  agent.session.mode = 'workspace-write'
  assert.match((await run('true')).error, /sandbox unavailable/)
  ctx.sandbox = { confine: async argv => ({ argv, enforcement: 'full' }) }
  assert.match((await run('true')).error, /confined launch/)
  ctx.sandbox = { confine: async () => { throw new Error('denied by sandbox') } }
  assert.match((await run('true')).error, /denied by sandbox/)
  agent.session.mode = 'other'
  assert.match((await run('true')).error, /Unsupported/)
  assert.equal(count(), 0)
})

test('sandbox argv is passed unchanged to DSH and a launch failure is never retried unconfined', async t => {
  const { ctx, agent, run } = fixture(t)
  agent.session.mode = 'read-only'
  let seen, attempts = 0
  ctx.sandbox = { confine: async (argv, policy) => {
    assert.equal(policy.mode, 'read-only')
    return { argv: ['confined', '--', ...argv], enforcement: 'partial' }
  } }
  ctx.subprocess.spawn = spec => { attempts++; seen = spec.argv; throw new Error('fixture denied') }
  assert.match((await run('true')).error, /fixture denied/)
  assert.equal(attempts, 1)
  assert.deepEqual(seen.slice(0, 2), ['confined','--'])
})

test('one queue per agent, quoted multiline scripts, working directories, stdout and stderr', { skip }, async t => {
  const { agent, run, owner, count } = fixture(t)
  const b = owner()
  const [x, y, z] = await Promise.all([
    run("export V='测试'\nprintf \"it's me\"\nprintf '中文' >&2", agent, { workdir: 'src' }),
    run("read -r message <<'EOF'\n多行文本\nEOF\nprintf '%s\\n%s' \"$message\" \"$V\""),
    run("printf '%s' \"$V\"", b)
  ])
  assert.equal(x.stdout.text, "it's me")
  assert.equal(x.stderr.text, '中文')
  assert.match(x.cwd, /\/src$/)
  assert.equal(y.cwd, x.cwd)
  assert.equal(y.stdout.text, '多行文本\n测试')
  assert.equal(z.stdout.text, '')
  assert.equal(count(), 2)
  assert.equal((await run('false')).exitCode, 1)
  assert.equal((await run('true')).status, 'completed')
  assert.equal((await run('echo should-not-run', agent, { workdir: 'missing-dd0c99' })).stdout.text, '')
})

test('large output stays bounded and does not leak framing or poison next invocation', { skip }, async t => {
  const { run } = fixture(t)
  const r = await run("printf '%090000d' 0; printf '%0100000d' 1 >&2")
  for (const stream of [r.stdout, r.stderr]) {
    assert.equal(stream.text.length, 65536)
    assert(stream.truncated)
  }
  assert.equal((await run('printf clean')).stdout.text, 'clean')
})

test('timeout, cancellation, policy and workspace changes, agent and plugin disposal', { skip }, async t => {
  const { agent, m, run, change, count } = fixture(t)
  await run('export A=was-set')
  assert.equal((await run('for ((i=0; i<500000; ++i)); do :; done', agent, { timeoutMs: 90 })).timedOut, true)
  assert(!m.active(agent))
  assert.equal((await run('printf "%s" "$A"')).stdout.text, '')
  assert((await run('for ((i=0; i<500000; ++i)); do :; done', agent, {}, AbortSignal.timeout(100))).aborted)
  await run('export A=was-set')
  agent.session.cwd = join(process.cwd(), 'src')
  assert.equal((await run('printf "%s" "$A"')).stdout.text, '')
  assert.equal(count(), 4)
  change(agent.session, { type: 'approval/policy' })
  await m.reset(agent)
  assert(!m.active(agent))
  await run('true')
  await agent.ctx.dispose()
  assert(!m.active(agent))
  const b = fixture(t)
  await b.run('true')
  await b.m.close()
  assert(!b.m.active(b.agent))
  assert.equal((await b.run('true')).status, 'failed')
})
