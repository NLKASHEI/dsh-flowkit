import { createHash } from 'node:crypto'

// Rewrite only the display string produced by the PTC SDK renderer.
// Never mutate the JSON Schemas used for validation, dispatch or registration.
const MAP = 'interface ToolOutputMap {\n'
const TASK = 'DshLeanScheduledTask'
const GOAL = 'DshLeanGoalResult'
const JOB = 'DshLeanJob'
const OUTCOME = 'DshLeanOutcome'
const CHILD = 'DshLeanDelegate'
const splitUnion = '\n  } | {\n'
const indent = (s, n) => s.replace(/\n/g, '\n' + ' '.repeat(n))

// Factor a common prefix only when every variant is a supported record,
// the remaining fields are scalar and disjoint, and expansion is lossless.
function scheduleType(literal) {
  if (!literal.startsWith('{\n') || !literal.endsWith('\n  }') ||
      /\/\*|\/\/|[\x60\\]/.test(literal)) return literal
  const variants = literal.slice(2, -4).split(splitUnion)
  if (variants.length < 2) return literal
  const pivot = variants[0].indexOf('\n    kind: "')
  if (pivot < 130) return literal
  const base = variants[0].slice(0, pivot)
  const fields = new Set([...base.matchAll(/^    (\w+)\??: /gm)].map(m => m[1]))
  if (!fields.has('id') || !fields.has('target') || fields.has('kind')) return literal
  const cases = []
  for (const variant of variants) {
    if (!variant.startsWith(base + '\n    kind: "')) return literal
    const tail = variant.slice(pivot + 1)
    const keys = new Set(fields)
    for (const line of tail.split('\n')) {
      const match = /^    (\w+)\??: (?:"[a-z_]+"|(?:number|string|boolean)(?:\[\])?);$/.exec(line)
      if (!match || keys.has(match[1])) return literal
      keys.add(match[1])
    }
    cases.push(tail)
  }
  if (cases.map(t => base + '\n' + t).join(splitUnion) !== literal.slice(2, -4)) return literal
  return '{\n' + base + '\n  } & ({\n' + cases.join(splitUnion) + '\n  })'
}

function schedules(map, aliases) {
  const marker = '  schedule_list: {\n    items: ('
  const a = map.indexOf(marker)
  if (a < 0 || map.indexOf(marker, a + 1) !== -1) return map
  const b = map.indexOf(')[];\n    shown:', a)
  if (b < 0) return map
  const raw = map.slice(a + marker.length, b)
  const task = raw.replace(/\n  /g, '\n')
  if (task.length < 200 || indent(task, 2) !== raw || !task.startsWith('{\n    id: string;') ||
      !task.endsWith('\n  }') || !task.includes('\n    scheduledAt: string;') ||
      !task.includes('\n    kind: "') || /\/\*|\/\/|[\x60\\]/.test(task)) return map
  const start = marker.slice(0, -1)
  let compact = map.replace(marker + raw + ')[];', start + TASK + '[];')
  let references = 1
  for (const name of ['schedule_create', 'schedule_edit', 'schedule_view']) {
    const prefix = '  ' + name + ': '
    const pattern = prefix + task + ' | '
    if (!compact.includes(pattern)) continue
    compact = compact.replace(pattern, prefix + TASK + ' | ')
    references++
  }
  if (references < 2) return map
  const unfolded = compact.replace(start + TASK + '[];', () => marker + raw + ')[];')
    .replaceAll(TASK, () => task)
  if (unfolded !== map) return map
  aliases.push('type ' + TASK + ' = ' + scheduleType(task) + ';')
  return compact
}

function goals(map, aliases) {
  const keys = ['create_goal', 'get_goal', 'update_goal']
  const bodies = new Map()
  for (const key of keys) {
    const start = '  ' + key + ': '
    const i = map.indexOf(start)
    if (i < 0) continue
    const j = map.indexOf('\n  };', i)
    if (j < 0) continue
    const body = map.slice(i + start.length, j + 4)
    if (body.length < 130 || !body.startsWith('{\n    goal: null;') ||
        !body.includes('    activation: ') || /^  [^ }]|\/\*|\/\//m.test(body)) continue
    if (!bodies.has(body)) bodies.set(body, [])
    bodies.get(body).push(start)
  }
  for (const [body, prefixes] of bodies) {
    if (prefixes.length < 2) continue
    let result = map
    for (const prefix of prefixes) result = result.replace(prefix + body + ';', prefix + GOAL + ';')
    if (result === map || result.replaceAll(GOAL, () => body) !== map) return map
    aliases.push('type ' + GOAL + ' = ' + body + ';')
    return result
  }
  return map
}

