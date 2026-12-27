import { createHash } from 'node:crypto'
import { sdkBlocks } from './compact.mjs'

// Exact fingerprints of the public stock prompt fragments in DSH 0.2–0.4.
// Preserve unknown versions and workspace/plugin overrides byte-for-byte.
const fingerprint = s => createHash('sha256').update(s).digest('hex').slice(0,20)
const stock = new Map([
  ['tool:read', ['4a23d2ec84aa82b31302 ee251f881398ada4f2c2', '单文件原文用 read，勿用 shell。按 offset（首行 1）和 limit 分段，查 lines、totalLines，按实际末行加 1 续读。']],
  ['tool:glob', ['2a21a1ccfe63a8b07aee', '按路径找文件用 glob，勿用 shell find。']],
  ['tool:grep', ['5cf488ba882d269452d0', '内容用 grep，勿用 shell grep/rg。限定 path 和单个 include，按 path、lineNumber 定位后用 read 取上下文。']],
  ['tool:write', ['71257a6974fec3e32e81', '覆盖已有文件前先读。局部修改优先 edit，整文件写入才用 write。']],
  ['tool:edit', ['3f476ce7300f471e5fbd', '编辑前先读，刚创建或改过的文件除外。old_string 默认只匹配一处，冲突时重读。']],
  ['tool:jobs', ['ba71da85048b2bdae09b', '记录每个后台 jobId，收到结束通知再收集。继续独立工作，不重复启动、不忙轮询、不睡眠等待。结束前用 job_output({job_id}) 取回所有相关结果，仅阻塞时设 wait:true，已无用的自启任务用 job_kill 收尾。']],
  ['tool:pwsh', ['c01abf413b19792a03bf', 'Windows 命令用 pwsh，标题用用户语言，显式 workdir，按 PowerShell 语法引用路径。检查 [exit code: N] 和 stderr，先排查非零退出。中断后无信号的退出码 1 按终止处理。']],
])
const lead = 'Program-only SDK bindings:'
const inspectBinding = 'declare function inspect(...values: unknown[]): void;'
const useInspect = sections => sections.find(s=>s.name==='tools:sdk')?.text?.includes(inspectBinding)
const ptcHelp = 'run_code 必填 description（用用户语言写简短操作标题）和 code'
const programHelp = [
  '程序内 await tools.name(args)，特殊名称用 tools["my-tool"]。参数须无损 JSON，结果按声明读取。只有另行暴露的工具能直接调用。',
  '独立只读项小批并行，写入按提交顺序独占执行，依赖项逐步 await。调用异常捕获 ToolCallError，保留 toolName、message。',
].join('\n') + '\n'
const inspectHelp = '用 inspect(...values) 展示值和图片，其余中间结果不可见。直接 inspect(await tools.read(...)) 显示带行号的文本。'
const display = new Map([
  ['62c96319990cc655d688', '仅 return、console.log 及成功附带的图片进入对话。'],
  ['ae47a7ba3e961e2e0c8a', inspectHelp],
  ['262d11c0647cda46a61f', inspectHelp],
])

// These are examples for the normal PTC runtime. Do not inject them on every
// request or let a snippet read from the host outside the declared bindings.
const readSample = String.raw`const settled=await Promise.allSettled(requests.map(x=>tools.read(x)))
const sample=settled.map((r,i)=>{
  const {file_path,offset}=requests[i]
  if(r.status==="rejected")return {file_path,offset,error:String(r.reason).slice(0,300)}
  const {lines,totalLines}=r.value
  const text=lines.map(x=>x.number+" "+x.text).join("\n")
  return {file_path,offset,totalLines,text:text.slice(0,1600),clipped:text.length>1600}
})`

export const searchRecipe = [
  'const {matches}=await tools.grep({pattern:"TODO|FIXME",path:"."})',
  'const files=new Map()',
  'for(const {path,lineNumber} of matches){',
  '  if(!files.has(path))files.set(path,new Set())',
  '  files.get(path).add(lineNumber)',
  '}',
  'const ranges=[]',
  'for(const [file_path,numbers] of files){',
  '  for(const n of [...numbers].sort((a,b)=>a-b)){',
  '    const prev=ranges.at(-1), offset=Math.max(1,n-3)',
  '    if(prev?.file_path===file_path && offset<=prev.offset+prev.limit && n+4-prev.offset<=32)',
  '      prev.limit=Math.max(prev.limit,n+4-prev.offset)',
  '    else ranges.push({file_path,offset,limit:7})',
  '  }',
  '}',
  'const requests=ranges.slice(0,4)',
  readSample,
  'return {matches:matches.length,files:files.size,moreRanges:ranges.length-requests.length,possiblyCapped:matches.length>=250,sample}',
].join('\n')
export const inspectRecipe = [
  'const requests=["README.md","package.json"].map(file_path=>({file_path,offset:1,limit:40}))',
  readSample,
  'return sample',
].join('\n')

