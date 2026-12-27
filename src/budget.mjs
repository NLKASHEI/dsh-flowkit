import { hash } from 'node:crypto'
import { getBinding } from './registry.mjs'
import { summarizeTestReport } from './test-report.mjs'

// Retain the host's result value, child dispatches and audit trail. The only
// projection changed here is the accepted outer run_code display content.
const readOnly = new Set(['read','grep','glob','ops_stat','ops_inspect_local_file',
  'ops_read_files','ops_read_table','ops_read_docx','ops_read_pdf','ops_glob','ops_grep','ops_logs'])
const cap = 8000
const empty = () => ({count:0, before:0, after:0, saved:0})

function plainChild(name, result) {
  return !result.isError && !result.error &&
    (!name.startsWith('ops_') || result.value?.status === 'completed') &&
    !result.additionalContexts?.length && result.content?.every(b => b.type === 'text')
}

// A mixed program may also write files. Only consider the exact, unmodified
// stdout of a single completed test run, never summarize the wrapper itself.
function testOutput(exec, value, content) {
  if (!['pwsh','bash'].includes(exec.name) || value?.kind!=='foreground' ||
      value.exitCode!==1 || value.timedOut || value.aborted || value.signal || value.error ||
      value.sandbox?.denied || value.sandbox?.runnerFailed || value.sandbox?.enforcement==='partial' ||
      value.stderr?.text!=='' || value.stderr.truncated || value.stdout?.truncated ||
      value.stdout?.spillPath || value.stderr.spillPath) return false
  const cmd=exec.arguments?.command, stdout=value.stdout?.text
  if (typeof cmd!=='string' || !/^node(?:\.exe)?[ \t]+--test(?:[ \t]|$)/.test(cmd.trim()) ||
      /[\r\n;&|<>]/.test(cmd) || typeof stdout!=='string' || stdout.length<=cap || stdout.length>2_000_000 ||
      content?.length!==1 || content[0].text!==stdout+(stdout.endsWith('\n')?'':'\n')+'[exit code: 1]') return false
  return {length:stdout.length,hash:digest(stdout)}
}

function eligible(exec, result, decision) {
  if (exec.name !== 'run_code' || exec.parent !== undefined || exec.signal?.aborted ||
      decision.kind !== 'accept' || Object.hasOwn(decision,'content') || Object.hasOwn(decision,'value') ||
      result.isError || result.error || result.additionalContexts?.length ||
      result.content?.length !== 1 || result.content[0].type !== 'text') return
  const value = result.value
  if (!Array.isArray(value?.logs) || value.outputTruncated || value.sandbox?.denied || value.sandbox?.enforcement === 'partial' ||
      value.result !== undefined && typeof value.result !== 'string') return
  return result.content[0].text
}

// Classify short, complete source and documentation reads without retaining
// either filenames or text. The PTC program may reorder reads before printing.
const sourceCap = 13000
const digest = text => hash('sha256',text,'base64url')
const basename = path => path.split(/[\\/]/).at(-1)
export function sourceRead(value) {
  const {path,offset,lines=value?.items,totalLines=value?.lineCount} = value ?? {}
  if (typeof path !== 'string' || !/\.(?:[cm]?[jt]sx?|py|rs|go|java|cs|cpp|c|h|css|html|vue|svelte|mdx?|jsonc?|ya?ml|toml|sql|sh|ps1)$/i.test(path) ||
      value.view==='hex' || value.truncated || offset !== 1 || !Array.isArray(lines) ||
      !lines.length || totalLines !== lines.length || lines.length > 2000 ||
      lines.some((l,i)=>(l?.number ?? l?.line)!==i+1 || typeof l.text!=='string' ||
        l.text.length>2000 || /[\r\n]/.test(l.text))) return
  const body = lines.map(l=>l.text).join('\n')
  if (!body || body.length>64000) return
  return {id:digest(path), name:digest(basename(path)), hash:digest(body), rows:lines.length, chars:body.length}
}

