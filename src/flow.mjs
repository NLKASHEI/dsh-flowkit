import { createHash } from 'node:crypto'

// Exact fingerprints of the public stock prompt fragments in 0.2.2-rc.1.
// Preserve unknown versions and workspace/plugin overrides byte-for-byte.
const fingerprint = s => createHash('sha256').update(s).digest('hex').slice(0,20)
const stock = new Map([
  ['tool:read', ['4a23d2ec84aa82b31302', '文本用 read，勿用 shell。大文件按 offset（首行为 1）和 limit 分段，结果看 lines、totalLines。']],
  ['tool:glob', ['2a21a1ccfe63a8b07aee', '按路径找文件用 glob，勿用 shell find。']],
  ['tool:grep', ['5cf488ba882d269452d0', '内容用 grep，勿用 shell grep/rg。限定 path 和单个 include，按 path、lineNumber 定位后用 read 取上下文。']],
  ['tool:write', ['71257a6974fec3e32e81', '覆盖已有文件前先读。局部修改优先 edit，整文件写入才用 write。']],
  ['tool:edit', ['3f476ce7300f471e5fbd', '编辑前先读，刚创建或改过的文件除外。old_string 默认只匹配一处，冲突时重读。']],
  ['tool:jobs', ['ba71da85048b2bdae09b', '记录每个后台 jobId，收到结束通知再收集。继续独立工作，不重复启动、不忙轮询、不睡眠等待。结束前用 job_output({job_id}) 取回所有相关结果，仅阻塞时设 wait:true，已无用的自启任务用 job_kill 收尾。']],
  ['tool:pwsh', ['c01abf413b19792a03bf', 'Windows 命令用 pwsh，显式 workdir，按 PowerShell 语法引用路径。检查 [exit code: N] 和 stderr，先排查非零退出。中断后无信号的退出码 1 按终止处理。']],
])
const lead = 'Program-only SDK bindings:'
const ptcHelp = [
  'run_code 需要 description（简述操作）和 code（异步 TypeScript 函数体，仅可擦除语法，类型不参与运行，不用 enum 或 namespace）。',
  '下列绑定仅在程序内可用，以 await tools.name(args) 调用，特殊名字用 tools["my-tool"]。参数须可无损 JSON 序列化，结果按声明取字段。只有另行暴露的工具才能直接调用。',
  '独立只读调用可在同一次 run_code 中用 Promise.all 分批并行，写操作按提交顺序单独执行，有依赖时逐步 await。失败抛 ToolCallError，按 toolName、message 处理。',
  '只有 return 或 console.log 的内容进入对话，成功返回的图片另行附加。先在程序内过滤、去重和汇总，再给出关键结果、遗漏范围及错误。'
].join('\n') + '\n\n'

// This recipe is executed inside the normal PTC environment by the agent.
// It has no OS bridge. The host keeps every subcall's guards and audit trail.
export const searchRecipe = 'const {matches:m}=await tools.grep({pattern:"TODO",path:"."});const seen=new Set();const hits=m.filter(x=>!seen.has(x.path)&&seen.add(x.path)).slice(0,4);return {matches:m.length,files:seen.size,sample:await Promise.all(hits.map(async x=>{try{return await tools.read({file_path:x.path,offset:Math.max(1,x.lineNumber-3),limit:7})}catch(e){return {path:x.path,error:String(e)}}}))}'
export const inspectRecipe = 'return await Promise.all(["README.md","package.json"].map(async file_path=>{try{const {lines,totalLines}=await tools.read({file_path,limit:40});return {file_path,totalLines,lines}}catch(e){return {file_path,error:String(e)}}}))'
export const checkRecipe = 'const r=await tools.pwsh({description:"检查工作区改动",command:"git status --short",workdir:"."});return r.kind==="foreground"?{exit:r.exitCode,timeout:r.timedOut,aborted:r.aborted,err:r.stderr.text.slice(-1200),out:r.stdout.text.slice(-2000),truncated:r.stdout.truncated||r.stdout.text.length>2000||r.stderr.truncated||r.stderr.text.length>1200}:r'

