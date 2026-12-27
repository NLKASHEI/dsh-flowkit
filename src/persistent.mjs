import { gitGuard } from './shell.mjs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'

const MAX = 65536
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
const empty = () => ({ text: '', truncated: false })
const changes = new Set(['sandbox/mode', 'approval/policy', 'permission/preset', 'working-directory/change'])

// Bound retained output independently from the control frame. A fresh marker on
// BOTH pipes keeps ordering across stdout/stderr and works without trailing LF.
function reader(key, output, end) {
  let carry = '', started = false, finished = false
  function append(text) {
    if (text.length + output.text.length > MAX) output.truncated = true
    output.text += text.slice(0, MAX - output.text.length)
  }
  return (chunk, flush = false) => {
    if (finished) return
    carry += chunk
    if (!started) {
      const i = carry.indexOf(key + 'S')
      if (i === -1) {
        if (flush) append(carry)
        carry = carry.slice(-MAX)
        return
      }
      carry = carry.slice(i + key.length + 1)
      started = true
    }
    const i = carry.indexOf(key + 'E')
    if (i === -1) {
      const count = flush ? carry.length : Math.max(0, carry.length - key.length)
      append(carry.slice(0, count))
      carry = carry.slice(count)
    } else {
      const j = carry.indexOf('\x1f', i)
      if (j < 0 && !flush && carry.length - i < 65536) return
      append(carry.slice(0, i))
      finished = true
      end(j < 0 ? null : carry.slice(i + key.length + 1, j))
    }
  }
}

async function exchange(shell, command, dir, result, signal) {
  const h = shell.handle
  const key = '\x1e' + randomUUID()
  const cd = dir ? 'builtin cd -- ' + quote(dir) + ' && ' : ''
  const src = 'builtin printf ' + quote(key + 'S') + '; builtin printf ' + quote(key + 'S') + ' >&2; ' +
    cd + 'builtin eval -- ' + quote(command) + ' </dev/null; ' +
    'builtin printf ' + quote(key + 'E%s:%s\x1f') + ' "$?" "$PWD"; builtin printf ' + quote(key + 'E\x1f') + ' >&2\n'
  let done, fail, remaining = 2
  const wait = new Promise((resolve, reject) => { done = resolve; fail = reject })
  function complete(data) {
    if (data === null) return fail(new Error('Incomplete persistent Bash response'))
    if (data) {
      const i = data.indexOf(':')
      if (i < 1 || !/^\d+$/.test(data.slice(0, i))) return fail(new Error('Invalid persistent Bash response'))
      result.exitCode = Number(data.slice(0, i))
      result.cwd = data.slice(i + 1)
    }
    if (!--remaining) done()
  }
  const out = reader(key, result.stdout, complete)
  const err = reader(key, result.stderr, complete)
  const abort = () => fail(signal.reason)
  shell.onExit = (cause, outcome) => {
    if (outcome) {
      result.exitCode = outcome.exitCode
      result.signal = outcome.signal
    }
    fail(cause || new Error('Persistent Bash exited. Next invocation starts a fresh shell.'))
  }
  h.stdout.on('data', out)
  h.stderr.on('data', err)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    h.stdin.write(src, 'utf8', cause => { if (cause) fail(cause) })
    await wait
  } finally {
    signal.removeEventListener('abort', abort)
    h.stdout.off('data', out)
    h.stderr.off('data', err)
    shell.onExit = null
    out('', true)
    err('', true)
  }
}

async function stop(slot) {
  const shell = slot.shell
  if (!shell) return
  if (!shell.stopping) {
    shell.stopping = (async () => {
      shell.handle.terminate()
      await shell.handle.waitForExit()
      if (slot.shell === shell) slot.shell = null
    })()
  }
  return shell.stopping
}