function accumulate(docs,name,value) {
  const results = name==='read' ? [value] : name==='ops_inspect_local_file' ? [value?.data] :
    name==='ops_read_files' ? value?.data?.items : undefined
  if (!Array.isArray(results) || !results.length || docs.length+results.length>32) return
  for (const result of results) {
    const doc=sourceRead(result)
    if (!doc) return
    docs.push(doc)
  }
  return docs
}

// Only accept an exact partition into verified files. Optional headings must
// name the corresponding read and every body must match in full. Never copy
// untrusted headings or path fragments into the preview notice.
function grouped(text, docs) {
  if (text.length > 128000) return
  const lines = text.split('\n')
  if (lines.length > 66000) return
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1)+line.length+1)
  const rows = lines.map(line=>line.replace(/\r$/, ''))
  const rest = [...docs], groups = []
  let i=0
  while (rest.length) {
    while (rows[i]==='') i++
    if (rows[i]===undefined) return
    const first = i
    const heading = rows[i].length<=512 && digest(basename(rows[i].trim().replace(/^(?:[-=#]+|\/\/)\s*|\s*[-=#:]+$/g,'')))
    const labeled = rest.some(d=>d.name===heading)
    let n = -1, end
    for (let j=0;j<rest.length;j++) {
      const doc = rest[j]
      if (labeled && heading!==doc.name) continue
      const from = i + Number(labeled)
      end = from + doc.rows
      if (end>rows.length) continue
      const chunk=rows.slice(from,end)
      if (digest(chunk.join('\n'))===doc.hash ||
          digest(chunk.map((line,k)=>line.replace(/^(\d+)(?:\t| *[:|] ?)/, (p,num)=>+num===k+1?'':p)).join('\n'))===doc.hash) {
        n=j
        break
      }
    }
    if (n<0) return
    groups.push({first,last:end-1})
    rest.splice(n,1)
    i=end
  }
  if (rows.slice(i).some(Boolean)) return
  let left=0, right=groups.length-1
  const available=sourceCap-1024
  // Keep both ends (when they fit), favoring the smaller end at each step.
  while (left<right) {
    const head=offsets[groups[left].first], tail=Math.max(0,text.length-offsets[groups[right].last+1])
    const addHead=offsets[groups[left+1].first]+tail<=available
    const addTail=head+text.length-offsets[groups[right].first]<=available
    if (addHead && (!addTail || head<=tail)) left++
    else if (addTail) right--
    else break
  }
  if (!left && right===groups.length-1) return
  const files = groups.slice(left,right+1).map(({first,last},k)=>
    (left+k+1)+'='+ (first+1)+'–'+(last+1)).join('、')
  return {end:offsets[groups[left].first], start:Math.min(offsets[groups[right].last+1],text.length), files}
}

// The native read tool numbers physical lines and caps individual lines at
// 2,000 characters. Do not hide a line a subsequent read could not recover.
export function planPreview(text, docs, report) {
  if (typeof text !== 'string' || text.length <= cap || text.length > 2_000_000 ||
      !text.isWellFormed() || text.includes('\0') || text.includes('Full formatted result stored at:')) return
  // A stringified object must not turn into syntactically invalid JSON.
  if (/^\s*[\[{]/.test(text)) {
    try { JSON.parse(text); return } catch { /* ordinary log or numbered lines */ }
  }
  if (report) {
    const end=text.search(/^[✔✖] /m)
    if (end<0) return
    const start=end+report.length
    const stdout=text.slice(end,start)
    if (stdout.length!==report.length || digest(stdout)!==report.hash ||
        (!stdout.endsWith('\n') && start<text.length && text[start]!=='\n')) return
    const summary=summarizeTestReport(stdout.endsWith('\n')?stdout:stdout+'\n')
    if (summary) return recovery(text,end,start,{summary})
    return
  }
  let group
  if (docs?.length >= 2 && docs.length <= 32 && new Set(docs.map(d=>d.id)).size === docs.length) {
    const chars = docs.reduce((sum,d)=>sum+d.chars,0)
    if (text.length<=sourceCap && docs.every(d=>d.chars<=6000) && chars>=text.length/2) return
    group=grouped(text,docs)
    if (group && text.length<=sourceCap) return
  }
  const edge = (cap - 1024) / 2
  const end = group?.end ?? text.lastIndexOf('\n', edge - 1) + 1
  const start = group?.start ?? text.indexOf('\n', text.length - edge - 1) + 1
  if ((!group && (!end || start===text.length)) || end >= start) return
  return recovery(text,end,start,group)
}

function recovery(text,end,start,group) {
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
  return {end,start,lines,first,last,limit,...group}
}

async function preview(ctx, exec, text, range) {
  const sessionId = exec.agent?.session?.header?.id ?? exec.agent?.session?.id
  const store = ctx.get('spillStore')
  const tools = ctx.get('tools')
  if (!sessionId || !store?.saveText || !tools) return
  const read = exec.toolStep ? getBinding(tools,'read',exec.agent,exec.toolStep)
                             : tools.executable?.('read',exec.agent,exec.toolSet)
  if (!read) return
  const saved = await store.saveText({
    owner:{sessionId}, source:{kind:'tool',toolName:exec.name,callId:exec.callId,label:'result'},
    suggestedName:'run_code.txt', content:text,
  })
  if (typeof saved?.locator !== 'string' || !saved.locator || saved.bytes !== Buffer.byteLength(text) ||
      !saved.retrievalHint || exec.signal?.aborted) return
  const {end,start,lines,first,last,limit} = range
  const args = JSON.stringify({file_path:saved.locator, offset:first, limit})
  const call = 'await tools.read('+args+')'
  const label = range.summary ? '[测试报告摘要，退出码 1，保留失败项与统计，完整堆栈见原文。' : '[只读回传预览，'
  const notice = label+'共 '+lines+' 行。'+(range.summary?'汇总':'省略')+'原回传第 '+first+'–'+last+' 行（'+(start-end)+
    ' 字符），行号指回传文本。'+(range.files?'整文件省略（回传顺序编号=行范围）'+range.files+'。':'')+
    '完整内容已由宿主暂存。分段读取 '+(exec.toolStep?'inspect('+call+')':call)+'，按行推进 offset。'+
    saved.retrievalHint+']\n'
  if (notice.length > 1024) return
  return text.slice(0,end) + notice + (range.summary??'') + text.slice(start)
}

export function mountBudget(ctx, config = {}, disabled = new WeakSet()) {
  const states = new WeakMap()
  const stats = agent => ({...(states.get(agent)?.stats ?? empty())})
  stats.reset = agent => states.delete(agent)
  const call = exec => states.get(exec?.agent)?.calls.get(exec?.token)
  stats.wasPreview = exec => !!call(exec)?.after
  stats.isSourceBatch = exec => {
    const info = call(exec)
    return !!info?.safe && info.docs?.length>1
  }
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
      // 0.2 passes the symbol directly; newer hosts pair it with a registry.
      const parent = exec.parent?.token ?? exec.parent
      const calls = state.calls
      const info = calls.get(parent) ?? {safe:true, docs:[]}
      const plain = calls.get(exec.token)?.safe !== false && plainChild(exec.name,result)
      info.safe &&= plain && readOnly.has(exec.name)
      if (!plain) info.report=false
      else if (info.report!==false && !readOnly.has(exec.name) && !['write','edit','todo_write'].includes(exec.name))
        info.report=info.report ? false : testOutput(exec,result.value,result.content)
      if (info.docs) info.docs=info.safe ? accumulate(info.docs,exec.name,result.value) : undefined
      calls.set(parent,info)
      return
    }
    const info = state?.calls.get(exec.token)
    if (!info?.after || result.isError || result.content?.[0]?.text?.length !== info.after) return
    state.stats.count++
    if (info.report) state.stats.tests=(state.stats.tests??0)+1
    state.stats.before += info.before
    state.stats.after += info.after
    state.stats.saved += info.before-info.after
  })

  // Run after downstream policy. Never replace a denial, an existing spill
  // or a display selected by another plugin. Storage failure is fail-open.
  ctx.on('tools/post-execute', async (exec,result,next) => {
    const decision = await next()
    try {
      const info = call(exec)
      if ((!info?.safe && !info?.report) || disabled.has(exec.agent)) return decision
      const text = eligible(exec,result,decision)
      const range = text && planPreview(text,info.docs,info.report)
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
