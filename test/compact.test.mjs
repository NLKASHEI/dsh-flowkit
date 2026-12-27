import test from 'node:test'
import assert from 'node:assert/strict'
import { compactSdk } from '../src/compact.mjs'

const outcome = [
  '{', '    status: string;', '    data?: Record<string, JsonValue>;',
  '    error?: Record<string, JsonValue>;', '    continuation?: string;',
  '    coverage?: Record<string, JsonValue>;', '  } & Record<string, JsonValue>',
].join('\n')
function sdk(outputs, args = '') {
  const fields = Object.entries(outputs).map(([name, type]) => '  ' + name + ': ' + type + ';')
  return ['interface ToolArgsMap {', args, '}', '', 'interface ToolOutputMap {',
    ...fields, '}', '', 'type ToolName = keyof ToolOutputMap'].join('\n')
}

test('factor only byte-identical OPS results and recover the complete original type', () => {
  const custom = outcome.replace('status: string;', 'status: "partial";')
  const before = sdk({ops_status:custom, ops_stat:outcome, unrelated:outcome, ops_read_pdf:outcome})
  const after = compactSdk(before)
  assert(after.length < before.length)
  assert(after.includes('  ops_status: ' + custom))
  assert(after.includes('  unrelated: ' + outcome))
  assert.equal(after.replace('type DshLeanOutcome = ' + outcome + ';\n\n', '')
    .replaceAll('DshLeanOutcome', outcome), before)
  assert.equal(compactSdk(after), after)
})

test('unfamiliar docs, overloaded names and alias collisions remain intact', () => {
  const args = ['subagent','subagent_fork'].map(name =>
    '  /** Custom deployment */\n  ' + name + ': {\n    prompt: string;\n  } & Record<string, JsonValue>;').join('\n')
  const annotated = outcome.replace('    status:', '    /** Local rule */\n    status:')
  const original = sdk({ops_stat:outcome,ops_load_sdk:outcome})
  for (const input of [
    sdk({ops_stat:outcome, unscoped:outcome},args),
    sdk({ops_stat:annotated, ops_load_sdk:annotated},args),
    sdk({ops_stat:outcome, ops_load_sdk:outcome.replace('coverage?', 'coverage')}),
    'type DshLeanOutcome = string;\n' + original,
    'type DshLeanDelegate = unknown;\n' + original,
    original.replace('type ToolName', 'type ToolKey'),
  ]) assert.equal(compactSdk(input), input)
})
