// 0.2 selects an executor. Registry hosts expose run_code at the root and
// keep individual tool definitions in the selected PTC registry.
export const isModern = tools => typeof tools.selectExecutor !== 'function' && typeof tools.include === 'function'

// DSH 0.3/0.4 don't expose the PTC step's bindings on ToolsService itself.
// Keep the version-sensitive lookup here. Never substitute an unrestricted
// registration when the selected registry or its declarations are missing.
function ptcRoot(tools,agent,step) {
  if (step && step.agent !== agent) return
  // The host also probes the catalog before it has mounted a root.
  try {
    const root=tools.selectBaseRoot?.(agent)
    if (typeof root?.bindings !== 'function' || typeof root.declaredBy !== 'function') return
    if (!step || root.declaredBy(step)) return root
  } catch { return }
}

// Take one live view per operation. Removed or replaced definitions are
// unavailable even when they were listed in the step's prompt.
export function stepBindings(tools,agent,step) {
  const root=agent && ptcRoot(tools,agent,step)
  if (!root) return new Map()
  try {
    const live=new Map(Array.from(root.bindings(agent),def=>[def.name,def]))
    if (!step) return live
    const allowed=new Map()
    for (const def of root.bindings(agent,step)) if (live.get(def.name)===def) allowed.set(def.name,def)
    return allowed
  } catch { return new Map() }
}

export function getBinding(tools,name,agent,step) {
  return stepBindings(tools,agent,step).get(name)
}

export function includeTools(ctx,definitions,visible,disabled) {
  const tools=ctx.tools
  if (typeof tools.selectBaseRoot !== 'function' || typeof ctx.systemPrompt?.tools !== 'function') {
    throw Error('当前宿主未提供兼容的 PTC 工具注册表。')
  }
  let warned=false
  const views=new WeakMap()
  const all=new Map(definitions.map(def=>[def.name,def]))
  const empty=new Map()
  function view(agent) {
    // Unscoped catalog queries need all names for conflict and restriction checks.
    if (!agent) return ptcRoot(tools) ? all : empty
    const current=views.get(agent)
    return current && !disabled.has(agent) && ptcRoot(tools,agent)===current.root ? current.entries : empty
  }
  // Registry callbacks must not enumerate bindings recursively.
  tools.include({
    get:(name,agent)=>view(agent).get(name),
    getAll:agent=>[...view(agent).values()]
  })
  // Providers run before the SDK section freezes its program bindings. A
  // selection made by ops_load_sdk must not change the step that made it.
  ctx.systemPrompt.tools(({toolStep,scope})=>{
    const agent=toolStep?.agent
    if (!agent || (scope && agent!==scope) || views.get(agent)?.step===toolStep) return {schemas:[]}
    views.delete(agent)
    const root=!disabled.has(agent) && ptcRoot(tools,agent,toolStep)
    if (root) {
      // Ask the root which names survive inherited restrictions and shadowing.
      // This is a synchronous live lookup, never the SDK's frozen step.
      let catalog
      views.set(agent,{root,entries:all})
      try { catalog=new Map(Array.from(root.bindings(agent),def=>[def.name,def])) }
      catch {
        if (!warned) ctx.logger?.warn?.('FlowKit: PTC bindings unavailable. Skipping extended tools.')
        warned=true
        return {schemas:[]}
      } finally { views.delete(agent) }
      const entries=new Map(), permitted=new Set()
      for (const def of definitions) {
        if (catalog.get(def.name)!==def) continue
        // A restriction on the underlying grep extension covers its shortcut.
        if (def.name==='ops_logs' && catalog.get('ops_grep')!==all.get('ops_grep')) continue
        permitted.add(def.name)
        if (visible(def.name.slice(4),agent,catalog)) entries.set(def.name,def)
      }
      views.set(agent,{root,entries,step:toolStep,permitted})
    }
    return {schemas:[]}
  })
  return (name,agent)=>!disabled.has(agent) && !!views.get(agent)?.permitted?.has(name)
}
