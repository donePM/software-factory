import { FactoryError } from './exec.ts'
import type { Ctx } from './types.ts'

const START = '<!-- factory:asvs:start -->'
const END = '<!-- factory:asvs:end -->'

// The table of the "## Checklist" section of security.md: the lines that start with "|".
function checklist(text: string): string[] {
  if (text.split('\n')[0] !== 'STATUS: DONE') throw new FactoryError('bad-input', 'security.md does not start with STATUS: DONE', 'Run /factory:audit security again.')
  const lines = text.split('\n')
  const at = lines.indexOf('## Checklist')
  const rest = at < 0 ? [] : lines.slice(at + 1)
  const end = rest.findIndex(l => l.startsWith('## '))
  const rows = (end < 0 ? rest : rest.slice(0, end)).filter(l => l.startsWith('|'))
  if (rows.length < 3) throw new FactoryError('bad-input', 'security.md has no checklist table under "## Checklist"', 'Run /factory:audit security again.')
  return rows
}

// Writes the checklist of .factory/audit/security.md into SECURITY.md between the markers. Text outside the markers stays.
export async function securityMd(ctx: Ctx): Promise<{ path: string; created: boolean; rows: number }> {
  const source = `${ctx.root}/.factory/audit/security.md`
  if (!(await ctx.fs.exists(source))) throw new FactoryError('no-checklist', `${source} is missing`, 'Run /factory:audit security first.')
  const rows = checklist(await ctx.fs.read(source))
  const block = `${START}\n## ASVS checklist\n\n${rows.join('\n')}\n${END}`
  const path = `${ctx.root}/SECURITY.md`
  const created = !(await ctx.fs.exists(path))
  const old = created ? '# Security policy\n' : await ctx.fs.read(path)
  const start = old.indexOf(START)
  const end = old.indexOf(END)
  let next: string
  if (start < 0 && end < 0) next = `${old.trimEnd()}\n\n${block}\n`
  else if (start >= 0 && end > start && old.indexOf(START, start + 1) < 0) next = old.slice(0, start) + block + old.slice(end + END.length)
  else throw new FactoryError('bad-markers', `${path} has broken ${START} and ${END} markers`, 'Keep one start marker before one end marker, or remove both.')
  await ctx.fs.write(path, next)
  return { path, created, rows: rows.length - 2 }
}
