import { randomUUID } from 'node:crypto'
import { pathHints } from './path-hints.mjs'

export const progressText = '工具审批只管权限。长任务先用一句正文说计划，约 45 秒合并汇报新发现和下一步，遇阻及时说明。思考、工具标题不算汇报。简单任务直接答，服从用户的频率、静默和格式要求。'
export const scopeText = '咨询可行性、原因或方案时只读核查。明确委托按范围执行，有关键歧义再澄清。'

// Model context follows the host's source-attributed snapshot format. No
// synthetic assistant reply, changes to typed messages, timers or extra runs.
function snapshot(text) {
  const kind = 'dsh-flowkit'
  return {id:randomUUID(),role:'user',source:{kind,form:'snapshot',sections:[{name:kind,text}]},
    content:[{type:'text',text}]}
}

function counters() {
  return {runs:0,nested:0,reads:0,peak:0,ops:0,direct:0,errors:0,failed:0,exits:0,chars:0,
    pending:new Map(),reports:0,reminders:0,pace:0,paths:0,repeats:0,plans:0,logs:0,todoChecks:0,syntax:0}
}

function begin(turn, now, meter, flow) {
  return {turn,meter,step:0,mark:now,paths:flow ? pathHints() : null,
    searches:0,logHits:0,large:false,problem:false,noted:new Set()}
}

function progressHint(state, now) {
  if (state.muted) return
  const elapsed=now-state.mark
  if (elapsed >= (state.started ? 45000 : 30000)) {
    state.mark=now
    state.started=true
    state.meter.reminders++
    return '若仍需调用工具，先用一句可见正文汇报新发现和下一步，随后继续。已完成就直接给结论，遵守用户的静默或格式要求。'
  }
  if (state.rapid && elapsed<15000 && now>=(state.nextPace??0)) {
    state.nextPace=now+60000
    state.meter.pace++
    return '刚连续汇报过，接下来直接调用工具，普通进展约 45 秒合并一次。关键阻碍、用户另有要求或已完成时照常说明。'
  }
}

function todoHint(state, now) {
  const todo=state.todo
  if (!todo || state.muted || todo.checked || state.step-todo.step<4 || now-todo.time<60000) return
  todo.checked=true
  state.meter.todoChecks++
  return '清单仍有 '+todo.open+' 项未完成。阶段变化时在下一批操作中用 todo_write 同步已验证进展，不单独开一轮。'
}

const customPace = /每(?:一?步|.{1,10}(?:秒|分钟|次|步)).{0,8}(?:汇报|播报|进度|报告)|(?:report|update).{0,15}every (?:step|\d+)/i
const silent = /静默|(?:不用|不要|无需|别|不必).{0,8}(?:汇报|播报|报告进度)|只(?:要|给|输出|返回|回复)(?:最终|结果|答案|[ ]?json)|\b(?:silently|no progress (?:updates|reports)|only (?:return|output) (?:the final|json))\b/i
const feasibility = /(?:我)?(?:要是|如果|假如)(?:我)?想.{0,100}(?:可以|可行|能行|行[吗么不])|(?:只|先)(?:问问|分析|讨论|评估|看看可行性)|(?:可行性如何|是否可行|能否实现|is (?:it|this|that) (?:possible|feasible))/i

const logSource = /日志|抓包|\.(?:log|jsonl|ndjson)\b|\b(?:logs?|jsonl|ndjson)\b/i
const nativeOnly = /(?:不用|不要|别用|禁用|关闭).{0,8}(?:工具|扩展|ops_|flowkit)|(?:仅|只)用原生|\b(?:no tools|native only)\b/i
const textOf = message => Array.isArray(message.content)
  ? message.content.filter(p=>p?.type==='text').map(p=>p.text).join('\n') : ''

// One read-only declaration, chosen from explicit user text before the SDK freezes.
export function requestedReader(message) {
  const text=textOf(message)
  if (feasibility.test(text) || nativeOnly.test(text)) return
  if (logSource.test(text) && /筛选|过滤|关联|查询|统计|定位|检索|搜索|查找|提取|汇总|分析|\b(?:filter|correlate|search|extract|count|analy[sz]e)\b/i.test(text)) {
    return /纯文本|正则|堆栈|ops_grep|\b(?:regex|plain text|stack trace)\b/i.test(text) ? 'grep' : 'logs'
  }
  if (!/读取|审阅|查看|通读|检查|对比|比较|核对|提取|汇总|总结|分析|读一下|看看|\b(?:read|review|compare|extract|inspect|summari[sz]e|analy[sz]e)\b/i.test(text)) return
  if (/\bpdf\b/i.test(text)) return 'read_pdf'
  if (/\bdocx\b/i.test(text)) return 'read_docx'
  if (/\b(?:csv|tsv)\b/i.test(text)) return 'read_table'
  if (!logSource.test(text) && /批量读|批量读取|(?:多个|多份|这些|[两二三四五六七八九十\d]+[份个])(?:文本|文件|源码|配置)|\b(?:multiple|several|these|\d+) (?:text )?files\b/i.test(text)) return 'read_files'
}

