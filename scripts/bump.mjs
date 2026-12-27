import {readFileSync,writeFileSync} from 'node:fs'

export function nextVersion(current) {
  if (!/^\d\.\d\.\d$/.test(current) || current==='9.9.9') throw Error('Expected a three-digit release before 9.9.9')
  return String(Number(current.replaceAll('.',''))+1).padStart(3,'0').split('').join('.')
}

if (import.meta.main) {
  const manifest=new URL('../package.json',import.meta.url)
  const readme=new URL('../README.md',import.meta.url)
  const pkg=JSON.parse(readFileSync(manifest,'utf8'))
  const old=pkg.version, version=nextVersion(old)
  const doc=readFileSync(readme,'utf8').replaceAll('\r\n','\n')
  const install=doc.match(/## 安装\n[^]*?(?=\n## 日常使用)/)?.[0]
  if (!install?.includes('#v'+old)) throw Error('Check the install instructions before updating')
  writeFileSync(readme,doc.replace(install,install.replaceAll(old,version)))
  writeFileSync(manifest,JSON.stringify({...pkg,version},null,2)+'\n')
  console.log(old+' → '+version)
}
