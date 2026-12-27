// Rewrite only the display string produced by the PTC SDK renderer.
// Never mutate the JSON Schemas used for validation, dispatch or registration.
const MAP = 'interface ToolOutputMap {\n'
const TASK = 'DshLeanScheduledTask'
const GOAL = 'DshLeanGoalResult'
const JOB = 'DshLeanJob'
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

export function compactSdk(text) {
  if (typeof text !== 'string' || text.length > 2_000_000 ||
      !text.includes('interface ToolArgsMap {') || [TASK, GOAL, JOB].some(t => text.includes(t))) return text
  const a = text.indexOf(MAP)
  if (a < 0 || a !== text.lastIndexOf(MAP)) return text
  const b = text.indexOf('\n}\n\ntype ToolName = keyof ToolOutputMap', a)
  if (b < a) return text
  const aliases = []
  let map = text.slice(a, b)
  for (const pass of [schedules, goals, jobs]) map = pass(map, aliases)
  if (!aliases.length) return text
  const next = text.slice(0, a) + aliases.join('\n\n') + '\n\n' + map + text.slice(b)
  return next.length < text.length ? next : text
}
