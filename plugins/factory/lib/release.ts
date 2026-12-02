import { typeOf } from './conventional.ts'
import { FactoryError, must } from './exec.ts'
import type { Ctx } from './types.ts'

export type MergedPr = { title: string; labels: string[] }
export type ReleasePr = { number: number; title: string; type: string }
export type ReleaseResult = { last: string | null; version: string; prs: ReleasePr[]; url?: string }

const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/

const parse = (tag: string): [number, number, number] | null => {
  const m = SEMVER.exec(tag)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

// The type labels of conventional.yml come first. A PR without them gives its type from the title.
function kindOf(pr: MergedPr): { type: string; breaking: boolean } {
  const label = pr.labels.find(l => l.startsWith('type:') && l !== 'type:breaking')
  const title = typeOf(pr.title)
  if (label === undefined) return title ?? { type: '', breaking: false }
  return { type: label.slice('type:'.length), breaking: pr.labels.includes('type:breaking') }
}

// feat gives minor, fix gives patch, breaking gives major (minor before 1.0.0). Other types give null.
export function nextVersion(last: string | null, prs: MergedPr[]): string | null {
  const kinds = prs.map(kindOf)
  const [major, minor, patch] = (last === null ? null : parse(last)) ?? [0, 0, 0]
  if (kinds.some(k => k.breaking)) return major === 0 ? `v0.${minor + 1}.0` : `v${major + 1}.0.0`
  if (kinds.some(k => k.type === 'feat')) return `v${major}.${minor + 1}.0`
  if (kinds.some(k => k.type === 'fix')) return `v${major}.${minor}.${patch + 1}`
  return null
}

const lines = <T>(text: string): T[] => text.split('\n').filter(l => l.trim() !== '').map(l => JSON.parse(l) as T)

const newer = (a: [number, number, number], b: [number, number, number]): boolean =>
  a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]

// The highest vX.Y.Z tag, or null when the repo has none.
async function lastTag(ctx: Ctx, repo: string): Promise<{ name: string; sha: string } | null> {
  const tags = lines<{ name: string; commit: { sha: string } }>(await must(ctx, ['gh', 'api', `repos/${repo}/tags?per_page=100`, '--paginate', '--jq', '.[]']))
  let best: { name: string; sha: string; v: [number, number, number] } | null = null
  for (const t of tags) {
    const v = parse(t.name)
    if (v !== null && (best === null || newer(v, best.v))) best = { name: t.name, sha: t.commit.sha, v }
  }
  return best === null ? null : { name: best.name, sha: best.sha }
}

// Reads the PRs merged into base since the last tag and proposes the next version. apply creates a draft release; a person publishes it.
// shortcut: the commit date of the tag stands for the release time, and the search gives at most 1000 PRs; upgrade when a release misses a PR.
export async function release(ctx: Ctx, repo: string, base: string, apply: boolean): Promise<ReleaseResult> {
  const tag = await lastTag(ctx, repo)
  const since = tag === null ? '' : ` merged:>${await must(ctx, ['gh', 'api', `repos/${repo}/commits/${tag.sha}`, '--jq', '.commit.committer.date'])}`
  const rows = lines<{ number: number; title: string; labels: { name: string }[] }>(await must(ctx, [
    'gh', 'api', '-X', 'GET', 'search/issues', '-f', `q=repo:${repo} is:pr is:merged base:${base}${since}`, '-f', 'per_page=100', '--paginate', '--jq', '.items[]',
  ]))
  const merged = rows.map(r => ({ number: r.number, title: r.title, labels: r.labels.map(l => l.name) }))
  const last = tag?.name ?? null
  const version = nextVersion(last, merged)
  if (version === null) {
    throw new FactoryError('nothing-to-release', `no feat, fix or breaking PR was merged since ${last ?? 'the start'}`, 'Merge a feat or fix PR first. Then call the tool again.')
  }
  const prs = merged.map(p => ({ number: p.number, title: p.title, type: kindOf(p).type }))
  if (!apply) return { last, version, prs }
  const body = { tag_name: version, target_commitish: base, name: version, draft: true, generate_release_notes: true }
  const url = await must(ctx, ['gh', 'api', '-X', 'POST', `repos/${repo}/releases`, '--input', '-', '--jq', '.html_url'], { stdin: JSON.stringify(body) })
  return { last, version, prs, url }
}