// Classify only explicit user instructions. Never infer a plan from tool output.
function opening(state, text, caps) {
  if (feasibility.test(text)) return '核对请求范围。若只是询问可行性，给出结论、依据与限制即可。只有用户明确要求执行时才改动。'
  if (state.muted) return
  const hints=[]
  const logs=logSource.test(text)
  const multi=/多(?:个|项|处|模块|阶段|文件)|跨(?:文件|项目|模块)|所有|逐[项个条]|\bmulti(?:ple|[- ]stage|[- ]file)\b/i.test(text)
  const fix=/修复|修好|修正|修掉|改动|重构|实现|部署|迁移|\b(?:fix|implement|refactor|migrate|deploy)\b/i.test(text)
  const verify=/回归|验收|验证|测试|复现|回放|发布|\b(?:test\w*|verify|reproduce|release)\b/i.test(text)
  const noPlan=/(?:不要|不用|无需|别|不必).{0,10}(?:计划|清单|todo)|只读|(?:不|别)(?:要)?改动|\b(?:no|skip|without) (?:a )?(?:todo|plan|checklist)/i
  if (caps.todo && !state.todo && !state.noted.has('plan') &&
      fix && (multi || verify && logs) && !noPlan.test(text)) {
    hints.push('多阶段执行时，将 todo_write 和首批检查放在同一步。按验收目标合并清单，已有清单沿用。')
    state.noted.add('plan')
    state.meter.plans++
  }
  if (logs && !nativeOnly.test(text) && !state.noted.has('log')) {
    const route=caps.logReader==='ops_logs'?'结构化日志先用 ops_logs({path}) 查键名，已知键时直接加 where、fields，避免从头通读。':
      caps.logReader==='ops_grep'?'普通文本用 ops_grep 的 pattern，结构化字段筛选才加 logFormat、where 和 fields。':
      caps.logTool?'如需额外工具，用 ops_load_sdk 选择 ops_status 的 available 中列出的接口。':''
    hints.push(route+'按全部条件关联日志，保留原行号、计数、遗漏和解析失败，勿回传整份日志。')
    state.noted.add('log')
    state.meter.logs++
  }
  return hints.join('\n')
}

// Classify only the host's first diagnostic, never source lines or user logs.
function syntaxKind(message) {
  if (!message.isError) return
  const first=message.content[0]?.text?.slice(0,300).split('\n',1)[0]
  return /^(?:Error: )?(?:code run failed \(exception\): )?(SyntaxError\b|Expression expected\b|Unexpected (?:token|identifier|reserved word)\b|Identifier expected\b)/i.exec(first)?.[1]?.toLowerCase()
}