// Read only one matching image. The PTC transport attaches it automatically.
export const imageRecipe = 'const {paths}=await tools.glob({pattern:"**/*.png"});if(!paths.length)return {found:0};const {path,image}=await tools.read_image({file_path:paths[0]});return {found:paths.length,path,width:image.width,height:image.height}'
export const jobsRecipe = 'const jobs=await tools.job_list({});return jobs.map(({id,status,label})=>({id,status,label}))'

function functionBody(sections) {
  const text=sections.find(s=>s.name==='tools:sdk')?.text
  return typeof text==='string' && text.includes('interface ToolArgsMap {') &&
    (text.includes('the body of an async TypeScript function') || text.startsWith(ptcHelp))
}

function capabilities(sections, tools) {
  const sdk = sections.find(s=>s.name==='tools:sdk')?.text
  if (typeof sdk==='string' && sdk.includes('interface ToolArgsMap {')) {
    const args=sdk.split('interface ToolArgsMap {')[1].split('\n}\n\n')[0]
    return new Set([...args.matchAll(/^  ([a-z_0-9]+): /gm)].map(m=>m[1]))
  }
  return new Set((Array.isArray(tools) ? tools : []).map(t=>t?.name))
}

export function workflow(sections, tools) {
  const names=capabilities(sections,tools)
  const lines=[]
  const has=(...keys)=>keys.every(k=>names.has(k))
  const ptc=functionBody(sections)
  if(has('grep','read')) {
    lines.push('已知位置直接读。跨文件先搜符号，按文件去重，首批取最多 4 个命中点前后各 3 行，需要时续读。列明抽样范围，完整性任务必须查全。')
    if(ptc) lines.push('同一次 run_code 内串联 grep 和 read。对已去重的匹配 m，用 await Promise.allSettled(m.slice(0,4).map(x=>tools.read({file_path:x.path,offset:Math.max(1,x.lineNumber-3),limit:7})))，分别汇总命中和失败。')
  }
  if(has('read_image','read')) lines.push('图片用 read_image。文档和二进制先判断格式，再按需用已提供的专用能力提取，避免整份当文本读取。')
  if(has('edit','read')) lines.push('按依赖顺序做最小修改，重读改动处并运行相关检查。返回差异摘要，避免把整个 before/after 回传。')
  if(has('pwsh','job_output') && ptc) lines.push('pwsh 前台看 exitCode、timedOut、aborted、stdout.text、stderr.text。后台或超时转后台返回的 jobId 只表示已启动，按 job_output 的 job.status 核实结束。')
  if(has('ops_bash') && ptc) lines.push('跨步骤需复用环境时，连续调用 ops_bash 并显式传 persistent:true。相互独立的命令保持一次性，工作区或权限改变后重新初始化。')
  if(has('ops_load_sdk') && ptc) lines.push('简单任务直接用已有工具。文档提取、带版本的编辑或批处理才用 ops_load_sdk，下一步按 SDK 调用。先核对 dryRun 或 plan，部分完成时按 nextOffset 续取，不重复提交已生效的修改。')
  if(!lines.length) return ''
  lines.push('只用当前已声明的工具。权限拒绝时遵守原策略，不换通道规避。')
  return lines.join('\n')
}

export function rewriteGuide(key,text) {
  if (!text || typeof text!=='string') return text
  if (key==='tools:sdk') {
    const at=text.indexOf(lead)
    if (at>0 && at<3000 && fingerprint(text.slice(0,at))==='62c96319990cc655d688') return ptcHelp+text.slice(at)
  }
  const rule=stock.get(key)
  return rule && fingerprint(text)===rule[0] ? rule[1] : text
}

export function availableExamples(sections,tools) {
  const names=capabilities(sections,tools)
  if (!functionBody(sections)) return []
  const snippets=[]
  if (names.has('read')) snippets.push(inspectRecipe)
  if (names.has('read') && names.has('grep')) snippets.push(searchRecipe)
  if (names.has('pwsh')) snippets.push(checkRecipe)
  if (names.has('glob') && names.has('read_image')) snippets.push(imageRecipe)
  if (names.has('job_list')) snippets.push(jobsRecipe)
  return snippets
}
