import { monitor, progressText, scopeText } from './session.mjs'
import { mountBudget } from './budget.mjs'
import { mountProgress } from './client-state.mjs'
import manifest from '../package.json' with {type:'json'}
import { writeFileSync } from 'node:fs'
import { mountTools } from './tools.mjs'
import { compactSdk } from './compact.mjs'
import { rewriteGuide, workflow, availableExamples, capabilities } from './flow.mjs'

export const name = manifest.name
export const inject = ['systemPrompt']

const sectionName = 'prompt-lean:progress'
const cadenceText = '同类进展约 45 秒合并汇报一次，遵从用户的静默、频率和格式要求。'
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
  return !original.sections.some(s => s.complete || s.name === sectionName || s.name === 'prompt-lean:scope' ||
    s.name === 'tool:structured_output' || s.name === 'tool:report' ||
    s.name?.startsWith('subagent:') || s.name?.startsWith('progress-updates:'))
}

const count = sections => sections.reduce((n,s)=>n+(typeof s.text==='string'?s.text.length:0),0)

function registerCommands(ctx, stats, disabled, tracker, api, budget) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['commands'], child => {
    const command = {
      input:{hint:'status | examples | bash | reset | off | on'},
      handler:({agent,rawInput=''})=>{
        const key=rawInput.trim()
        if (key==='bash') return {kind:'success',text:(api.status?.(agent)??'扩展工具尚未就绪。')+
          '\n需要跨调用保留目录和变量时，让助手使用 ops_bash 的 persistent:true。用 /flowkit reset 关闭 Bash 并清空按需工具、临时引用和计划。'}
        if (key==='reset') {
          tracker.reset(agent)
          budget.reset(agent)
          return Promise.resolve(api.reset?.(agent,true)).then(()=>({kind:'success',text:'本会话的临时状态和统计已清空。'}))
        }
        if (key==='off' || key==='on') {
          if (key==='off') {disabled.add(agent); api.reset?.(agent,true).catch(e=>ctx.logger?.warn?.(e.message))}
          else disabled.delete(agent)
          budget.reset(agent)
          stats.delete(agent)
          tracker.reset(agent)
          return {kind:'success',text:'本会话的 DSH FlowKit 优化已'+(key==='off'?'关闭。':'开启。')+'权限和历史记录保持原样。'}
        }
        const data=stats.get(agent)
        const ok=text=>({kind:'success',text})
        if (key==='examples') {
          if (!data?.examples.length) return ok('当前还没有可展示的 TypeScript 工具示例。请先在 PTC 会话发送一条普通消息。')
          return ok('以下为可用工具的程序示例，仅展示，未执行。\n\n'+data.examples.map(s=>'~~~ts\n'+s+'\n~~~').join('\n\n'))
        }
        if (key && key!=='status') return {kind:'error',text:'使用 /flowkit 查看状态，或加上 status、examples、bash、reset、on、off。/lean 支持相同参数。'}
        if (disabled.has(agent)) return ok('本会话已关闭 DSH FlowKit 优化。使用 /flowkit on 恢复。')
        if (!data) return ok('DSH FlowKit 已加载，尚未组装本会话的下一次请求。')
        const m=tracker.meters.get(agent), b=budget(agent)
        const usage=m ?
          '\n本会话已完成 run_code '+m.runs+' 次，子调用 '+m.nested+' 次（其中读文件 '+m.reads+' 次），单次最多 '+m.peak+' 个子调用。其他直接调用 '+m.direct+' 次，错误结果共 '+m.errors+' 个。'+
          '专属工具调用 '+m.ops+' 次（不含加载和状态查询），扩展失败 '+m.failed+' 次，命令异常 '+m.exits+' 次。'+
          '\n顶层工具回传 '+m.chars+' 字符。进度提醒 '+m.reminders+' 次，带可见正文的工具步骤 '+m.reports+' 次。'+
          '\n合并汇报提醒 '+m.pace+' 次，路径纠错提醒 '+m.paths+' 次，重复读取提醒 '+m.repeats+' 次。'+
          '建清单提醒 '+m.plans+' 次，清单核对 '+m.todoChecks+' 次，日志筛选提示 '+m.logs+' 次，重复语法错误提醒 '+m.syntax+' 次。'+
          (b.count ? '只读预览 '+(b.count-(b.tests??0))+' 次，测试摘要 '+(b.tests??0)+' 次，共少回传 '+b.saved+' 字符。' : '') : ''
        return ok('最近一次组装的提示词段共 '+data.before+' → '+data.after+' 字符，'+
          '净变化 '+(data.after-data.before)+'。计量在变量展开前，仅供比较。'+
          '\n工具声明 '+data.sdkBefore+' → '+data.sdkAfter+' 字符。可用 /flowkit examples 查看示例。'+usage+(api.status?'\n'+api.status(agent):''))
      }
    }
    child.commands.register({ name:'flowkit', description:'查看 DSH FlowKit 统计、工具示例与 Bash 状态，或切换本会话的优化', ...command })
    child.commands.register({ name:'lean', description:'DSH FlowKit 的兼容命令，参数与 /flowkit 相同', ...command })
  })
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const stats=new WeakMap(), disabled=new WeakSet()
  const budget=mountBudget(ctx,config,{has:agent=>disabled.has(agent)||!stats.get(agent)?.root})
  const tracker=monitor(ctx,config,disabled,stats,budget)
  mountProgress(ctx,config)
  const api=mountTools(ctx,disabled,config)
  const flow=config.flow!==false
  let lastInput, lastResult
  if (config.compact !== false || config.progress !== false || config.budget !== false || flow) {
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
        const tools=original.tools ?? context?.toolStep?.declarations
        const names=flow ? capabilities(sections,tools) : new Set()
        const sdkOrder=sections.find(s=>s.name==='tools:sdk')?.order
        const order=Number.isFinite(sdkOrder)?sdkOrder:5000
        if (flow && !sections.some(s=>s.name==='prompt-lean:flow' || s.complete)) {
          const text=workflow(sections,tools,names)
          if (text) {
            sections.push({name:'prompt-lean:flow',order:order+1,text,interpolate:false})
            changed=true
          }
        }
        const progress=config.progress!==false
        if (root && (progress || (flow && sdkBefore))) {
          // The host may already cover the opening and natural checkpoints.
          // Leave that section intact and keep timed reminders active.
          const native=sections.some(s=>s.name==='behavior:progress-updates' && typeof s.text==='string' && s.text.trim())
          const text=[flow && scopeText,progress && (native?cadenceText:progressText)].filter(Boolean).join('\n')
          sections.push({name:progress?sectionName:'prompt-lean:scope',order:order+2,text,interpolate:false})
          changed=true
        }
        if (agent && typeof agent==='object') stats.set(agent,{root,before:count(original.sections),after:count(sections),
          sdkBefore,sdkAfter,todo:names.has('todo_write'),
          logReader:names.has('ops_logs')?'ops_logs':names.has('ops_grep')?'ops_grep':undefined,
          logTool:names.has('ops_load_sdk') && names.has('ops_status') && names.has('grep') && names.has('read'),
          examples:flow && sdkBefore?availableExamples(sections,tools,names):[]})
        return changed ? {...original,sections} : original
      } catch {
        return original
      }
    })
  }
  if (config.approval !== false || config.progress !== false || flow) {
    ctx.on('agent/pre-step', async (payload,next) => {
      const result=await next()
      if (disabled.has(payload?.agent) || result?.kind!=='enter' || !Array.isArray(result.messages)) return result
      const messages=config.approval===false ? result.messages : result.messages.map(clarifyNotice)
      const hint=tracker.prepare(payload,messages)
      if (hint) return {...result,messages:[...messages,hint]}
      return messages.some((m,i)=>m!==result.messages[i]) ? {...result,messages} : result
    })
  }
  if (config.command!==false) registerCommands(ctx,stats,disabled,tracker,api,budget)
  ctx.logger?.info?.(name+' '+manifest.version+' ready')
  // Only the standalone desktop install has this versioned directory layout.
  // Keep one local receipt for --status, with no prompts, paths or account data.
  if (!process.env.DSH_TEST_APP &&
      /\/local-plugins\/dsh-flowkit\/[a-f0-9]{16}\/src\/index\.mjs$/.test(new URL(import.meta.url).pathname)) {
    try {
      const receipt={pid:process.pid,loadedAt:new Date().toISOString()}
      writeFileSync(new URL('../loaded.json',import.meta.url),JSON.stringify(receipt)+'\n',{mode:0o600})
    } catch { /* Read-only installs still work. */ }
  }
}