export const checkRecipe = [
  'const r=await tools.pwsh({description:"检查工作区改动",command:"git status --short",workdir:"."})',
  'if(r.kind!=="foreground")return {kind:r.kind,jobId:r.jobId}',
  'return {exit:r.exitCode,timeout:r.timedOut,aborted:r.aborted,signal:r.signal??null,denied:!!r.sandbox?.denied,',
  '  err:r.stderr.text.slice(-1200),out:r.stdout.text.slice(0,2000),',
  '  truncated:r.stdout.truncated||r.stdout.text.length>2000||r.stderr.truncated||r.stderr.text.length>1200}',
].join('\n')

// Only the older transport attaches the selected image automatically.
const imageSample = inspect => 'const {paths}=await tools.glob({pattern:"**/*.png"});if(!paths.length)return {found:0};const {path,image}=await tools.read_image({file_path:paths[0]});'+
  (inspect?'inspect(image);':'')+'return {found:paths.length,path,width:image.width,height:image.height}'
export const imageRecipe = imageSample(false)
export const jobsRecipe = 'const jobs=await tools.job_list({});return jobs.map(({id,status,label})=>({id,status,label}))'

function supportsPrograms(sections) {
  const text=sections.find(s=>s.name==='tools:sdk')?.text
  return typeof text==='string' && (text.includes('interface ToolArgsMap {') || text.includes('Available `run_code` tool `')) &&
    (text.includes('the body of an async TypeScript function') || text.startsWith(ptcHelp) ||
      (text.includes(inspectBinding) && text.includes('await tools.name(args)')))
}

export function capabilities(sections, tools) {
  const sdk = sections.find(s=>s.name==='tools:sdk')?.text
  if (typeof sdk==='string' && sdk.includes('interface ToolArgsMap {')) {
    const args=sdk.split('interface ToolArgsMap {')[1].split('\n}\n\n')[0]
    return new Set([...args.matchAll(/^  ([a-z_0-9]+): /gm)].map(m=>m[1]))
  }
  if (typeof sdk==='string' && sdk.includes('Available `run_code` tool `'))
    return new Set([...sdkBlocks(sdk)].map(b=>b.key))
  return new Set((Array.isArray(tools) ? tools : []).map(t=>t?.name))
}

