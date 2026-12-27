// Load the real, local DSH tool definitions and SDK formatter offline.
// No running DSH context, account, conversation or network is required.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function sdkFixture(hostPath, { desktop = false } = {}) {
  const loadHost = name => import(pathToFileURL(resolve(hostPath, name, 'lib/index.js')).href)
  const { projectToolSchema } = await loadHost('dsh-tools')
  const { renderToolsSdk } = await loadHost('dsh-tool-executor-ptc')
  const { apply } = await import('../src/index.mjs')

  // Collect actual registered definitions but never invoke execute().
  const definitions = [], guides = []
  const fixture = {
    on() {},fs:{sandboxMode:'workspace-write'}, shell:{sandboxMode:'workspace-write'}, shellEnv:{},sandboxPolicy:{},get:n=>fixture[n],effect(){},fiber:{state:2}, jobs: { attachController() {}, events: { subscribe() {} } },
    inject: (_deps, register) => register(fixture),
    tools: { register: definition => definitions.push(definition), get:name=>definitions.find(t=>t.name===name) },
    schedule: { deliveryLimits: () => ({ newSessionIntervalSeconds: 3600 }) },
    systemPrompt: { section(s) { guides.push(s) }, getSectionOrder: () => 1 },
  }
  for (const name of ['dsh-tool-schedule', 'dsh-tool-goal', 'dsh-tool-ask-user', 'dsh-tool-jobs','dsh-tool-fs','dsh-tool-fs-search','dsh-tool-pwsh','dsh-tool-working-directory']) {
    const mod = await loadHost(name)
    const opt = name === 'dsh-tool-fs-search' ? { sampleOverCapGlobResults: false }
      : name === 'dsh-tool-fs' ? {readLimit:2000,readMaxLineLength:2000,readMaxBytes:51200} : {}
    await mod.apply(fixture, typeof mod.Config==='function' ? mod.Config(opt) : opt)
  }
  const native = guides.map(g=>({name:g.name,text:typeof g.text==='function' ? g.text({}) : g.text}))
  const project = def => ({
    ...projectToolSchema(def, false),
    output: def.output.schema,
  })
  const schemas = definitions.map(project)
  const expectedTools = ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
    'get_goal', 'create_goal', 'update_goal', 'ask_user_question', 'job_kill', 'job_output', 'job_list', 'read', 'read_image', 'glob', 'grep', 'edit', 'write', 'pwsh', 'working_directory']
  for (const name of expectedTools) assert(schemas.some(s => s.name === name), 'Missing host fixture ' + name)
  const {catalog,outcome}=await import('../src/tools.mjs')
  const {assertSupportedJsonSchema}=await loadHost('dsh-tools')
  for(const tool of Object.values(catalog)) assertSupportedJsonSchema(tool.parameters)
  const extension=k=>({
    name:'ops_'+k, parameters:catalog[k].parameters, description:catalog[k].description,
    output:catalog[k].schema??outcome
  })
  const base=['bash','inspect_local_file','load_sdk','status'].map(extension)
  const deferred=['stat','read_table','read_docx','read_pdf','replace'].map(extension)
  const common = { apply, native, schemas, base, deferred, renderToolsSdk }
  if (!desktop) return common

  // Additional desktop SDK bindings only. No session, network, user skills
  // or files are requested. The 19-tool guide fixture above stays separate.
  const providers = new Map(['spawn','fork'].map(name => [name, {
    name, inheritsParentContext:name === 'fork', capabilities:{agentOptions:true},
    prepareContinuable() {},
  }]))
  const tools = []
  const ctx = {
    on() {}, effect:setup=>setup(), get:key=>ctx[key], inject:(_keys,setup)=>setup(ctx),
    tools:{register(def) { tools.push(def); return () => {} }, get:key=>tools.find(t=>t.name===key)},
    sessionProjections:{register() {}},
    systemPrompt:{section() {},context() {},getSectionOrder:()=>1,getContextOrder:()=>1},
    subagents:{getProvider:key=>providers.get(key),resolveMaxDepth:()=>undefined},
  }
  const child = {modelSelection:true, maxDepth:'provider-managed'}
  for (const [name,opt={}] of [
    ['subagent-control'],
    ['subagent',{...child,provider:'spawn',modelDiscovery:true}],
    ['subagent',{...child,provider:'fork',toolName:'subagent_fork'}],
    ['workspace-dependencies',{source:resolve(hostPath)}],
    ['present'], ['todo',{allowParallelInProgress:false}], ['web'], ['skill'],
  ]) {
    const mod = await loadHost('dsh-tool-'+name)
    await mod.apply(ctx, typeof mod.Config === 'function' ? mod.Config(opt) : opt)
  }
  const desktopNative = [...schemas,...tools.map(project)]
  const resident = [...desktopNative,...base]
  const loaded = [...resident,...deferred]
  assert.deepEqual(tools.map(t=>t.name).sort(), [
    'interrupt_agent','list_agents','list_subagent_models','load_workspace_dependencies',
    'present','send_message','skill','subagent','subagent_fork','todo_write','web_fetch','web_search',
  ])
  assert.equal(new Set(loaded.map(t=>t.name)).size, 40)
  return {...common, desktopNative, resident, loaded}
}
