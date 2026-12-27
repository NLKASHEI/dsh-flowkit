import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { runBash, shellTool, findBash, gitGuard } from '../src/shell.mjs'

// A recorded dispatch is the only possible effect. No command or script runs.
function fixture() {
  const calls=[]
  const done={kind:'foreground',exitCode:0,aborted:false,timedOut:false}
  const io={cwd:process.cwd(),async native(name,args){calls.push({name,args});return done}}
  const shell={async run(args){calls.push({name:'persistent',args});return done}}
  const run=(command,extra={})=>runBash({description:'检查文件',command,...extra},io,{},shell,'/bin/bash')
  return {calls,run}
}

const example="git clone example.invalid/repo; if ($LASTEXITCODE -eq 0) { Write-Output '---TREE---'; Get-ChildItem -Path . }"
for(const persistent of [false,true]){
  test('reject mixed syntax before any dispatch, persistent='+persistent,async()=>{
    const {calls,run}=fixture()
    for(const command of [
      example,
      'git status && IF ( $lastExitCode -eq 0 ) { echo done }',
      'git status\nif (Test-Path "a") { echo found }',
      'git status ; GeT-ChIlDiTeM -Path ./src',
      "'label'; Write-Output test",
      'echo foo | Select-Object -First 2',
      '$env:PATH = "x"',
      '$items = Get-ChildItem -Path .',
      "cat <<'END'\nbody\nEND\n"+example,
    ]){
      await assert.rejects(run(command,{persistent}),e=>{
        assert.equal(e.code,'INVALID_ARGUMENT')
        assert.match(e.message,/PowerShell.*尚未执行.*授权.*pwsh/)
        return true
      },command)
    }
    assert.deepEqual(calls,[])
  })

  test('Bash data, comments, legitimate variables and embedded PowerShell are preserved, persistent='+persistent,async()=>{
    const {calls,run}=fixture()
    const samples=[
      "printf '%s' 'if ($LASTEXITCODE -eq 0) { Get-ChildItem; Write-Output x }'",
      'echo "line one\nGet-Content file; Write-Output text"',
      "echo $'a\\'; Get-Content file'",
      'echo start # '+example+'\nprintf done',
      '# Get-Content sample\r\necho text',
      'pwsh -NoProfile -Command "Get-ChildItem; Write-Output done"',
      "powershell.exe -Command 'if ($LASTEXITCODE -eq 0) { Write-Output x; Get-ChildItem }'",
      "cat <<'PS'\n"+example+"\nPS\nprintf done",
      'cat <<-END\n\tGet-Content file\n\tEND\necho done',
      'cat <<A <<B\nGet-Content foo\nA\nWrite-Output bar\nB\npwd',
      'cat <<< "Get-ChildItem; Write-Output foo"',
      'LASTEXITCODE=0; if [[ $LASTEXITCODE -eq 0 ]]; then printf done; fi',
      'if (test -f a); then echo $LASTEXITCODE; fi',
      'printf "%s" "$env:PATH" "$LASTEXITCODE" "$((n << 2))"',
      'x=abc; echo ./Get-ChildItem; ./Write-Output foo',
      'Get-Content.sh; ./Get-ChildItem.exe; /tmp/Write-Output',
      'ls Get-Content; echo foo\\; Get-ChildItem',
    ]
    for(const command of samples){
      await assert.doesNotReject(run(command,{persistent}),command)
      assert.equal(calls.at(-1).name,persistent?'persistent':process.platform==='win32'?'pwsh':'bash')
      if(persistent)assert.equal(calls.at(-1).args.command,command)
    }
    assert.equal(calls.length,samples.length)
  })
}

test('no fallback, rerun or permission changes for one-off scripts and background commands',async()=>{
  const {run,calls}=fixture()
  const extra={workdir:'src',sandbox_permissions:'workspace-write',justification:'Run authorized check'}
  await assert.rejects(run(example,{...extra,run_in_background:true}),{code:'INVALID_ARGUMENT'})
  assert.equal(calls.length,0)
  const out=await run(undefined,{...extra,script_path:'Get-ChildItem; Write-Output demo.sh'})
  assert.equal(out.resolvedFrom,'script_path')
  assert.equal(calls.length,1)
  for(const key of Object.keys(extra))assert.equal(calls[0].args[key],extra[key])
  assert.match(shellTool.description,/Bash.*PowerShell.*pwsh/)
})

test('Bash cleanup is local and preserves complete overlays and unrelated variables',t=>{
  const bash=findBash()
  if(!bash) return t.skip('Bash not installed')
  const before=process.env.GIT_CONFIG_COUNT
  try {
    delete process.env.GIT_CONFIG_COUNT
    assert.equal(gitGuard(),'')
    process.env.GIT_CONFIG_COUNT='1'
    const env={...process.env,GIT_CONFIG_KEY_0:'lean.probe',GIT_CONFIG_VALUE_0:'ok',GIT_CONFIG_VALUE_NOTE:'keep'}
    const invoke=command=>spawnSync(bash,['--noprofile','--norc','-c',gitGuard()+command],{
      env,encoding:'utf8',windowsHide:true,timeout:5000
    })
    const intact=invoke('git config --get lean.probe')
    assert.equal(intact.status,0)
    assert.equal(intact.stdout.trim(),'ok')
    delete env.GIT_CONFIG_KEY_0
    const fixed=invoke('test -z "${GIT_CONFIG_COUNT+x}" && test -z "${GIT_CONFIG_VALUE_0+x}" && test "$GIT_CONFIG_VALUE_NOTE" = keep')
    assert.equal(fixed.status,0)
    assert.equal(env.GIT_CONFIG_VALUE_0,'ok')
  } finally {
    if(before===undefined)delete process.env.GIT_CONFIG_COUNT
    else process.env.GIT_CONFIG_COUNT=before
  }
})
