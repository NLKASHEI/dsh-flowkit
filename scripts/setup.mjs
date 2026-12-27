// Local DSH desktop installation. Append one entry, never reserialize the profile.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dirArg = args.find(v=>v.startsWith('--profile='))
const options = ['compact','approval','progress','flow','compat','budget']
const flags = new Set(['--install','--status','--remove',...options.map(opt=>'--no-'+opt)])
if (args.some(v=>!flags.has(v) && v!==dirArg) || args.filter(v=>['--install','--status','--remove'].includes(v)).length>1)
  throw Error('Usage: node scripts/setup.mjs [--install|--status|--remove] [--profile=PATH] [--no-progress] [--no-approval] [--no-compact] [--no-flow] [--no-compat] [--no-budget]')
const profile = realpathSync(dirArg ? dirArg.slice(10) : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop'))
if (!existsSync(join(profile, 'cordis.yml'))) throw Error('Missing cordis.yml in ' + profile)
const patch = join(profile,'cordis.patch.yml')
const pkg = 'dsh-flowkit', legacy = 'dsh-prompt-lean'
const names = [pkg, legacy]
const store = join(profile, 'local-plugins', pkg)
const read = file => existsSync(file) ? readFileSync(file,'utf8') : ''
const prev = read(patch)
const manifest = JSON.parse(read(join(profile,'package.json')) || '{}')
const managedByDSH = names.some(n=>manifest.dsh?.profile?.bundles?.includes(n) || manifest.dependencies?.[n])
if (args.includes('--install') && managedByDSH) throw Error('Already installed through the DSH plugin manager. Remove the old bundle there before manual setup.')
const hash = data => createHash('sha256').update(data).digest('hex')
const startFor = name => '# BEGIN '+name+' managed entry'
const endFor = name => '# END '+name+' managed entry'
const previous = prev.includes(startFor(legacy)) || prev.includes(endFor(legacy)) ? legacy : pkg
const start = startFor(previous), end = endFor(previous)
const nl = prev.includes('\r\n') ? '\r\n' : '\n'
const beginAt = prev.indexOf(start)
const endAt = prev.indexOf(end)
const managed = beginAt >= 0 && endAt>beginAt
const list = dir=>readdirSync(join(root,dir),{withFileTypes:true}).flatMap(entry=>{
  const path=dir+'/'+entry.name
  if(entry.isDirectory()) return list(path)
  if(!entry.isFile() || (dir==='src' && !path.endsWith('.mjs') && path!=='src/client.js')) throw Error('Unexpected local file '+path)
  return [path]
})
const relative = ['package.json',...list('locale').sort(),...list('src').sort(),...list('vendor').sort()]
const files = relative.map(rel=>[rel,readFileSync(join(root,rel))])
const id = hash(Buffer.concat(files.map(([,v])=>v))).slice(0,16)
const install = join(store,id)
const url = pathToFileURL(join(install,'src/index.mjs')).href
const exact = files.every(([k,v])=>existsSync(join(install,k)) && readFileSync(join(install,k)).equals(v))
const option = key => !args.includes('--no-'+key)
const entry = [startFor(pkg), '- insert:', '    - id: '+pkg, '      name: '+JSON.stringify(url),
  '      config:', ...options.map(key=>'        '+key+': '+option(key)),endFor(pkg)].join(nl)
const view = { profile, managedByDSH, entryPresent:names.some(n=>prev.includes(n)), managed, currentSource:exact && prev.includes(url), id }
if (!args.includes('--install') && !args.includes('--remove')) {
  if (view.currentSource) {
    try {
      const receipt=JSON.parse(read(join(install,'loaded.json')))
      if(Number.isSafeInteger(receipt.pid) && receipt.pid>0) {
        process.kill(receipt.pid,0)
        view.lastLiveHost=receipt
      }
    } catch { /* No process or no receipt yet. */ }
  }
  console.log(JSON.stringify(view)); process.exit(0)
}
if (beginAt!==prev.lastIndexOf(start) || endAt!==prev.lastIndexOf(end) || (beginAt>=0 || endAt>=0) && !managed)
  throw Error('Ambiguous markers, no changes made')
let before = prev, after = ''
if (managed) {
  const block=prev.slice(beginAt,endAt+end.length)
  const lines=block.split(/\r?\n/)
  if (lines.length<9 || lines.length>6+options.length || lines[1]!=='- insert:' || lines[2]!=='    - id: '+previous ||
      !new RegExp('^      name: "file:.*/'+previous+'/[0-9a-f]+/src/index\\.mjs"$').test(lines[3]) ||
      lines[4]!=='      config:' || !options.slice(0,lines.length-6).every((k,i)=>['true','false'].some(b=>lines[i+5]==='        '+k+': '+b)))
    throw Error('Managed block has been edited. Refusing to replace it.')
  before=prev.slice(0,beginAt)
  after=prev.slice(endAt+end.length).replace(/^\r?\n/,'')
}
if (names.some(n=>(before+after).includes(n))) throw Error('Another registration exists. No changes made.')
if (args.includes('--remove') && !managed) {console.log('Already inactive');process.exit(0)}
// Support an empty root and the normal block-sequence format. Reject other YAML shapes.
const data = before.replace(/^\uFEFF/,'').split(/\r?\n/).filter(line=>line.trim() && !line.trimStart().startsWith('#'))
if (args.includes('--install') && data.length===1 && data[0].trim()==='[]') before=before.replace(/^(\uFEFF?)[ \t]*\[\][ \t]*\r?\n?/m,'$1')
else if (data.length && (!data[0].startsWith('- ') || data.some(x=>/^(---|\.\.\.)/.test(x)))) throw Error('Expected a single YAML sequence, refusing to edit')
let next
if (args.includes('--install')) {
  if (before && !before.endsWith('\n')) before+=nl
  next=before+entry+nl+after
} else next=before+after
if (next===prev && exact) {console.log('Already installed');process.exit(0)}
mkdirSync(store,{recursive:true})
const backup=join(store, 'backups',hash(prev)+'.yml')
mkdirSync(dirname(backup),{recursive:true})
if (!existsSync(backup)) writeFileSync(backup,prev,{flag:'wx',mode:0o600})
if (read(backup)!==prev) throw Error('Backup verification failed')
if (args.includes('--install')) {
  mkdirSync(join(install,'src'),{recursive:true})
  for (const [name,bytes] of files) {
    const target=join(install,name)
    mkdirSync(dirname(target),{recursive:true})
    if (!existsSync(target)) writeFileSync(target,bytes,{flag:'wx'})
    if (!readFileSync(target).equals(bytes)) throw Error('Local plugin copy differs: '+name)
  }
}
if (args.includes('--remove')) {
  // Restore the exact byte form when no unrelated settings changed.
  for(const guess of [next,next.replace(/\r?\n$/,''),'[]'+nl,'[]']) {
    if (guess.startsWith('[]') && next.trim()) continue
    const saved = join(profile,'local-plugins',previous,'backups',hash(guess)+'.yml')
    if (existsSync(saved) && read(saved)===guess) {next=guess;break}
  }
  if (!next.trim()) next='[]'+nl
}
const tmp=patch+'.flowkit-'+process.pid+'.tmp'
writeFileSync(tmp,next,{flag:'wx',mode:existsSync(patch)?statSync(patch).mode & 0o777:0o600})
try {
  if (prev!==read(patch)) throw Error('Profile changed concurrently. Retry.')
  renameSync(tmp,patch)
} finally {if (existsSync(tmp)) unlinkSync(tmp)}
if (read(patch)!==next) throw Error('Profile verification failed')
console.log(JSON.stringify({action:args.includes('--remove')?'removed':'installed',backup,patch,id}))
