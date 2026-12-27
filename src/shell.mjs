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
  description:'仅 Bash 语法，PowerShell 用 pwsh。command 或 script_path 二选一。跨步保留目录和变量用 persistent:true，显式 workdir 才切目录。后台及临时审批仅限一次性。前台查 exitCode，后台查 jobId。',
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

// DSH 0.2.2 scrubs *KEY* on spawn but may leave the count and values.
// Test in the child. Never re-inject private keys or touch the host process.
// Only a missing first key (the host filter's signature) triggers cleanup.
const cleanGit = [
  'if [[ ${GIT_CONFIG_COUNT-} =~ ^0*[1-9][0-9]*$ && ! -v GIT_CONFIG_KEY_0 ]]; then',
  '  unset GIT_CONFIG_COUNT',
  '  for __lean_git_var in "${!GIT_CONFIG_VALUE_@}" "${!GIT_CONFIG_KEY_@}"; do',
  '    [[ $__lean_git_var =~ ^GIT_CONFIG_(KEY|VALUE)_[0-9]+$ ]] && unset "$__lean_git_var"',
  '  done',
  '  unset __lean_git_var',
  'fi',
  ''
].join('\n')

// Keep the normal no-overlay path byte-for-byte unchanged.
export const gitGuard = () => Number(process.env.GIT_CONFIG_COUNT)>0 ? cleanGit : ''

// Catch obvious pasted PowerShell before even the Bash prefix can run.
// Only inspect command heads. Keep quoted/escaped data opaque, including
// nested pwsh -Command strings. This is a hint, not a security boundary.
function mixedShell(command) {
  let code='', quote='', ansi=false
  const pending=[]
  for (let i=0; i<command.length; i++) {
    const c=command[i]
    if (c==='\\' && (quote!=="'" || ansi)) {
      if (command[++i]!=='\n') code+='x'
    } else if (quote) {
      if (c===quote) quote=''
    } else if (c==="'" || c==='"' || c==='`') {
      quote=c
      ansi=c==="'" && command[i-1]==='$'
      code+='x'
    } else if (c==='#' && (!i || /[\s;|&()]/.test(command[i-1]))) {
      const end=command.indexOf('\n',i)
      if (end===-1) break
      i=end-1
    } else if (command.startsWith('<<',i) && command[i-1]!=='<' && command[i+2]!=='<') {
      const marker=/^<<(-?)[ \t]*\\?(['"]?)([\w.-]+)\2(?=[ \t\r\n;|&]|$)/.exec(command.slice(i))
      if (!marker) break // Unknown delimiter: leave the rest to Bash.
      pending.push({tabs:!!marker[1],word:marker[3]})
      i+=marker[0].length-1
      code+='x'
    } else if (c==='\n' && pending.length) {
      const end=command.indexOf('\n',i+1)
      if (end===-1) break
      let line=command.slice(i+1,end).replace(/\r$/,'')
      if (pending[0].tabs) line=line.replace(/^\t+/,'')
      if (line===pending[0].word) pending.shift()
      i=end-1
    } else code+=c
  }
  const block=/^(?:if|elseif|while)\s*\([^;\n]*\)\s*\{/i
  const assign=/^\$(?:env:)?[a-z_]\w*\s*=(?!=)/i
  const cmdlet=/^(?:Get-ChildItem|Get-Content|Get-Location|Set-Location|Write-Output|Write-Host|Select-Object|Where-Object|Test-Path)(?:\s|$)/i
  return code.split(/[;\n|&]/).some(part=>{
    const head=part.trimStart()
    return block.test(head) || assign.test(head) || cmdlet.test(head)
  })
}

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
  if(command && mixedShell(command))
    invalid('检测到 PowerShell 语法，整条 Bash 命令尚未执行。请核对命令，按原授权范围改用 pwsh 执行，或改写为纯 Bash。')
  const start=performance.now()
  let value
  if(persistent) {
    value=await shell.run({...args,timeoutMs},exec)
  } else {
    const win=process.platform==='win32'
    const file=script_path?.trim() ? resolve(io.cwd,workdir||'.',script_path).replaceAll('\\','/') : null
    const quote=win?psQuote:shQuote
    const guard=gitGuard()
    const script=guard ? '-c '+quote(guard+'exec "$BASH" --noprofile --norc -- "$1"')+' bash ' : '-- '
    const cmd=quote(bashPath)+' --noprofile --norc '+(file?script+quote(file):'-c '+quote(guard+command))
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
