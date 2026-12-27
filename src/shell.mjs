import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

export function findBash(configured) {
  const env=process.env
  const candidates=process.platform==='win32' ? [
    ...[env.ProgramFiles,env['ProgramFiles(x86)'],env.LOCALAPPDATA && join(env.LOCALAPPDATA,'Programs')]
      .filter(Boolean).map(p=>join(p,'Git','bin','bash.exe')),
    ...(env.PATH??'').split(delimiter).filter(p=>isAbsolute(p)&&/[\\/]Git[\\/](cmd|bin)[\\/]?$/i.test(p))
      .map(p=>resolve(p,'..','bin','bash.exe')),
  ] : ['/bin/bash','/usr/bin/bash']
  return (configured?[configured]:candidates).find(p=>isAbsolute(p)&&existsSync(p))
}

const str={type:'string'}, num={type:'integer'}, flag={type:'boolean'}
const stream={type:'object',properties:{text:str,truncated:flag,spillPath:str},required:['text','truncated']}
export const shellTool={
  description:'一次性 Bash 用 command 或 script_path。保留 cd、变量和函数用 persistent:true，显式 workdir 才切目录。后台及临时审批仅限一次性模式。检查 exitCode，后台凭 jobId 查结果。',
  parameters:{type:'object',additionalProperties:false,required:['description'],properties:{
    description:str,command:str,script_path:str,workdir:str,timeoutMs:num,graceMs:num,includeDiagnostics:flag,
    run_in_background:flag,persistent:flag,sandbox_permissions:{...str,enum:['workspace-write','danger-full-access']},justification:str
  }},
  schema:{type:'object',properties:{kind:{...str,enum:['foreground','background','promoted']},
    status:{...str,enum:['completed','failed']},exitCode:{oneOf:[num,{type:'null'}]},jobId:str,stdout:stream,stderr:stream,
    timedOut:flag,aborted:flag,cwd:str,error:str},required:['kind']}
}

function psQuote(value) {return "'"+value.replace(/['\u2018\u2019\u201a\u201b]/g,c=>c+c)+"'"}
const shQuote=v=>"'"+v.replaceAll("'","'\\''")+"'"
function invalid(message) {throw Object.assign(new Error(message),{code:'INVALID_ARGUMENT'})}

export async function runBash(args,io,exec,shell,bashPath) {
  const {description,workdir,script_path,command,persistent=false,graceMs=3000}=args
  const timeoutMs=Math.min(args.timeoutMs??120000,600000)
  if(!bashPath) throw new Error('找不到可用的 Git Bash 或 Bash。')
  if(!description.trim() || Boolean(command?.trim())===Boolean(script_path?.trim()) ||
    [workdir,script_path,command].some(s=>s?.includes('\0'))||timeoutMs<1 || graceMs<0 || graceMs>60000)
    invalid('请提供说明和 command 或 script_path 其中一项，并检查超时参数。')
  if(persistent && (args.run_in_background || args.sandbox_permissions || args.justification || script_path?.trim()))
    invalid('后台、执行脚本文件和单次权限变更请使用一次性模式。')
  if(!!args.sandbox_permissions!==!!args.justification?.trim()) invalid('临时权限和理由需一起提供。')
  const start=performance.now()
  let value
  if(persistent) {
    value=await shell.run({...args,timeoutMs},exec)
  } else {
    const win=process.platform==='win32'
    const file=script_path?.trim() ? resolve(io.cwd,workdir||'.',script_path).replaceAll('\\','/') : null
    const quote=win?psQuote:shQuote
    const cmd=quote(bashPath)+' --noprofile --norc '+(file?'-- '+quote(file):'-c '+quote(command))
    const nativeArgs={description,command:win?'& '+cmd+'\nexit $LASTEXITCODE':cmd,timeoutMs}
    for(const k of ['workdir','run_in_background','sandbox_permissions','justification'])
      if(args[k]!==undefined) nativeArgs[k]=args[k]
    value=await io.native(win?'pwsh':'bash',nativeArgs)
  }
  const src={resolvedFrom:script_path?.trim()?'script_path':'command',cwdSource:workdir?'workdir':persistent?'session':'workspace'}
  if(value.kind!=='foreground') return {...value,label:description,...src}
  const ok=value.exitCode===0 && !value.aborted && !value.timedOut && !value.error && !value.sandbox?.denied
  const out={...value,status:ok?'completed':'failed',...src}
  if(!ok) out.failure={code:value.timedOut?'TIMEOUT':value.aborted?'ABORTED':value.sandbox?.denied?'SANDBOX_DENIED':'EXIT',
    message:value.error || value.stderr?.text?.slice(-400) || 'Bash exit '+value.exitCode,effectState:'unknown',retry:'never'}
  if(args.includeDiagnostics) out.diagnostics={elapsedMs:Math.round(performance.now()-start),persistent,
    grace: persistent?'session':'host',requestedGraceMs:graceMs}
  return out
}
