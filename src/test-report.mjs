// Accept only flat Node spec output. Keep the reporter's counts and failure
// messages verbatim, stripping duplicate labels, stack frames and boilerplate.
const totals = /^ℹ tests (\d+)\nℹ suites 0\nℹ pass (\d+)\nℹ fail (\d+)\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms \d+(?:\.\d+)?$/
const frame = /^ {6,}at .+:\d+:\d+\)?(?: \{)?$/
const detail = /^    (?:generatedMessage: (?:true|false),|code: 'ERR_ASSERTION',|diff: 'simple'|operator: '\w+',?)$/

export function summarizeTestReport(stdout) {
  if (typeof stdout !== 'string' || stdout.length<=8000 || stdout.length>2_000_000 ||
      !stdout.endsWith('\n') || !stdout.isWellFormed()) return
  const text = stdout.replaceAll('\r\n','\n').slice(0,-1)
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]|\b(?:warning|warn|fatal)\b/i.test(text)) return
  const [head, ...blocks] = text.split('\n\ntest at ')
  if (!blocks.length || blocks.length>100 || !head.endsWith('\n\n✖ failing tests:')) return
  const labels = head.split('\n')
  labels.splice(-2)
  const stats = labels.splice(-8)
  const counts = totals.exec(stats.join('\n'))
  if (!counts || stats.some(line=>line.length>2000)) return
  const [,total,pass,fail] = counts.map(Number)
  if (total!==labels.length || pass+fail!==total || fail!==blocks.length ||
      labels.some(l=>l.length>2000 || !/^[✖✔] .+ \(\d+(\.\d+)?ms\)$/.test(l))) return
  const failed = labels.filter(l=>l.startsWith('✖'))
  if (failed.length!==fail) return
  const lines = [...stats, '', '✖ failing tests:']
  for (const [i,block] of blocks.entries()) {
    const [location,name,reason,...body] = block.split('\n')
    if (location.length+8>2000 || !/^.+:\d+:\d+$/.test(location) || name!==failed[i] ||
        !reason || reason.length>2000 || !/^  \w*Error(?: \[\w+\])?:/.test(reason) ||
        body.at(-1)!=='  }' || !body.some(l=>l.endsWith(' {') && frame.test(l))) return
    lines.push('test at '+location,name.replace(/ \([\d.]+ms\)$/,''),reason)
    for (const line of body) {
      if (line.length>2000 || !line.startsWith('  ')) return
      if (frame.test(line) || detail.test(line) || line==='  ' || line==='  }') continue
      lines.push(line)
    }
  }
  const summary = lines.join('\n')+'\n'
  if (summary.length<=6800 && summary.length<=stdout.length*0.8) return summary
}
