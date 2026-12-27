import { randomUUID } from 'node:crypto'

export const progressText = '工具审批只管权限。长任务先用一句正文说计划，阶段完成、受阻或持续工作时，在下一次工具调用前用用户的语言说清发现和下一步，再继续。思考、工具标题不算汇报。简单任务直接答，尊重静默和格式要求。'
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
    pending:new Map(),reports:0,reminders:0}
}

function begin(turn, now) {
  return {turn,mark:now,last:0,step:0,muted:false,reminded:false,
    searches:0,large:false,problem:false,noted:new Set()}
}

const silent = /静默|(?:不用|不要|无需|别|不必).{0,8}(?:汇报|播报|报告进度)|只(?:要|给|输出|返回|回复)(?:最终|结果|答案|[ ]?json)|\b(?:silently|no progress (?:updates|reports)|only (?:return|output) (?:the final|json))\b/i
const feasibility = /(?:我)?(?:要是|如果|假如)(?:我)?想.{0,100}(?:可以|可行|能行|行[吗么不])|(?:只|先)(?:问问|分析|讨论|评估|看看可行性)|(?:可行性如何|是否可行|能否实现|is (?:it|this|that) (?:possible|feasible))/i

// Observe completion values, never retain arguments, paths, output or user text.
export function monitor(ctx, config, disabled, stats) {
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
    if (event.data?.turn !== state.turn) return
    if (event.type === 'tool/result' && Array.isArray(event.data.message?.content)) {
      const chars = event.data.message.content.reduce((n,p)=>n+(p.text?.length??0),0)
      state.meter.chars+=chars
      if (chars>10000) state.large=true
      return
    }
    if (event.type !== 'assistant/message' || !Array.isArray(event.data.message?.content)) return
    const blocks = event.data.message.content
    const working = blocks.some(p=>p.type==='tool-call')
    state.step = working ? event.data.step : 0
    if (working && blocks.some(p=>p.type==='text' && p.text?.trim())) {
      state.mark = event.time
      state.last = event.data.step
      state.meter.reports++
    }
  })

  ctx.on('tools/result',(exec,result)=>{
    const agent = exec?.agent
    if (!agent || typeof agent !== 'object' || disabled.has(agent)) return
    const m = meter(agent), state = live.get(agent.session)
    const root = exec.rootCallId ?? exec.callId
    const value = result?.value
    const failed = exec.name?.startsWith('ops_') && ['rejected','conflict','error','unknown'].includes(value?.status)
    const badExit = ['pwsh','bash','ops_bash'].includes(exec.name) && value?.kind==='foreground' &&
      (value.timedOut || value.aborted || (Number.isInteger(value.exitCode) && value.exitCode!==0))
    if (result?.isError) m.errors++
    else if (failed) m.failed++
    else if (badExit) m.exits++
    if (state && (result?.isError || failed || badExit)) state.problem=true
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
      m.runs++
      m.peak=Math.max(m.peak,m.pending.get(root)??0)
      m.pending.delete(root)
    } else m.direct++
  })

  function prepare({agent,turn,step,signal}, messages, now=Date.now()) {
    const session=agent?.session
    if (!session || signal?.aborted || !stats.get(agent)?.root || disabled.has(agent) || !step) {
      live.delete(session)
      return
    }
    let state=live.get(session)
    if (!state || state.turn!==turn) {
      state={...begin(turn,now),meter:meter(agent)}
      live.set(session,state)
    }
    const input=messages.findLast(m=>m?.source?.kind==='user')
    if (input) {
      const text=Array.isArray(input.content) ? input.content.filter(p=>p.type==='text').map(p=>p.text).join('\n') : ''
      state.muted=silent.test(text)
      state.mark=now
      state.last=step-1
      if (flow && feasibility.test(text)) return snapshot('核对请求范围。若只是询问可行性，给出结论、依据与限制即可。只有用户明确要求执行时才改动。')
      return
    }
    // Only a continuation of actual tool use may get a reminder. A completed
    // step, a rejected request, and a fresh/empty turn can never be restarted.
    if (!state.step || state.step!==step-1) return
    const hints=[]
    const gap=state.step-state.last
    if (progress && !state.muted && gap>0 &&
        (gap>=(state.reminded?7:4) || now-state.mark>=(state.reminded?45000:30000))) {
      hints.push('若仍需调用工具，先用一两句可见正文汇报已确认的发现和下一步，随后继续。已完成就直接给结论，遵守用户的静默或格式要求。')
      state.mark=now
      state.last=state.step
      state.reminded=true
      state.meter.reminders++
    }
    function once(key,needed,text) {
      if (flow && needed && !state.noted.has(key)) {
        hints.push(text)
        state.noted.add(key)
      }
    }
    once('search',state.searches>=5,'刚才搜索密集。能合并的同范围关键词用一次正则，独立只读请求限量并行。')
    once('large',state.large,'上一步回传过大。后续先在程序内筛选、去重，仅返回关键片段、位置和遗漏范围。')
    once('check',state.problem,'发现失败或非零退出。核对原因及已生效的改动，修正后针对性复查，按实际验证的版本与范围汇报。')
    state.searches=0
    state.large=state.problem=false
    if (hints.length) return snapshot(hints.join('\n'))
  }
  return {meters,prepare,reset(agent){meters.delete(agent);live.delete(agent.session)}}
}
