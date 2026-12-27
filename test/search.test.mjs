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

test('kv logs filter all terms before paging, keeping sparse physical line numbers', async () => {
  const {files,io}=fixture()
  files.set('events.log',Array.from({length:520},(_,i)=>
    'ts=00:01 env='+(i===12?'stage':'prod')+' event='+(i%251===0||i===12?'ok':'err')+' id='+i+' private=hidden'
  ).join('\r\n'))
  const args={path:'events.log',pattern:'.',logFormat:'kv',where:['env=prod','event=ok'],fields:['id'],limit:2}
  const {data}=await grep.run(args,io)
  assert.equal(data.matches,3)
  assert.deepEqual(data.items.map(i=>[i.line,i.fields]),[[1,{id:'0'}],[252,{id:'251'}]])
  assert.doesNotMatch(JSON.stringify(data),/hidden|private/)
  const tail=await grep.run({...args,continuation:data.continuation},io)
  assert.equal(tail.data.items[0].line,503)
  assert.equal(tail.data.scanComplete,true)
  await assert.rejects(grep.run({...args,where:[],continuation:data.continuation},io),{code:'SEARCH_STALE'})
})
test('JSONL preserves types, marks bad rows and never returns raw rows', async () => {
  const {files,io}=fixture()
  files.set('events.ndjson',[
    'bad', '[]', '{"event":"a=b","ok":false,"n":0,"private":"hidden","tags":[1,2]}',
    '{"event":"a=b","ok":true,"n":0}', '{"event":["a=b"],"ok":false,"n":0}'
  ].join('\n'))
  const args={path:'events.ndjson',pattern:'.',logFormat:'jsonl',fields:['ok','n','tags','toString'],where:['ok=false','n=0','event=a=b']}
  const {data,status}=await grep.run(args,io)
  assert.equal(status,'partial')
  assert.equal(data.invalidRows,2)
  assert.equal(data.scanComplete,false)
  assert.deepEqual(data.items.map(i=>[i.line,i.fields]),[[3,{ok:false,n:0,tags:[1,2]}]])
  assert.doesNotMatch(JSON.stringify(data),/private|hidden/)
  assert.equal((await grep.run({...args,pattern:'event',outputMode:'count'},io)).data.matchedTotal,1)
  files.set('events.ndjson',JSON.stringify({tags:'x'.repeat(3000)}))
  const wide=await grep.run({...args,where:[]},io)
  assert.equal(wide.data.items[0].truncatedInLine,true)
  assert.equal(wide.data.pageComplete,false)
})
test('invalid log filters cannot silently fall back to full-line grep', async () => {
  const {io}=fixture()
  for (const invalid of [{fields:[]},{where:['missing']},{logFormat:undefined},{multiline:true},
    {lineNumbers:false},{beforeContext:1},{outputMode:'definitions'}]) {
    await assert.rejects(grep.run({pattern:'.',logFormat:'kv',fields:['id'],...invalid},io),{code:'INVALID_ARGUMENT'})
  }
  assert.deepEqual(io.reads,[])
})

test('empty projections diagnose metadata and retain a resumable line sample', async () => {
  const {files,io}=fixture()
  files.set('events.log','id=101 private=hidden\n'.repeat(820))
  const args={path:'events.log',pattern:'.',logFormat:'kv',fields:['line'],limit:1000}
  const first=await grep.run(args,io)
  assert.equal(first.status,'partial')
  assert.equal(first.data.logHint,'empty-fields')
  assert.match(first.data.nextAction,/line.*keys/)
  assert.doesNotMatch(JSON.stringify(first),/private|hidden/)
  assert.equal(first.data.matchedTotal,820)
  assert.deepEqual(first.data.items.map(r=>r.line),[1,2,3])
  assert.equal(first.data.omitted,817)
  const tail=await grep.run({...args,continuation:first.continuation},io)
  assert.equal(tail.data.items[0].line,4)
  assert.equal(tail.data.items.at(-1).line,820)
  assert.equal(tail.data.complete,true)
  for(const outputMode of ['count','summary','files_with_matches']) {
    const {data}=await grep.run({...args,outputMode},io)
    assert.equal(data.logHint,undefined)
    assert.equal(data.matches,820)
  }
})

