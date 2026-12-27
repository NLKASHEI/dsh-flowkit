// Optional, offline host integration test. Nothing is registered with a running
// DSH instance. All schemas come from the selected local DSH installation.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { sdkFixture } from './host-fixture.mjs'

const [hostPath, tsPath] = process.argv.slice(2)
if (!hostPath || !tsPath) {
  console.error('Usage: node scripts/verify-host.mjs <@deepseek-ai directory> <typescript.js>')
  process.exit(2)
}

const ts = createRequire(import.meta.url)(resolve(tsPath))
const { apply, native, schemas, base, desktopNative, resident, loaded, deferred, renderToolsSdk } =
  await sdkFixture(hostPath, {desktop:true})

const hooks = []
await apply({
  on(event, handler) {
    if (event === 'system-prompt/assemble') hooks.push(handler)
    return () => {}
  },
}, {})
assert(hooks.length > 0, 'No assembly hook was registered')

async function assemble(text) {
  const sdk = { name: 'tools:sdk', text, interpolate: false }
  const persona = { name: 'test:persona', text: 'persona fixture', interpolate: false }
  const assembly = { sections: [persona, sdk], contexts: [], variables: {} }
  const context = { agent: {} }
  const run = i => i === hooks.length
    ? Promise.resolve(assembly)
    : hooks[i](assembly, context, () => run(i + 1))
  const result = await run(0)
  const sections = result.sections.filter(s => s.name === sdk.name)
  assert.equal(sections.length, 1, 'Must keep exactly one SDK section')
  assert.equal(sections[0].interpolate, false)
  assert.equal(result.sections.find(s => s.name === 'test:persona')?.text, 'persona fixture')
  return sections[0].text
}

function declarations(sdk) {
  const blocks = [...sdk.matchAll(/^```(?:ts|typescript)\r?\n([\s\S]*?)^```\s*$/gm)]
  assert.equal(blocks.length, 1, 'Expected a single TypeScript SDK code block')
  return blocks[0][1]
}

// Keep both SDK copies isolated in their own namespaces. This catches syntax
// errors, missing aliases, changed keys and incompatible params / return types.
function checkTypes(before, after) {
  function namespace(name, code) {
    return 'namespace ' + name + ' {\n' + code + '\n' + [
      'export type Args = ToolArgsMap;',
      'export type Outputs = ToolOutputMap;',
      'export type Calls = typeof tools;',
      'export type Names = ToolName;',
    ].join('\n') + '\n}\n'
  }
  let source = namespace('Original', declarations(before)) + namespace('Lean', declarations(after))
  for (const type of ['Args', 'Outputs', 'Calls', 'Names']) {
    source += [
      'declare const old' + type + ': Original.' + type + ';',
      'declare const new' + type + ': Lean.' + type + ';',
      'const forward' + type + ': Lean.' + type + ' = old' + type + ';',
      'const reverse' + type + ': Original.' + type + ' = new' + type + ';',
    ].join('\n') + '\n'
  }
  const options = {
    target: ts.ScriptTarget.ES2022, strict: true, exactOptionalPropertyTypes: true,
    noEmit: true, types: [], lib: ['lib.es2022.d.ts'],
  }
  const virtual = resolve('dsh-sdk-typecheck.ts')
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (file, languageVersion, ...rest) => resolve(file) === virtual
    ? ts.createSourceFile(file, source, languageVersion, true)
    : getSourceFile(file, languageVersion, ...rest)
  const program = ts.createProgram([virtual], options, host)
  const errors = ts.getPreEmitDiagnostics(program)
  if (errors.length) throw new Error(ts.formatDiagnostics(errors.slice(0, 10), host))
}

const original = renderToolsSdk(schemas)
const compact = await assemble(original)
assert(compact.length < original.length, 'Fixture SDK was not compressed')
assert.equal(await assemble(compact), compact, 'Compaction must be idempotent')
checkTypes(original, compact)
const input = [...native, {name:'tools:sdk', text: original, interpolate:false}]
const {sections} = await hooks[0]({}, {agent:{}}, async()=>({sections:input}))
const length = rows => rows.map(s=>s.text).join('\n\n').length
for (const item of native) {
  const next=sections.find(s=>s.name===item.name)
  assert.ok(next, item.name+' was removed')
  if (['tool:read','tool:write','tool:edit','tool:glob','tool:grep','tool:pwsh','tool:jobs'].includes(item.name)) {
    assert.notEqual(next.text, item.text, 'Unknown stock guide '+item.name)
  } else assert.equal(next.text, item.text)
}
assert.ok(sections.some(s=>s.name==='prompt-lean:flow' && s.text.includes('allSettled')))
assert.ok(sections.some(s=>s.name==='prompt-lean:progress'))
assert.equal(sections.filter(s=>s.name==='tools:sdk').length,1)
assert.ok(length(sections)<length(input))
const expanded=renderToolsSdk([...schemas,...base])
const enhanced=await assemble(expanded)
checkTypes(expanded,enhanced)
assert(enhanced.length<original.length)
// A complete, locally modified member (including its nested field docs)
// must survive even when the rest of the native SDK is recognized.
const ask = original.match(/^  \/\*\* [^\n]+ \*\/\n  ask_user_question: \{\n(?:    [^\n]*\n)+  \} & Record<string, JsonValue>;$/m)?.[0]
assert(ask && !compact.includes(ask), 'Stock ask_user_question was not recognized')
const custom = ask.replace('questions:', '/** workspace override */\n    questions:')
assert((await assemble(original.replace(ask, () => custom))).includes(custom))
const permissionDocs = text => text.split('\n').filter(line => line.includes('sandbox_permissions') ||
  line.includes('retry asks the user for approval'))
assert.deepEqual(permissionDocs(compact), permissionDocs(original))

async function measure(bindings) {
  const before = renderToolsSdk(bindings)
  const after = await assemble(before)
  assert.equal(await assemble(after),after)
  assert.deepEqual(permissionDocs(after),permissionDocs(before))
  assert(after.includes('type DshLeanDelegate = '))
  if (bindings === loaded) assert(after.includes('type DshLeanOutcome = '))
  checkTypes(before,after)
  return {tools:bindings.length, sdkBefore:before.length, sdkAfter:after.length, saved:before.length-after.length}
}
const desktopSdk = {
  native:await measure(desktopNative),
  nativePlusBase:await measure(resident),
  nativePlusBaseAndFive:await measure(loaded),
  deferred:deferred.map(d=>d.name),
}
console.log(JSON.stringify({
  source:/[\\/]app\.asar[\\/]/i.test(resolve(hostPath))?'app.asar':'directory',
  desktopSdk,
  withCompatibility:enhanced.length, extraChars:enhanced.length-compact.length,
  tools: schemas.length, sdkBefore: original.length, sdkAfter: compact.length,
  saved: original.length - compact.length, typescript: ts.version,
  withGuidesBefore:length(input), withGuidesAfter:length(sections),
  bidirectional: true, idempotent: true, personaPreserved: true,
}))