export function workflow(sections, tools, names=capabilities(sections,tools)) {
  const lines=[]
  const has=(...keys)=>keys.every(k=>names.has(k))
  const any=(...keys)=>keys.some(k=>names.has(k))
  const ptc=supportsPrograms(sections)
  if (process.platform==='win32' && has('pwsh')) lines.push('Windows 命令首选原生 pwsh（PowerShell）。')
  if (has('ops_bash')) {
    const git=Number(process.env.GIT_CONFIG_COUNT)>0?'Git 临时配置缺键时也可选它。':''
    lines.push('ops_bash 仅用 Bash 语法，跨步保留目录或变量才设 persistent:true。'+git)
  }
  if (ptc && any('read','edit','write','pwsh','bash','ops_bash'))
    lines.push('合并到同一 run_code，核实成功再执行依赖项。')
  if (has('grep','read')) {
    lines.push('workdir 不影响 read。grep 合并多关键词，按路径和行号去重，复用已读内容。')
    if (ptc) lines.push('独立只读用 Promise.allSettled，每批最多 4 项。按末行推进 offset。')
    lines.push('标明抽样、截断和失败。')
  } else if (ptc && has('read')) {
    lines.push('独立读取每批最多 4 项，按需设 offset、limit，标明失败和未读范围。')
  }
  if (has('todo_write')) lines.push('多阶段用 todo_write 列目标，随操作同步完整清单，收尾只勾已核验项。')
  if (has('ops_inspect_local_file')) lines.push('查版本或十六进制用 ops_inspect_local_file。')
  if (has('ops_load_sdk')) {
    const status=has('ops_status')?'ops_status 查 active、nextActive。':''
    lines.push('已声明的扩展直接用。缺少时随首批检查用 ops_load_sdk 选 1–5 个原名，下步替换。'+status)
  }
  if (has('ops_read_files')) lines.push('多文件优先 ops_read_files({files:[{path}]})，逐项查 error、nextOffset。未处理项从 data.nextIndex 续读。')
  if (any('ops_grep','ops_glob','ops_logs')) lines.push('搜索查 data.scanComplete 和 pageComplete，续页保留原查询，以 continuation 替换 offset。')
  if (any('ops_logs','ops_grep')) {
    const simple=has('ops_logs'), name=simple?'ops_logs':'ops_grep'
    const args=JSON.stringify({path:'app.log',...(!simple && {pattern:'.',logFormat:'kv'}),where:['level=error'],fields:['id']})
    const call='await tools.'+name+'('+args+')'
    const sample=!ptc?name+' '+args:useInspect(sections)?'inspect('+call+')':'return '+call
    const mode=simple?'只传 path 查 data.keys。':'JSON 行用 jsonl。'
    lines.push('结构化日志优先 '+sample+'。'+mode+'行号在 data.items[].line。复用 fields，查 truncatedInLine、data.invalidRows 和 data.nextAction。')
  }
  if (has('ops_result')) lines.push('ops_result 用 page 筛选投影，offset 从 0 起，用完 release。')
  if (has('ops_read_pdf')) lines.push('PDF 用 ops_read_pdf，前 32 页仅文字层。')
  if (has('ops_read_docx')) lines.push('DOCX 正文和表格用 ops_read_docx。')
  if (has('ops_read_table')) lines.push('CSV/TSV 用 ops_read_table，按记录核对物理行号。')
  if (any('ops_edit_file','ops_write_file','ops_copy','ops_move','ops_remove'))
    lines.push('expectedRevision 用实读版本，冲突先核对新内容。')
  if (has('ops_replace')) lines.push('ops_replace 先 dryRun:true。逐文件检查结果，部分写入勿整批重放。')
  if (has('ops_batch')) lines.push('ops_batch 先 plan，核对清单后凭 data.id 执行 resume。先查已生效项，状态不明时勿重试。')
  if (any('ops_inspect_local_file','ops_diff','ops_read_pdf','ops_read_docx','ops_read_table','ops_result'))
    lines.push('扩展按 data.nextOffset 翻页，停滞查 data.nextAction。')
  if ([...names].some(n=>typeof n==='string' && n.startsWith('ops_') && !['ops_bash','ops_status'].includes(n))) {
    lines.push('查 status，区分预览和写入，partial 查缺口，失败查 error 和已生效项。')
  }
  if (ptc && any('pwsh','bash','ops_bash'))
    lines.push('查 exitCode、timedOut、aborted、stderr.text。jobId 仅表示启动'+(has('job_output')?'，用 job_output 核实 job.status。':'。'))
  if (any('edit','write','ops_edit_file','ops_write_file','ops_replace','ops_batch','pwsh','bash','ops_bash'))
    lines.push('复用现有校验。修错用最小反例隔离单一条件，确认旧版因目标缺陷失败，修复后复测相邻边界，证据足够就收尾。区分语法检查、测试、实际运行。')
  if (!lines.length) return ''
  lines.push('仅用已声明工具，拒绝后不绕过权限。')
  return lines.join('\n')
}

export function rewriteGuide(key,text) {
  if (!text || typeof text!=='string') return text
  if (key==='tools:sdk') {
    const at=text.indexOf(lead)
    const output=at>0 && at<3000 && display.get(fingerprint(text.slice(0,at)))
    if (output) {
      const syntax=text.slice(0,at).includes('the body of an async TypeScript function')
        ? '（异步 TypeScript 函数体，只用可擦除类型，不用 enum 或 namespace）。' : '（程序，不用顶层 return）。'
      return ptcHelp+syntax+'\n'+programHelp+output+'程序内筛选汇总，回传必要片段、位置、遗漏和错误。\n\n'+text.slice(at)
    }
  }
  const rule=stock.get(key)
  return rule && rule[0].split(' ').includes(fingerprint(text)) ? rule[1] : text
}

export function availableExamples(sections,tools,names=capabilities(sections,tools)) {
  if (!supportsPrograms(sections)) return []
  const inspect=useInspect(sections)
  const snippets=[]
  if (names.has('read')) snippets.push(inspectRecipe)
  if (names.has('read') && names.has('grep')) snippets.push(searchRecipe)
  if (names.has('pwsh')) snippets.push(checkRecipe)
  if (names.has('glob') && names.has('read_image')) snippets.push(imageSample(inspect))
  if (names.has('job_list')) snippets.push(jobsRecipe)
  if (!inspect) return snippets
  // 0.3+ only displays inspected values. Keep early returns inside the sample.
  return snippets.map(code=>'inspect(await (async()=>{\n'+code+'\n})())')
}
