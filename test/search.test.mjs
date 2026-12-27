import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve, relative, sep } from 'node:path'
import { searchTools } from '../src/search.mjs'
import { revision } from '../src/files.mjs'

const cwd = resolve('mem-search')
function fixture() {
  const files = new Map([
    ['a.txt','one\r\nfoo 1\r\nlast\r\n'],['b.txt','FOO\nfoo\n'],['sub/示例.ts','export const foo = 1\n'],
    ['.env','foo'],['.secret.txt','foo'],['.dsh-ops/data','foo'],['node_modules/code','foo'],
    ['bin',Buffer.from([0xff])],['link/never','foo'],
  ])
  const dirs = new Set(['','empty','sub','.dsh-ops','node_modules','link'])
  const key = path => relative(cwd, resolve(cwd,path)).split(sep).join('/')
  const io = {
    cwd, target: async path => path, writes:[], reads:[],
    fs: {
      async lstat(path) {
        const name = key(path)
        if (name === 'link') return {type:'symlink'}
        if (dirs.has(name) || cwd.startsWith(path)) return {type:'directory',size:0}
        if (files.has(name)) return {type:'file',size:Buffer.byteLength(files.get(name)),version:'1:1:4:1000000:0'}
      },
      async listDir(path) {
        assert.notEqual(key(path),'link')
        const prefix = key(path) ? key(path)+'/' : ''
        return [...dirs,...files.keys()].filter(name => name.startsWith(prefix) && name.length > prefix.length &&
          !name.slice(prefix.length).includes('/')).map(name => ({
            name:name.slice(prefix.length),type:dirs.has(name)?'directory':'file'
          }))
      }
    },
    async snapshot(path) {
      const name = key(path)
      this.reads.push(name)
      if (name === this.denied) throw Object.assign(new Error(),{code:'EACCES'})
      const bytes = Buffer.from(files.get(name))
      return {bytes, version:revision(bytes)}
    },
    async update(path,content,version) {
      assert.equal(version,revision(files.get(path)))
      if (path === this.stale) throw Object.assign(new Error(),{code:'FS_STALE_VERSION'})
      this.writes.push(path)
      files.set(path,content)
    },
    async native(name, args) {
      assert.equal(name,'grep')
      this.lastArgs = args
      return { matches: [
        {path:'b.txt',lineNumber:2,line:'foo'},
        {path:'a.txt',lineNumber:2,line:'foo 1'},
        {path:'sub/示例.ts',lineNumber:1,line:'export const foo = 1'},
        {path:'.env',lineNumber:1,line:'foo'},
        {path:'../outside',lineNumber:1,line:'foo'},
      ] }
    }
  }
  return {files,io}
}
const {grep,glob,replace} = searchTools
test('glob lists immediate children and empty directories, including details with metadata', async () => {
  const {io} = fixture()
  const a = await glob.run({pattern:['*'],kind:'directory'},io)
  assert.deepEqual(a.data.items,['empty','sub'])
  const b = await glob.run({pattern:['**/*','!*.txt'],outputMode:'details',sort:'modified'},io)
  assert.deepEqual(b.data.items.map(i=>i.path),['bin','sub/示例.ts'])
  assert.equal(b.data.items[0].modified,1)
  await assert.rejects(glob.run({path:'link/never',pattern:['**']},io),{code:'PATH_RESTRICTED'})
  await assert.rejects(glob.run({pattern:['!**']},io),{code:'INVALID_ARGUMENT'})
})
test('stable pagination and rejection of stale query or changed results', async () => {
  const {io,files} = fixture()
  const args = {pattern:['**/*.txt'],limit:1}
  const a = await glob.run(args,io)
  assert.equal(a.status,'partial')
  assert.equal(a.data.matchedTotal,2)
  const next = {...args,continuation:a.continuation}
  assert.deepEqual((await glob.run(next,io)).data.items,['b.txt'])
  await assert.rejects(glob.run({...next,sort:'modified'},io),{code:'SEARCH_STALE'})
  files.set('c.txt','text')
  await assert.rejects(glob.run(next,io),{code:'SEARCH_STALE'})
})
test('native grep filtering, context, output modes and lower bounds', async () => {
  const {io} = fixture()
  const args = {pattern:'foo',glob:['*.txt'],caseInsensitive:true,beforeContext:1,afterContext:1}
  const a = await grep.run(args,io)
  assert.equal(io.lastArgs.pattern,'(?i)foo')
  assert.equal(io.lastArgs.include,'*.txt')
  assert.equal(a.data.files,2)
  assert.deepEqual(a.data.items[0],{path:'a.txt',line:2,text:'foo 1',before:['one'],after:['last']})
  assert.deepEqual((await grep.run({...args,outputMode:'count'},io)).data.items,[{path:'a.txt',count:1},{path:'b.txt',count:1}])
  assert.deepEqual((await grep.run({...args,outputMode:'summary'},io)).data.items,[])
  assert.equal((await grep.run({pattern:'foo',outputMode:'definitions'},io)).data.items[0].kind,'const')
  const lower = await grep.run({...args,limit:1,exactTotal:false},io)
  assert.equal(lower.data.scanComplete,false)
  assert.equal(lower.data.matchedTotal,undefined)
})
test('worker multiline and hidden searches use safe paths, skip binary, preserve gaps', async () => {
  const {io} = fixture()
  const a = await grep.run({pattern:'one\\r?\\nfoo',multiline:true,glob:['*.txt']},io)
  assert.equal(a.data.items[0].text,'one\r\nfoo')
  const b = await grep.run({pattern:'foo',includeHidden:true,outputMode:'files_with_matches'},io)
  assert.equal(b.status,'partial')
  assert.equal(b.data.skipReasons.binary,1)
  assert(b.data.items.some(item=>item.path==='.secret.txt'))
  assert(!io.reads.some(name=>/\.env|link|\.dsh-ops|node_modules/.test(name)))
  await assert.rejects(grep.run({pattern:'[',multiline:true},io),{code:'INVALID_PATTERN'})
})
test('replace enforces ceiling before mutation and substitutes literally, including dollar sequences', async () => {
  const {io,files} = fixture()
  const args = {pattern:'foo',replacement:'$&',glob:['*.txt']}
  await assert.rejects(replace.run({...args,maxReplacements:1},io),{code:'REPLACEMENT_LIMIT'})
  const preview = await replace.run({...args,dryRun:true},io)
  assert.equal(preview.data.matches,2)
  assert.deepEqual(io.writes,[])
  const result = await replace.run(args,io)
  assert.equal(result.data.changed,2)
  assert.equal(files.get('a.txt'),'one\r\n$& 1\r\nlast\r\n')
  assert.equal(result.data.items[0].revisionAfter,revision(files.get('a.txt')))
})
test('replace retains per-file status on conflict and records read gaps',async()=>{
  const {io} = fixture()
  io.stale = 'b.txt'
  const args = {pattern:'foo',replacement:'bar'}
  const result = await replace.run(args,io)
  assert.equal(result.status,'partial')
  assert.deepEqual(result.data.items.map(i=>i.status),['completed','error','pending'])
  assert.deepEqual(io.writes,['a.txt'])
  io.denied = 'b.txt'
  const skipped = await replace.run({...args,dryRun:true},io)
  assert.equal(skipped.data.complete,false)
  assert.deepEqual(skipped.data.skippedPaths,['b.txt'])
  assert.equal(skipped.data.skipReasons.unreadable,1)
})
