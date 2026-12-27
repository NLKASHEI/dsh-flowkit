// Retain the host's result value, child dispatches and audit trail. The only
// projection changed here is the accepted outer run_code display content.
const readOnly = new Set(['read','grep','glob','ops_stat','ops_inspect_local_file',
  'ops_read_files','ops_read_table','ops_read_docx','ops_read_pdf','ops_glob','ops_grep'])
const cap = 8000
const empty = () => ({count:0, before:0, after:0, saved:0})

function safeChild(name, result) {
  return readOnly.has(name) && !result.isError && !result.error &&
    (!name.startsWith('ops_') || result.value?.status === 'completed') &&
    !result.additionalContexts?.length && result.content?.every(b => b.type === 'text')
}

function eligible(exec, result, decision) {
  if (exec.name !== 'run_code' || exec.parent !== undefined || exec.signal?.aborted ||
      decision.kind !== 'accept' || Object.hasOwn(decision,'content') || Object.hasOwn(decision,'value') ||
      result.isError || result.error || result.additionalContexts?.length ||
      result.content?.length !== 1 || result.content[0].type !== 'text') return
  const value = result.value
  if (!Array.isArray(value?.logs) || value.sandbox?.denied || value.sandbox?.enforcement === 'partial' ||
      value.result !== undefined && typeof value.result !== 'string') return
  return result.content[0].text
}

// The native read tool numbers physical lines and caps individual lines at
// 2,000 characters. Do not hide a line a subsequent read could not recover.
export function planPreview(text) {
  if (typeof text !== 'string' || text.length <= cap || text.length > 2_000_000 ||
      !text.isWellFormed() || text.includes('\0') || text.includes('Full formatted result stored at:')) return
  // A stringified object must not turn into syntactically invalid JSON.
  if (/^\s*[\[{]/.test(text)) {
    try { JSON.parse(text); return } catch { /* ordinary log or numbered lines */ }
  }
  const edge = (cap - 1024) / 2
  const end = text.lastIndexOf('\n', edge - 1) + 1
  const start = text.indexOf('\n', text.length - edge - 1) + 1
  if (!end || !start || end >= start || start === text.length) return
  let lines = 0, first = 0, last = 0, longest = 0
  for (let pos = 0; pos < text.length;) {
    const lf = text.indexOf('\n', pos)
    const next = lf < 0 ? text.length : lf + 1
    lines++
    if (pos >= end && pos < start) {
      first ||= lines
      last = lines
      longest = Math.max(longest, (lf < 0 ? next : lf) - pos)
      if (longest > 2000) return
    }
    pos = next
  }
  if (!first) return
  const limit = Math.min(80, last-first+1, Math.floor(6000/(longest+20)))
  return {end,start,lines,first,last,limit}
}

async function preview(ctx, exec, text, range) {
  const sessionId = exec.agent?.session?.header?.id
  const store = ctx.get('spillStore')
  if (!sessionId || !store?.saveText || !ctx.get('tools')?.executable?.('read',exec.agent,exec.toolSet)) return
  const saved = await store.saveText({
    owner:{sessionId}, source:{kind:'tool',toolName:exec.name,callId:exec.callId,label:'result'},
    suggestedName:'run_code.txt', content:text,
  })
  if (typeof saved?.locator !== 'string' || !saved.locator || saved.bytes !== Buffer.byteLength(text) ||
      !saved.retrievalHint || exec.signal?.aborted) return
  const {end,start,lines,first,last,limit} = range
  const args = JSON.stringify({file_path:saved.locator, offset:first, limit})
  const notice = '[只读回传预览，共 '+lines+' 行。省略原回传第 '+first+'–'+last+' 行（'+(start-end)+
    ' 字符），行号指回传文本。完整内容已由宿主暂存。分段读取 await tools.read('+args+')，按行推进 offset。'+
    saved.retrievalHint+']\n'
  if (notice.length > 1024) return
  return text.slice(0,end) + notice + text.slice(start)
}

export function mountBudget(ctx, config = {}, disabled = new WeakSet()) {
  const states = new WeakMap()
  const stats = agent => ({...(states.get(agent)?.stats ?? empty())})
  stats.reset = agent => states.delete(agent)
  if (config.budget === false) return stats

  // PTC child results settle first. DSH's non-registered execution symbols
  // make weak keys; never retain arguments, filenames, result text or IDs.
  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent
    if (!agent || disabled.has(agent)) return
    let state = states.get(agent)
    if (exec.parent !== undefined) {
      if (!state) {
        state = {calls:new WeakMap(), stats:empty()}
        states.set(agent,state)
      }
      const calls = state.calls
      const safe = calls.get(exec.parent)?.safe !== false &&
        calls.get(exec.token)?.safe !== false && safeChild(exec.name,result)
      calls.set(exec.parent,{safe})
      return
    }
    const info = state?.calls.get(exec.token)
    if (!info?.after || result.isError || result.content?.[0]?.text?.length !== info.after) return
    state.stats.count++
    state.stats.before += info.before
    state.stats.after += info.after
    state.stats.saved += info.before-info.after
  })

  // Run after downstream policy. Never replace a denial, an existing spill
  // or a display selected by another plugin. Storage failure is fail-open.
  ctx.on('tools/post-execute', async (exec,result,next) => {
    const decision = await next()
    try {
      const info = states.get(exec.agent)?.calls.get(exec.token)
      if (!info?.safe || disabled.has(exec.agent)) return decision
      const text = eligible(exec,result,decision)
      const range = text && planPreview(text)
      if (!range) return decision
      const shorter = await preview(ctx,exec,text,range)
      if (!shorter || disabled.has(exec.agent)) return decision
      info.before = text.length
      info.after = shorter.length
      return {...decision, content:[{...result.content[0],text:shorter}]}
    } catch { return decision }
  }, {prepend:true})
  return stats
}