function jobs(map, aliases) {
  const find = key => {
    const row = map.match(new RegExp('^  ' + key + ': \\{\\n((?:    [^\\n]*\\n)+)  \\};', 'm'))
    return row?.[1].match(/^    job: (\{\n(?:      [a-zA-Z0-9_?]+: [^\n]+;\n)+    \});/m)?.[1]
  }
  const body = find('job_output')
  if (!body || body.length < 120 || body !== find('job_kill')) return map
  let result = map
  for (const key of ['job_output', 'job_kill']) {
    const at = result.indexOf('  ' + key + ': {\n')
    const pos = result.indexOf('    job: ' + body + ';', at)
    if (pos < 0) return map
    const start = pos + '    job: '.length
    result = result.slice(0, start) + JOB + result.slice(start + body.length)
  }
  // Array items use one less level of indentation than job_output.job.
  const element = body.replace(/\n  /g, '\n')
  const listSource = '  job_list: (' + element + ')[];'
  const listRef = '  job_list: ' + JOB + '[];'
  if (result.includes(listSource)) result = result.replace(listSource, listRef)
  if (result.replace(listRef, () => listSource).replaceAll(JOB, () => body) !== map) return map
  aliases.push('type ' + JOB + ' = ' + body + ';')
  return result
}

// DSH 2.0.22-next (PTC 0.2.2-rc.1). Match each complete rendered member,
// including field names, types, defaults and provider-specific wording.
// A local change anywhere in a member preserves its entire documentation.
const child = {
  cwd: '初始目录省略则继承，按当前目录解析相对路径。此后各自切换。',
  description: '界面显示的任务短述，3–5 个词。',
  prompt: '按工具说明提供背景。子代理独立运行，立即返回 id，完成时通知。只收结果，子代理用 send_message 汇报，也可用它跟进或续聊。',
  provider: '与 model 同传，省略时先用子代理默认值，再用兼容的父设置。',
  reasoning_effort: '模型推理强度 ID。切换路由后省略则用模型默认值。',
}
const title = '用用户语言写动作和对象，最多 120 字符。省略时间、状态、ID 和括号后缀。'
const stockDocs = new Map([
  ['read', ['fb74b0086834317b72ad', {
    read:'按行读取 UTF-8 原文，返回行号。', file_path:'由文件系统解析的路径。', offset:'首行从 1 开始，默认 1。',
    limit:'默认和上限均为 2000 行，按实际末行加 1 续读。',
  }]],
  ['ask_user_question', ['a122c6402c8ea20aea44', {
    ask_user_question: '需要确认、选择或补充信息时简短提问。selected 为空且无 custom 表示用户跳过，继续任务，不再追问，不能视为授权。',
    questions: '继续前要问的问题。', id: '稳定标识，回答原样带回。', question: '具体问题。',
    header: '短标题，如“确认”。', options: '如有推荐，放首位并在标签后加 "(Recommended)"。',
    label: '给用户看的短标签。', description: '用一句话说明取舍或影响。', multi_select: '是否多选，默认 false。',
  }]],
  ['present', ['db8d0d3ea2856a9b38ad', {
    present: '需要独立文件（尤其 Office 文档、表格或幻灯片）时，定稿后声明交付。用户打开现有文件，不复制内容。宿主可能回合结束才显示，需提前审阅时在消息内给链接。答复已足够则直接回复。',
    files: '通常选最重要的 1–2 份，每次最多 4 份。', path: '已有普通文件，相对会话工作目录。', description: '给用户的简述。',
  }]],
  ['pwsh', ['8c55080c9f3dec78096f', {
    pwsh: '每次新建 pwsh -Command，返回 stdout/stderr，过长保留尾部，有完整输出文件时给路径。description 放在 command 前。用 workdir 指定目录，勿用 cd。Windows 用原生路径和 $env:NAME，$env:DSH_* 提供环境信息。勿赋值自动变量，$HOME 与 $home 同为只读。删除或移动前必须核实解析后的绝对目标路径，禁止使用未核实的计算路径。Windows 强杀显示 [exit code: 1] 且无信号，视为中断。遇 [sandbox: file access denied under <mode> mode] 属策略拒绝，禁止绕道重试。Windows 沙箱只读时用 ConstrainedLanguage，workspace-write 通常为 FullLanguage，以宿主策略为准。只读可用 cmdlet、-f、属性及 [string]、[datetime]、[regex]、[guid] 等核心类型。非核心 .NET 静态调用（如 [System.IO.*]::、[math]::）、Add-Type、COM 和反射会报 only core types。两种受限模式都禁止命名管道，子进程捕获输出（如 Node spawn/exec 默认 stdio:pipe）会报 EPERM，inherit、ignore 及 PowerShell 自身管道可用。此时禁止绕道重试，仅可为原命令申请一次扩权或改为不捕获输出。',
    description: '主动语态，5–10 个词，简述操作供界面显示。', command: 'PowerShell 命令。',
    timeoutMs: '毫秒，默认值和上限由执行器配置。超时转后台任务，继续运行。',
    workdir: '默认会话工作区，相对路径从工作区解析。',
    run_in_background: '立即返回后台 jobId，无超时。用 job_output 取回结果，job_kill 停止。',
  }]],
  ['schedule_create', ['871f5f66877dc0ba3b9b', {
    schedule_create: '创建定时任务，每次按 rrule 向目标会话投递用户消息 prompt。返回任务 id、下次 UTC 时间 scheduledAt 和规则本地时间 scheduledAtLocal。停机后仅补最近一次，崩溃可能重复投递。',
    title, prompt: '每次投递的指令。',
    rrule: 'RFC 5545 子集，两行 DTSTART 和 RRULE，用换行分隔。DTSTART 须为存在的当地时间，可在过去，从创建后首次发生开始。UTC 结尾 Z，或 TZID 加 IANA 时区，固定偏移如 UTC+5 写 Etc/GMT-5（符号相反）。TZID 跨夏令时保持当地钟点，不存在的时刻跳过，重复时刻仅取较早一次。单次用 RRULE:FREQ=DAILY;COUNT=1。禁 SECONDLY，BYSECOND 仅一值。COUNT≤1000，更长用以 Z 结尾的 UTC UNTIL。MINUTELY、HOURLY 禁 BY 项，指定钟点用 DAILY 或 WEEKLY 加 BYHOUR、BYMINUTE。BYMONTHDAY、序数 BYDAY 仅 MONTHLY/YEARLY 可用，BYYEARDAY、BYWEEKNO 仅 YEARLY，序数 BYDAY 与 BYWEEKNO 互斥。每个 FREQ 周期在 BYSETPOS 前最多 10080 个候选，BYSETPOS 最多 31 值。例 DTSTART;TZID=Asia/Singapore:20260901T080000\\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
    target: '提醒或跟进用 this_session。独立任务或要求新对话用 new_once（首次新建后复用）或 new（每次新建，每 60 分钟最多一次）。新会话继承当前目录和预设。this_session 和 new_once 等上次结束再投递，期间只保留最新一次。',
  }]],
  ['schedule_edit', ['47f00226b5e3c00cbaa9', {
    schedule_edit: '按 id 修改、暂停、恢复或删除任务。删除不会撤回已排队的消息。',
    action: 'update 至少提供一个要改的字段，delete 删除任务。', title, prompt: '新的每次投递指令。',
    rrule: '新规则，格式同 schedule_create。',
    target: '省略时保留目标及创建设置。传入即替换，选项同 schedule_create，采用当前目录和预设。new_once 会另建会话。',
    active: 'false 暂停。true 仅在仍有未来触发时间时恢复，否则需新 rrule。',
    expectedUpdatedAt: '用最近一次返回此任务的 updatedAt。若已变更，返回 schedule_conflict 且不修改。',
  }]],
  ['subagent', ['e1447879a06ee3bd73aa', {
    subagent: '独立上下文，适合研究、分析或局部实现。prompt 须自足，包含所需背景。', ...child,
  }]],
  ['subagent_fork', ['14278e0504ae09cc0344', {
    subagent_fork: '独立处理跟进、审阅等。继承已完成的对话，当前回合不可见，prompt 只需补充新信息。路由变化可能阻止复用继承的上下文前缀。', ...child,
  }]],
])

