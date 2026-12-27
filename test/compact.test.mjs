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

test('fenced SDK shares output types without changing arguments, prose or legacy index signatures', () => {
  const type = outcome.split(' & Record')[0]
  const literal = type.replaceAll('\n  ','\n')
  const block = key => 'Available `run_code` tool `'+key+'`:\n\nLocal rule\n```ts\ntools.'+key+
    ': (args: {\n  value: string;\n}) => Promise<'+literal+'>\n```'
  const before = ['```ts\ndeclare class ToolCallError extends Error {\n}\n```',
    block('ops_status'), block('custom'), block('ops_stat')].join('\n\n')
  const after = compactSdk(before)
  assert(after.length < before.length)
  assert(after.includes(block('custom')))
  assert.equal(after.replace('\n\ntype DshLeanOutcome = '+type+';', '')
    .replaceAll('DshLeanOutcome',literal), before)
  assert.equal(compactSdk(after),after)
  for (const changed of [
    before.replace('tools.ops_status','tools.other'),
    before.replace('ops_status','ops_stat'),
    before.replace(') => Promise<',') => Custom<'),
    before.replace('declare class ToolCallError','declare class Custom'),
    before.replace('status: string','status: number'),
  ]) assert.equal(compactSdk(changed),changed)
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

test('read documents the verified upper bound while preserving custom instructions and limits',()=>{
  const member=[
    '  /** Read a UTF-8 text file and return line-numbered content. */',
    '  read: {',
    '    /** Path to read, resolved by the filesystem backend. */',
    '    file_path: string;',
    '    /** 1-based first line to return. Defaults to 1. */',
    '    offset?: number;',
    '    /** Maximum number of lines to return. Defaults to 2000. */',
    '    limit?: number;',
    '  } & Record<string, JsonValue>;'
  ].join('\n')
  const text=sdk({read:'string'},member)
  assert.match(compactSdk(text),/上限.*2000/)
  for (const custom of [text.replace('2000','20000'),text.replace('UTF-8','custom UTF-8')])
    assert.equal(compactSdk(custom),custom)
})