test('sparse or real line fields are not mistaken for empty projections',async()=>{
  const {files,io}=fixture()
  files.set('rows','{}\n{"line":0}\n{"line":false}\n{"line":null}\n{"line":""}')
  const args={path:'rows',pattern:'.',logFormat:'jsonl',fields:['line','other'],limit:1}
  const a=await grep.run(args,io)
  assert.equal(a.data.logHint,undefined)
  assert.deepEqual((await grep.run({...args,continuation:a.continuation},io)).data.items[0],
    {path:'rows',line:2,fields:{line:0}})
  const b=await grep.run({...args,where:['other=x']},io)
  assert.equal(b.data.matches,0)
  assert.equal(b.data.logHint,undefined)
  files.set('rows','bad\n{}\n')
  const c=await grep.run(args,io)
  assert.equal(c.data.invalidRows,1)
  assert.equal(c.data.scanComplete,false)
  assert.equal(c.data.matchedTotal,undefined)
  assert.equal(c.continuation,undefined)
  assert.equal(c.data.items[0].line,2)
})

test('a broad first page is small, accurate and resumable with the original query',async()=>{
  const {files,io}=fixture()
  files.set('events',Array.from({length:1100},(_,id)=>JSON.stringify({id,env:'prod'})).join('\n'))
  const args={path:'events',pattern:'.',logFormat:'jsonl',fields:['id'],limit:1000}
  const first=await grep.run(args,io)
  assert.equal(first.status,'partial')
  assert.equal(first.data.logHint,'wide-query')
  assert.match(first.data.nextAction,/where.*continuation/)
  assert.equal(first.data.scanComplete,true)
  assert.equal(first.data.items.length,12)
  assert.equal(first.data.omitted,1088)
  assert.equal(first.data.matchedTotal,1100)
  assert.equal(args.limit,1000)
  const next={...args,continuation:first.continuation}
  await assert.rejects(grep.run({...next,where:['id=1']},io),{code:'SEARCH_STALE'})
  const second=await grep.run(next,io)
  const last=await grep.run({...args,continuation:second.continuation},io)
  assert.equal(last.status,'completed')
  assert.deepEqual([first,second,last].flatMap(r=>r.data.items.map(i=>i.fields.id)),
    Array.from({length:1100},(_,i)=>i))
  const filtered=await grep.run({...args,where:['env=prod']},io)
  assert.equal(filtered.data.items.length,1000)
  assert.equal(filtered.data.logHint,undefined)
  assert.equal((await grep.run({...args,limit:2},io)).data.items.length,2)
})