const member = /^  \/\*\* [^\n]+ \*\/\n  (\w+): \{\n(?:    [^\n]*\n)+  \} & Record<string, JsonValue>;$/gm
function stockGuide(source, key) {
  const rule = stockDocs.get(key)
  if (rule && createHash('sha256').update(source).digest('hex').slice(0,20) === rule[0]) return rule[1]
}

function shortenFields(source, guide) {
  return source.replace(/^( +)\/\*\* [^\n]+ \*\/(?=\n\1(\w+)\??: )/gm, (doc, indent, field) =>
    Object.hasOwn(guide, field) ? indent + '/** ' + guide[field] + ' */' : doc)
}

function shortenDocs(args, aliases) {
  const matched = new Set()
  const result = args.replace(member, (source, key) => {
    const guide = stockGuide(source, key)
    if (!guide) return source
    matched.add(key)
    return shortenFields(source, guide)
  })
  return matched.has('subagent') && matched.has('subagent_fork')
    ? share(result, aliases, CHILD, key => key === 'subagent' || key === 'subagent_fork')
    : result
}

// Only share complete, identical object types. Check expansion before
// publishing the alias. Individual tool names and descriptions stay in place.
function share(map, aliases, name, eligible) {
  const row = /^  (\w+): (\{\n(?:    [^\n]*\n)+  \}(?: & Record<string, JsonValue>)?);$/gm
  let body, count = 0
  const result = map.replace(row, (original, key, value) => {
    if (!eligible(key, value) || (body && value !== body)) return original
    body = value
    count++
    return '  ' + key + ': ' + name + ';'
  })
  if (count < 2 || result.replaceAll(name, () => body) !== map) return map
  aliases.push('type ' + name + ' = ' + body + ';')
  return result
}

