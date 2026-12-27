import manifest from '../package.json' with {type:'json'}
import { writeFileSync } from 'node:fs'
import { mountTools } from './tools.mjs'
import { compactSdk } from './compact.mjs'
import { rewriteGuide, workflow, availableExamples } from './flow.mjs'

export const name = 'dsh-prompt-lean'
export const inject = ['systemPrompt']

const sectionName = 'prompt-lean:progress'
const progressText = '工具审批与沟通分开处理。长任务开始时简述计划，取得实质进展、遇到阻碍或长时间执行时，用一两句向用户说明进度和下一步，然后继续。简单任务直接回答。影响结果的关键歧义仍需澄清。遵守用户要求的语言、风格、静默及输出格式。'
const policyLabel = {
  'ask the user for approval': 'ask',
  'never ask the user for approval': 'never',
}
const transition = /^The user changed the approval policy from "([^"]+)" to "([^"]+)"\.$/
const previousFormat = /^The approval policy changed from "(ask|never)" to "(ask|never)" \(changed by the user\)\.$/

// Only rewrite generated notifications on their way to the model. Never
// modify agent/inbox, approval decisions, runtime-context or typed user text.
export function clarifyNotice(message) {
  if (message?.role !== 'user' || message.source?.kind !== 'user-approval' ||
      !Array.isArray(message.content) || message.content.length !== 1) return message
  const part = message.content[0]
  if (part?.type !== 'text' || typeof part.text !== 'string') return message
  const modern = transition.exec(part.text)
  const pair = modern ? modern.slice(1).map(key => Object.hasOwn(policyLabel, key) ? policyLabel[key] : null)
    : previousFormat.exec(part.text)?.slice(1)
  if (!pair || !pair[0] || !pair[1] || pair[0] === pair[1]) return message
  const effect = pair[1] === 'never' ? '不弹窗，仍需审批的工具请求会被拒绝' : '需要审批时可弹窗询问'
  const text = '【运行环境自动通知】工具审批策略 ' + pair.join(' → ') + '，' + effect +
    '。操作权限以当前沙箱和运行时规则为准。此变更不影响进度汇报、必要澄清或完成说明。'
  return { ...message, content: [{ ...part, text }] }
}

function rootConversation(original, context) {
  const header = context?.agent?.session?.header
  if (!context?.agent || header?.delegationDepth > 0 || context.agent.parent ||
      header?.outputSchema || context.outputSchema || header?.isSeeded === true) return false
  return !original.sections.some(s => s.complete || s.name === sectionName ||
    s.name === 'tool:structured_output' || s.name === 'tool:report' ||
    s.name?.startsWith('subagent:') || s.name?.startsWith('progress-updates:'))
}

const count = sections => sections.reduce((n,s)=>n+(typeof s.text==='string'?s.text.length:0),0)

// Observe finalized results only. Keep bounded counters, never arguments, content or paths.
function observe(ctx, disabled) {
  const meters = new WeakMap()
  ctx.on('tools/result', (exec, result) => {
    const agent = exec?.agent
    if (!agent || typeof agent !== 'object' || disabled.has(agent)) return
    let meter = meters.get(agent)
    if (!meter) {
      meter = {runs:0, nested:0, reads:0, peak:0, direct:0, errors:0, pending:new Map()}
      meters.set(agent, meter)
    }
    if (result?.isError) meter.errors++
    const root = exec.rootCallId ?? exec.callId
    if (exec.parent !== undefined) {
      meter.nested++
      if (exec.name === 'read') meter.reads++
      if (root !== undefined) {
        const n = (meter.pending.get(root) ?? 0) + 1
        meter.pending.set(root, n)
        if (meter.pending.size > 128) meter.pending.delete(meter.pending.keys().next().value)
      }
    } else if (exec.name === 'run_code') {
      meter.runs++
      meter.peak = Math.max(meter.peak, meter.pending.get(root) ?? 0)
      meter.pending.delete(root)
    } else meter.direct++
  })
  return meters
}

function command(ctx, stats, disabled, meters, api) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['commands'], child => {
    child.commands.register({
      name:'lean', description:'查看工具提示词精简数据、示例，或切换本会话的优化',
      input:{hint:'status | examples | bash | reset | off | on'},
      handler:({agent,rawInput=''})=>{
        const key=rawInput.trim()
        if (key==='bash') return {kind:'success',text:(api.status?.(agent)??'扩展工具尚未就绪。')+
          '\n需要跨调用保留目录和变量时，让助手使用 ops_bash 的 persistent:true。用 /lean reset 关闭 Bash 并清空按需工具、临时引用和计划。'}
        if (key==='reset') return api.reset ? api.reset(agent,true).then(()=>({kind:'success',text:'本会话的 Bash 和临时状态已清空。'})) : {kind:'error',text:'扩展工具尚未就绪。'}
        if (key==='off' || key==='on') {
          if (key==='off') {disabled.add(agent); api.reset?.(agent,true).catch(e=>ctx.logger?.warn?.(e.message))}
          else disabled.delete(agent)
          stats.delete(agent)
          meters.delete(agent)
          return {kind:'success',text:'本会话后续请求的提示词优化已'+(key==='off'?'关闭。':'开启。')+'权限和历史记录保持原样。'}
        }
        const data=stats.get(agent)
        const ok=text=>({kind:'success',text})
        if (key==='examples') {
          if (!data?.examples.length) return ok('当前还没有可展示的 TypeScript 工具示例。请先在 PTC 会话发送一条普通消息。')
          return ok('以下为可用工具的程序示例，仅展示，未执行。\n\n'+data.examples.map(s=>'~~~ts\n'+s+'\n~~~').join('\n\n'))
        }
        if (key && key!=='status') return {kind:'error',text:'支持 /lean、/lean examples、/lean bash、/lean reset、/lean on、/lean off。'}
        if (disabled.has(agent)) return ok('本会话已关闭优化。使用 /lean on 恢复。')
        if (!data) return ok('插件已加载，尚未组装本会话的下一次请求。')
        const m=meters.get(agent)
        const usage=m ? '\n本会话已完成 run_code '+m.runs+' 次，子调用 '+m.nested+' 次（其中读文件 '+m.reads+' 次），单次最多 '+m.peak+' 个子调用。其他直接调用 '+m.direct+' 次，错误结果共 '+m.errors+' 个。' : ''
        return ok('最近一次组装的提示词段共 '+data.before+' → '+data.after+' 字符，'+
          '净变化 '+(data.after-data.before)+'。计量在变量展开前，仅供比较。'+
          '\n工具声明 '+data.sdkBefore+' → '+data.sdkAfter+' 字符。可用 /lean examples 查看示例。'+usage+(api.status?'\n'+api.status(agent):''))
      }
    })
  })
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const stats=new WeakMap(), disabled=new WeakSet()
  const api=mountTools(ctx,disabled,config)
  const flow=config.flow!==false
  let lastInput, lastResult
  if (config.compact !== false || config.progress !== false || flow) {
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const original = await next()
      const agent=context?.agent
      if (disabled.has(agent) || !Array.isArray(original?.sections)) return original
      try {
        let changed=false, sdkBefore=0, sdkAfter=0
        const sections = original.sections.map(section => {
          const input=section.text
          if (typeof input!=='string' || !input || input.length>2_000_000) return section
          let text=input
          if (section.name==='tools:sdk') {
            sdkBefore=input.length
            if (input!==lastInput) {
              lastResult=config.compact===false ? input : compactSdk(input)
              if (flow) lastResult=rewriteGuide(section.name,lastResult)
              lastInput=input
            }
            text=lastResult
            sdkAfter=text.length
          } else if (flow) text=rewriteGuide(section.name,input)
          if (text===input) return section
          changed=true
          return {...section,text}
        })
        const root=rootConversation(original, context)
        if (flow && !sections.some(s=>s.name==='prompt-lean:flow' || s.complete)) {
          const text=workflow(sections,original.tools)
          if (text) {
            sections.push({name:'prompt-lean:flow',text,interpolate:false})
            changed=true
          }
        }
        if (config.progress !== false && root) {
          sections.push({name:sectionName,text:progressText,interpolate:false})
          changed=true
        }
        if (agent && typeof agent==='object') stats.set(agent,{before:count(original.sections),after:count(sections),
          sdkBefore,sdkAfter,examples:flow && sdkBefore?availableExamples(sections,original.tools):[]})
        return changed ? {...original,sections} : original
      } catch {
        return original
      }
    })
  }
  if (config.approval !== false) {
    ctx.on('agent/pre-step', async (payload,next) => {
      const result=await next()
      if (disabled.has(payload?.agent) || result?.kind!=='enter' || !Array.isArray(result.messages)) return result
      const messages=result.messages.map(clarifyNotice)
      return messages.some((m,i)=>m!==result.messages[i]) ? {...result,messages} : result
    })
  }
  if (config.command!==false && typeof ctx.inject==='function') command(ctx,stats,disabled,observe(ctx,disabled),api)
  ctx.logger?.info?.('dsh-prompt-lean '+manifest.version+' ready')
  // Only the standalone desktop install has this versioned directory layout.
  // Keep one local receipt for --status, with no prompts, paths or account data.
  if (!process.env.DSH_TEST_APP &&
      /\/local-plugins\/dsh-prompt-lean\/[a-f0-9]{16}\/src\/index\.mjs$/.test(new URL(import.meta.url).pathname)) {
    try {
      const receipt={pid:process.pid,loadedAt:new Date().toISOString()}
      writeFileSync(new URL('../loaded.json',import.meta.url),JSON.stringify(receipt)+'\n',{mode:0o600})
    } catch { /* Read-only installs still work. */ }
  }
}
