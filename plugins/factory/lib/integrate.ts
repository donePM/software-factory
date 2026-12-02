import { must } from './exec.ts'
import type { Ctx } from './types.ts'

// A stopped sync merge has one of three levels (#294):
// mechanical: the merge tool resolves it with no review.
// small: the integrator resolves it, and a reviewer checks only the resolution.
// large: the job goes back to build.
export type Level = 'mechanical' | 'small' | 'large'
export type Plan = { level: Level; files: string[]; union: Record<string, string>; generated: string[] }

// The limits of a small conflict. shortcut: fixed limits, upgrade to config keys when a repo needs other limits.
export const SMALL_FILES = 3
export const SMALL_LINES = 60

type Hunk = { ours: string[]; base: string[]; theirs: string[] }
type Part = string | Hunk

const MARKER = /^(<{7}|\|{7}|={7}|>{7})( |$)/

// Splits a file with diff3 conflict markers into lines and hunks. Null when the markers are broken.
export function parseConflict(text: string): Part[] | null {
  const parts: Part[] = []
  let hunk: Hunk | null = null
  let side: keyof Hunk = 'ours'
  for (const line of text.split('\n')) {
    if (hunk === null) {
      if (/^<{7}( |$)/.test(line)) {
        hunk = { ours: [], base: [], theirs: [] }
        side = 'ours'
      } else if (MARKER.test(line)) return null
      else parts.push(line)
      continue
    }
    if (side === 'ours' && /^\|{7}( |$)/.test(line)) side = 'base'
    else if (side === 'base' && line === '=======') side = 'theirs'
    else if (side === 'theirs' && /^>{7}( |$)/.test(line)) {
      parts.push(hunk)
      hunk = null
    } else if (MARKER.test(line)) return null
    else hunk[side].push(line)
  }
  return hunk === null ? parts : null
}

const hunks = (parts: Part[]): Hunk[] => parts.filter((p): p is Hunk => typeof p !== 'string')

export function conflictLines(parts: Part[]): number {
  return hunks(parts).reduce((n, h) => n + h.ours.length + h.base.length + h.theirs.length, 0)
}

// Both sides only add lines: keep both, ours first. Null when a hunk changes base lines, or the file has no hunk.
export function union(parts: Part[]): string | null {
  const all = hunks(parts)
  if (all.length === 0 || all.some(h => h.base.length > 0)) return null
  return parts.flatMap(p => typeof p === 'string' ? [p] : [...p.ours, ...p.theirs]).join('\n')
}

const LARGE = (files: string[]): Plan => ({ level: 'large', files, union: {}, generated: [] })

// Reads the stopped merge in the worktree. regenerate maps a generated file to the command that writes it.
export async function planConflict(ctx: Ctx, wt: string, regenerate: Record<string, string>): Promise<Plan> {
  const files = (await must(ctx, ['git', '-C', wt, 'diff', '--name-only', '--diff-filter=U'])).split('\n').map(f => f.trim()).filter(f => f !== '')
  if (files.length === 0) return LARGE(files)
  const merged: Record<string, string> = {}
  const generated: string[] = []
  let lines = 0
  let mechanical = true
  for (const f of files) {
    if (regenerate[f] !== undefined) {
      generated.push(f)
      continue
    }
    // Only a text conflict with base, ours and theirs (stages 1-3) can resolve. A delete or an add/add goes to build.
    const stages = (await must(ctx, ['git', '-C', wt, 'ls-files', '-u', '--', f])).split('\n').map(l => l.split(/\s+/)[2])
    if (!['1', '2', '3'].every(s => stages.includes(s))) return LARGE(files)
    await must(ctx, ['git', '-C', wt, 'checkout', '--conflict=diff3', '--', f])
    const parts = parseConflict(await ctx.fs.read(`${wt}/${f}`))
    if (parts === null || hunks(parts).length === 0) return LARGE(files)
    lines += conflictLines(parts)
    const u = union(parts)
    if (u === null) mechanical = false
    else merged[f] = u
  }
  const level = mechanical ? 'mechanical' : files.length <= SMALL_FILES && lines <= SMALL_LINES ? 'small' : 'large'
  return { level, files, union: merged, generated }
}

// Writes the mechanical resolution and commits the merge. False when a generator fails: the caller aborts the merge.
export async function resolveMechanical(ctx: Ctx, wt: string, plan: Plan, regenerate: Record<string, string>, message: string[]): Promise<boolean> {
  for (const [f, text] of Object.entries(plan.union)) {
    await ctx.fs.write(`${wt}/${f}`, text)
    await must(ctx, ['git', '-C', wt, 'add', '--', f])
  }
  // The generators run after the other files resolved, because they read them.
  for (const f of plan.generated) {
    if ((await ctx.run(['sh', '-c', regenerate[f]!], { cwd: wt })).exitCode !== 0) return false
    await must(ctx, ['git', '-C', wt, 'add', '--', f])
  }
  await must(ctx, ['git', '-C', wt, 'commit', ...message])
  return true
}