export function createPersistent(ctx, bashPath) {
  const slots = new Map(), owners = new WeakSet()
  let closed = false
  async function reset(agent) {
    const slot = slots.get(agent)
    if (!slot) return
    slot.cancel.abort(new Error('Persistent Bash session reset'))
    await Promise.all([stop(slot), slot.tail])
    if (slots.get(agent) === slot) slots.delete(agent)
  }
  ctx.on?.('session/event', (session, event) => {
    if (!changes.has(event.type)) return
    for (const [agent, slot] of slots) {
      if (slot.session === session && (slot.shell || slot.starting)) reset(agent).catch(e => ctx.logger?.warn(e))
    }
  })
  function slotFor(agent) {
    const old = slots.get(agent)
    if (old) return old
    const slot = { session: agent.session, cancel: new AbortController(), tail: Promise.resolve() }
    if (!owners.has(agent)) {
      agent.ctx.effect(() => () => reset(agent), 'persistent Bash cleanup')
      owners.add(agent)
    }
    slots.set(agent, slot)
    return slot
  }
  function policyOf(session, cwd) {
    const policy = ctx.sandboxPolicy.resolve({ session })
    const approval = ctx.approval?.effectivePolicy?.(session)
    const signature = JSON.stringify([policy, cwd, approval])
    return { policy, signature }
  }
  async function ensure(slot, agent, cwd, signal) {
    const { policy, signature } = policyOf(agent.session, cwd)
    if (slot.shell && (slot.shell.exited || slot.shell.signature !== signature || slot.session !== agent.session)) await stop(slot)
    if (slot.shell) return slot.shell
    slot.session = agent.session
    slot.starting = true
    try {
      let argv = [bashPath, '--noprofile', '--norc', '-s']
      if (policy.mode !== 'danger-full-access') {
        if (!['workspace-write', 'read-only'].includes(policy.mode)) throw new Error('Unsupported DSH sandbox mode')
        const sandbox = ctx.get?.('sandbox') ?? ctx.sandbox
        if (!sandbox?.confine) throw new Error('DSH sandbox unavailable')
        const restricted = await sandbox.confine([...argv], policy, signal)
        if (!['full', 'partial'].includes(restricted?.enforcement) || !restricted.argv?.length ||
            restricted.argv[0] === bashPath) throw new Error('DSH sandbox did not provide a confined launch')
        argv = restricted.argv
      }
      signal.throwIfAborted()
      if (signature !== policyOf(agent.session, cwd).signature || slot.session !== agent.session) throw new Error('DSH session policy changed')
      const handle = ctx.subprocess.spawn({
        argv, cwd, graceMs: 1000, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        env: { HISTFILE: '/dev/null', BASH_ENV: '', ENV: '', TERM: 'dumb', GIT_PAGER: 'cat', PAGER: 'cat' }
      })
      const shell = slot.shell = { handle, signature }
      const exit = (err, outcome) => {
        shell.exited = true
        shell.onExit?.(err, outcome)
      }
      handle.done.then(r => exit(null, r), exit)
      for (const pipe of [handle.stdin, handle.stdout, handle.stderr]) pipe.on('error', exit)
      handle.stdout.setEncoding('utf8').resume()
      handle.stderr.setEncoding('utf8').resume()
      // Initialize once. Later exports belong to the persistent session.
      const guard=gitGuard()
      if (guard) handle.stdin.write(guard, 'utf8')
      return shell
    } finally { slot.starting = false }
  }

  async function run(args, exec) {
    const { agent, signal } = exec
    const timeoutMs = args.timeoutMs ?? 30000
    const result = { kind: 'foreground', status: 'failed', exitCode: null, signal: null,
      timedOut: false, timeoutMs, aborted: false, stdout: empty(), stderr: empty() }
    if (!agent?.session || !agent?.ctx?.effect || closed || !isAbsolute(bashPath) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647 ||
        typeof args.command !== 'string' || !args.command.trim() || args.command.includes('\0') ||
        (args.workdir != null && (typeof args.workdir !== 'string' || args.workdir.includes('\0')))) {
      return { ...result, error: 'Invalid persistent Bash request or unavailable session' }
    }
    const slot = slotFor(agent)
    const operation = slot.tail.then(async () => {
      const deadline = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any([slot.cancel.signal, deadline, signal].filter(Boolean))
      if (combined.aborted) return { ...result, aborted: true, error: 'Cancelled before execution' }
      try {
        const cwd = await ctx.workingDirectory.ensure(agent, combined)
        combined.throwIfAborted()
        const shell = await ensure(slot, agent, cwd, combined)
        const dir = args.workdir ? resolve(cwd, args.workdir).replaceAll('\\', '/') : undefined
        await exchange(shell, args.command, dir, result, combined)
        if (result.exitCode === 0) result.status = 'completed'
      } catch (e) {
        result.timedOut = deadline.aborted && combined.reason === deadline.reason
        result.aborted = combined.aborted && !result.timedOut
        result.error = result.timedOut ? 'Bash command timed out' : String(e?.message ?? e)
        await stop(slot)
      }
      return result
    })
    slot.tail = operation.catch(() => {})
    return operation
  }
  return {
    run, reset,
    active: agent => !!slots.get(agent)?.shell && !slots.get(agent).shell.exited,
    async close() {
      closed = true
      await Promise.all([...slots.keys()].map(reset))
    }
  }
}