test('explicit key discovery returns bounded names after filtering, never values or raw rows',async()=>{
  const {files,io}=fixture()
  files.set('rows','kind=no skip=hidden\nkind=yes a=hidden\nkind=yes a=hidden b=42\n')
  const args={path:'rows',pattern:'.',logFormat:'kv',outputMode:'keys',where:['kind=yes']}
  const a=await grep.run(args,io)
  assert.deepEqual(a.data.keys,['kind','a','b'])
  assert.equal(a.data.matches,2)
  assert.deepEqual(a.data.items,[])
  assert.doesNotMatch(JSON.stringify(a),/hidden|skip"|42|yes/)
  const cols=Array.from({length:30},(_,n)=>['k'+n,'hidden'])
  files.set('rows',JSON.stringify(Object.fromEntries(cols)))
  const b=await grep.run({...args,logFormat:'jsonl',where:[]},io)
  assert.equal(b.data.keys.length,24)
  assert.equal(b.data.keysTruncated,true)
  assert.equal(b.status,'partial')
  assert.doesNotMatch(JSON.stringify(b),/hidden/)
  for(const patch of [{logFormat:undefined,where:undefined},{fields:['a']},{outputMode:'content'}]){
    await assert.rejects(grep.run({...args,...patch},io),{code:'INVALID_ARGUMENT'})
  }
})

test('a wide multibyte row always makes progress and gaps never promise a cursor',async()=>{
  const {files,io}=fixture()
  files.set('rows',('msg='+'字'.repeat(2037)+'\n').repeat(101))
  const args={path:'rows',pattern:'.',logFormat:'kv',fields:['msg']}
  const first=await grep.run(args,io)
  assert.equal(first.data.items.length,1)
  assert.equal(first.data.items[0].fields.msg.length,2037)
  assert.ok(first.continuation)
  const next=await grep.run({...args,continuation:first.continuation},io)
  assert.equal(next.data.items[0].line,2)
  files.set('rows','bad\n'+'msg=ok\n'.repeat(101))
  const gap=await grep.run(args,io)
  assert.equal(gap.data.invalidRows,1)
  assert.equal(gap.data.items.length,100)
  assert.equal(gap.continuation,undefined)
  assert.doesNotMatch(gap.data.nextAction,/continuation/)
})

test('logs needs one file and discovers keys without returning values',async()=>{
  const {files,io}=fixture(),{logs}=searchTools
  files.set('events.log','env=qa id=HIDE\n\n[INFO] env=prod id=kept extra=private\n')
  const keys=await logs.run({path:'events.log'},io)
  assert.deepEqual(keys.data.keys,['env','id','extra'])
  assert.equal(keys.data.matches,2)
  assert.doesNotMatch(JSON.stringify(keys),/HIDE|kept|private/)
  const hit=await logs.run({path:'events.log',where:['env=prod'],fields:['id']},io)
  assert.deepEqual(hit.data.items,[{path:'events.log',line:3,fields:{id:'kept'}}])
  assert.doesNotMatch(JSON.stringify(hit),/HIDE|extra|private/)
  for(const args of [{},{path:'sub'},{path:'events.log',fields:[]},{path:'events.log',where:['missing']}])
    await assert.rejects(logs.run(args,io),{code:'INVALID_ARGUMENT'})
  await assert.rejects(logs.run({path:'.env'},io),{code:'PATH_RESTRICTED'})
  assert.deepEqual(io.reads,['events.log','events.log'])
})

test('logs detects JSON in plain log files, preserves gaps and never reparses malformed JSON as KV',async()=>{
  const {files,io}=fixture(),{logs}=searchTools
  const path='events.log'
  files.set(path,'\uFEFF{"id":0,"ok":false}\r\n  {"id":1,"ok":true}\n{"id":2 NONKEY=value')
  const r=await logs.run({path,fields:['id'],where:['ok=false']},io)
  assert.deepEqual(r.data.items,[{path,line:1,fields:{id:0}}])
  assert.equal(r.status,'partial')
  assert.equal(r.data.invalidRows,1)
  assert.deepEqual((await logs.run({path},io)).data.keys,['id','ok'])
  files.set('bad.ndjson','foo=bar\n{"id":true}')
  const invalid=await logs.run({path:'bad.ndjson'},io)
  assert.deepEqual(invalid.data.keys,['id'])
  assert.equal(invalid.data.invalidRows,1)
})

test('logs keeps grep diagnostics, paging and stale protection without suggesting unavailable arguments',async()=>{
  const {files,io}=fixture(),{logs}=searchTools
  const path='a.ndjson'
  files.set(path,Array.from({length:125},(_,id)=>JSON.stringify({id})).join('\n'))
  const empty=await logs.run({path,fields:['line']},io)
  assert.equal(empty.data.logHint,'empty-fields')
  assert.match(empty.data.nextAction,/data.keys/)
  assert.doesNotMatch(empty.data.nextAction,/outputMode|logFormat/)
  const args={path,fields:['id']}
  const wide=await logs.run(args,io)
  assert.equal(wide.data.logHint,'wide-query')
  const next=await logs.run({...args,continuation:wide.continuation},io)
  assert.equal(next.data.items[0].line,13)
  await assert.rejects(logs.run({...args,where:['id=14'],continuation:wide.continuation},io),{code:'SEARCH_STALE'})
})