function outcomes(map, aliases) {
  return share(map, aliases, OUTCOME, (key, value) =>
    key.startsWith('ops_') && value.startsWith('{\n    status: string;\n    data?: Record<string, JsonValue>;') &&
    !value.includes('/*') && !value.includes('//'))
}

function compactOutputs(map, aliases) {
  for (const pass of [schedules, goals, jobs, outcomes]) map = pass(map, aliases)
  return map
}

// 0.4 emits a separate fenced signature per binding. Require matching names
// and a complete signature; examples and prose do not declare tools.
const block = /^Available `run_code` tool `(\w+)`:\n(?:\n([^\n]+)\n)?```ts\ntools\.\1: \(args: ([^\n]*(?:\n(?!```)[^\n]*)*)>\n```$/gm
const divider = ') => Promise<'
export function* sdkBlocks(text) {
  for (const match of text.matchAll(block)) {
    const [full, key, doc, signature] = match
    const parts = signature.split(divider)
    if (parts.length !== 2 || !parts[0] || !parts[1]) continue
    yield {full, key, doc, args:parts[0], output:parts[1], index:match.index}
  }
}

function compactBlocks(text) {
  const end = text.indexOf('\n```\n\nAvailable `run_code` tool `')
  if (end < 0 || !text.slice(0,end).includes('declare class ToolCallError extends Error {')) return text
  const rows = [...sdkBlocks(text)]
  if (!rows.length || rows[0].index <= end || new Set(rows.map(r=>r.key)).size !== rows.length) return text
  // Normalize only indentation for the lossless output passes. The legacy
  // Record suffix is used for documentation fingerprints, never emitted.
  const map = rows.map(r=>'  '+r.key+': '+indent(r.output,2)+';').join('\n')
  const aliases = []
  const output = compactOutputs(map, aliases).split(/\n(?=  \w+: )/)
  if (output.length !== rows.length) return text
  let next = text.slice(0,end) + (aliases.length ? '\n\n'+aliases.join('\n\n') : '')
  let pos = end
  for (const [i,{full,key,doc,args,index}] of rows.entries()) {
    const prefix = '  '+key+': '
    if (!output[i].startsWith(prefix) || !output[i].endsWith(';')) return text
    const type = output[i].slice(prefix.length,-1).replaceAll('\n  ','\n')
    const guide = doc && stockDocs.has(key) &&
      stockGuide('  /** '+doc+' */\n'+prefix+indent(args,2)+' & Record<string, JsonValue>;',key)
    const head = full.slice(0,full.indexOf('```ts\ntools.'))
    next += text.slice(pos,index) + (guide ? head.replace('\n'+doc+'\n',()=>'\n'+guide[key]+'\n') : head)
    next += '```ts\ntools.'+key+': (args: '+(guide ? shortenFields(args,guide) : args)+divider+type+'>\n```'
    pos = index+full.length
  }
  next += text.slice(pos)
  return next.length < text.length ? next : text
}

export function compactSdk(text) {
  if (typeof text !== 'string' || text.length > 2_000_000 ||
      [TASK, GOAL, JOB, OUTCOME, CHILD].some(t => text.includes(t))) return text
  if (!text.includes('interface ToolArgsMap {')) return compactBlocks(text)
  const a = text.indexOf(MAP)
  if (a < 0 || a !== text.lastIndexOf(MAP)) return text
  const b = text.indexOf('\n}\n\ntype ToolName = keyof ToolOutputMap', a)
  if (b < a) return text
  const aliases = []
  const map = compactOutputs(text.slice(a, b), aliases)
  let prefix = text.slice(0, a)
  const start = prefix.indexOf('interface ToolArgsMap {\n')
  if (start >= 0 && start === prefix.lastIndexOf('interface ToolArgsMap {\n') && prefix.endsWith('\n}\n\n')) {
    prefix = prefix.slice(0, start) + shortenDocs(prefix.slice(start), aliases)
  }
  const next = prefix + (aliases.length ? aliases.join('\n\n') + '\n\n' : '') + map + text.slice(b)
  return next.length < text.length ? next : text
}