// Observe completion values, never retain arguments, paths, output or user text.
export function monitor(ctx, config, disabled, stats, budget) {
  const meters = new WeakMap(), live = new WeakMap()
  const progress = config.progress !== false, flow = config.flow !== false
  function meter(agent) {
    if (!meters.has(agent)) meters.set(agent, counters())
    return meters.get(agent)
  }
  ctx.on('session/event', (session, event) => {
    const state = live.get(session)
    if (!state) return
    if (event.type === 'turn/end') return live.delete(session)
    // Native todo/write is a full session snapshot, without a turn number.
    if (flow && event.type==='todo/write' && Array.isArray(event.data?.todos)) {
      const open=event.data.todos.filter(t=>t?.status==='pending'||t?.status==='in_progress').length
      state.todo=open ? {open,step:state.step,time:event.time,checked:false} : null
      return
    }
    if (event.data?.turn !== state.turn) return
    if (event.type === 'tool/result' && Array.isArray(event.data.message?.content)) {
      const chars = event.data.message.content.reduce((n,p)=>n+(p.text?.length??0),0)
      state.meter.chars+=chars
      if (flow) {
        const kind=syntaxKind(event.data.message)
        state.sameSyntax=!!kind && kind===state.lastSyntax
        state.lastSyntax=kind
      }
      if (state.paths && event.data.message.content.some(p=>p.text?.includes('Full formatted result stored at:'))) state.paths.preview()
      if (chars>10000 && !state.sourceCalls?.delete(event.data.message.toolCallId)) state.large=true
      return
    }
    if (event.type !== 'assistant/message' || !Array.isArray(event.data.message?.content)) return
    const blocks = event.data.message.content
    const working = blocks.some(p=>p.type==='tool-call')
    state.step = working ? event.data.step : 0
    if (working && blocks.some(p=>p.type==='text' && p.text?.trim())) {
      state.rapid=state.reportAt!=null && event.time-state.reportAt<15000
      state.reportAt=state.mark=event.time
      state.started=true
      state.meter.reports++
    }
  })

  ctx.on('tools/result',(exec,result)=>{
    const agent = exec?.agent
    if (!agent || typeof agent !== 'object' || disabled.has(agent)) return
    const m = meter(agent), state = live.get(agent.session)
    const badPath = state?.paths?.observe(exec,result)
    const root = exec.rootCallId ?? exec.callId
    const value = result?.value
    if (exec.name?.startsWith('ops_') && !['ops_load_sdk','ops_status'].includes(exec.name)) m.ops++
    const failed = exec.name?.startsWith('ops_') && ['rejected','conflict','error','unknown'].includes(value?.status)
    const badExit = ['pwsh','bash','ops_bash'].includes(exec.name) && value?.kind==='foreground' &&
      (value.timedOut || value.aborted || (Number.isInteger(value.exitCode) && value.exitCode!==0))
    if (flow && state && (exec.name==='ops_logs' || exec.name==='ops_grep') && !result?.isError) {
      const data=value?.data
      if (data?.logHint==='empty-fields' || data?.logHint==='wide-query') state.logRetry=true
      else if (value?.status==='completed' && data?.invalidRows===0 && data.items?.[0]?.fields) state.logHits++
    }
    if (result?.isError) m.errors++
    else if (failed) m.failed++
    else if (badExit) m.exits++
    if (state && !badPath && (result?.isError || failed || badExit)) state.problem=true
    if (exec.parent !== undefined) {
      m.nested++
      if (exec.name==='read') m.reads++
      if (state && exec.name==='grep') state.searches++
      if (root!==undefined) {
        m.pending.set(root,(m.pending.get(root)??0)+1)
        if (m.pending.size>128) m.pending.delete(m.pending.keys().next().value)
      }
      return
    }
    if (exec.name==='run_code') {
      if (state?.paths && budget?.wasPreview?.(exec)) state.paths.preview()
      if (state?.paths && root!=null && budget?.isSourceBatch?.(exec)) (state.sourceCalls??=new Set()).add(root)
      m.runs++
      m.peak=Math.max(m.peak,m.pending.get(root)??0)
      m.pending.delete(root)
    } else m.direct++
  })

  function prepare({agent,turn,step,signal}, messages, now=Date.now()) {
    const session=agent?.session
    const caps=stats.get(agent)
    if (!session || signal?.aborted || !caps?.root || disabled.has(agent) || !step) {
      live.delete(session)
      return
    }
    let state=live.get(session)
    if (!state || state.turn!==turn) {
      state=begin(turn,now,meter(agent),flow)
      live.set(session,state)
    }
    state.sourceCalls?.clear()
    const input=messages.findLast(m=>m?.source?.kind==='user')
    if (input) {
      const text=textOf(input)
      state.sameSyntax=false
      state.lastSyntax=undefined
      state.muted=silent.test(text) || customPace.test(text)
      state.mark=now
      state.reportAt=undefined
      state.started=state.rapid=false
      const hint=flow && opening(state,text,caps)
      return hint ? snapshot(hint) : undefined
    }
    // Only a continuation of actual tool use may get a reminder. A completed
    // step, a rejected request, and a fresh/empty turn can never be restarted.
    if (!state.step || state.step!==step-1) return
    const path=state.paths?.take()
    if (path) state.meter.paths++
    const broad=state.paths?.takeBroad()
    const repeat=state.paths?.takeRepeat()
    if (repeat) state.meter.repeats++
    const hints=[progress && progressHint(state,now),path,repeat,caps.todo && todoHint(state,now)].filter(Boolean)
    function once(key,needed,text) {
      if (flow && needed && !state.noted.has(key)) {
        hints.push(text)
        state.noted.add(key)
      }
    }
    if (caps.logReader && !state.muted) {
      once('log-filter',state.logRetry,'按 data.nextAction 核对 data.keys 或加 where 缩小范围，避免分段读全文。')
      once('log-reuse',!state.logRetry && state.logHits>1,'复用已筛出的字段和行号做关联，仅按缺项、嵌套值或核验需要定点补读。')
    }
    once('search',!path && state.searches>=5,'刚才搜索密集。能合并的同范围关键词用一次正则，独立只读请求限量并行。')
    if (broad && !repeat && !state.muted) {
      const route=caps.logReader==='ops_logs'?'结构化日志用 ops_logs 按条件筛选。':''
      hints.push('大段读取仅展示部分内容。复用已有结果，按行号只补缺口，避免从头重读。'+route)
    } else once('large',state.large && !repeat && !state.logRetry,'上一步回传过大。在程序内先筛选去重，保留原行号、计数、遗漏和错误。')
    if (state.sameSyntax && !state.noted.has('syntax')) {
      once('syntax',true,'连续出现同类语法错误。先检查两版共有的表达式、引号和保留字，解构字段用别名。缩小到最小片段验证后再继续，勿重放已生效的写入。')
      state.meter.syntax++
    }
    once('check',!path && !state.sameSyntax && state.problem,'发现失败或非零退出。核对原因及已生效的改动，修正后针对性复查，按实际验证的版本与范围汇报。')
    state.searches=state.logHits=0
    state.large=state.problem=state.sameSyntax=state.logRetry=false
    if (hints.length) return snapshot(hints.join('\n'))
  }
  return {meters,prepare,reset(agent){meters.delete(agent);live.delete(agent.session)}}
}
