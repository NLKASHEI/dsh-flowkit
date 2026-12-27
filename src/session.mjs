import { randomUUID } from 'node:crypto'
import { pathHints } from './path-hints.mjs'

export const progressText = '工具审批只管权限。长任务先用一句正文说计划，之后约 45 秒合并汇报一次，只说新发现和下一步。其余步骤直接调用工具，勿逐步播报。关键阻碍或需用户决定时及时说明。思考、工具标题不算汇报。简单任务直接答，服从用户指定的频率、静默和格式。'
export const scopeText = '先分清咨询与执行。仅询问可行性、原因或方案时只读核查并回答，不制作补丁或改文件。明确委托就按范围完成，只有关键歧义才澄清。'

// Model context follows the host's source-attributed snapshot format. No
// synthetic assistant reply, changes to typed messages, timers or extra runs.
function snapshot(text) {
  const kind = 'dsh-prompt-lean'
  return {id:randomUUID(),role:'user',source:{kind,form:'snapshot',sections:[{name:kind,text}]},
    content:[{type:'text',text}]}
}

function counters() {
  return {runs:0,nested:0,reads:0,peak:0,direct:0,errors:0,failed:0,exits:0,chars:0,
    pending:new Map(),reports:0,reminders:0,pace:0,paths:0,repeats:0,plans:0,logs:0,todoChecks:0,syntax:0}
}

function begin(turn, now, meter, flow) {
  return {turn,meter,step:0,mark:now,paths:flow ? pathHints() : null,
    searches:0,large:false,problem:false,noted:new Set()}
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

// Classify only explicit user instructions. Never infer a plan from tool output.
function opening(state, text, caps) {
  if (feasibility.test(text)) return '核对请求范围。若只是询问可行性，给出结论、依据与限制即可。只有用户明确要求执行时才改动。'
  if (state.muted) return
  const hints=[]
  const logs=/日志|抓包|\.(?:log|jsonl|ndjson)\b|\blogs?\b/i.test(text)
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
  if (logs && !state.noted.has('log')) {
    hints.push('日志按全部条件筛选后关联。保留原行号，只回传命中项、计数、遗漏和解析失败。'+
      (caps.logTool?'键值或 JSONL 优先用字段筛选，可在首批读取中 await tools.ops_load_sdk({tools:["grep"]})，下步再用。':''))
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
    const failed = exec.name?.startsWith('ops_') && ['rejected','conflict','error','unknown'].includes(value?.status)
    const badExit = ['pwsh','bash','ops_bash'].includes(exec.name) && value?.kind==='foreground' &&
      (value.timedOut || value.aborted || (Number.isInteger(value.exitCode) && value.exitCode!==0))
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
      const text=Array.isArray(input.content) ? input.content.filter(p=>p.type==='text').map(p=>p.text).join('\n') : ''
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
    const repeat=state.paths?.takeRepeat()
    if (repeat) state.meter.repeats++
    const hints=[progress && progressHint(state,now),path,repeat,caps.todo && todoHint(state,now)].filter(Boolean)
    function once(key,needed,text) {
      if (flow && needed && !state.noted.has(key)) {
        hints.push(text)
        state.noted.add(key)
      }
    }
    once('search',!path && state.searches>=5,'刚才搜索密集。能合并的同范围关键词用一次正则，独立只读请求限量并行。')
    once('large',state.large,'上一步回传过大。包括直接读日志时，在程序内先筛选再去重，保留原行号、计数、遗漏和错误，不打印原始全集。')
    if (state.sameSyntax && !state.noted.has('syntax')) {
      once('syntax',true,'连续出现同类语法错误。先检查两版共有的表达式、引号和保留字，解构字段用别名。缩小到最小片段验证后再继续，勿重放已生效的写入。')
      state.meter.syntax++
    }
    once('check',!path && !state.sameSyntax && state.problem,'发现失败或非零退出。核对原因及已生效的改动，修正后针对性复查，按实际验证的版本与范围汇报。')
    state.searches=0
    state.large=state.problem=state.sameSyntax=false
    if (hints.length) return snapshot(hints.join('\n'))
  }
  return {meters,prepare,reset(agent){meters.delete(agent);live.delete(agent.session)}}
}
