import { removeWorktree } from './cleanup.ts'
import { loadConfig } from './config.ts'
import { TRUSTED_BOTS } from './config-schema.ts'
import { FactoryError, must, rmrf } from './exec.ts'
import { renderIssue } from './issue-file.ts'
import { inert } from './job.ts'
import { fieldOf, parseRoute, renderJob } from './jobfile.ts'
import { parseReview } from './review.ts'
import { reviewFile, route } from './route.ts'
import { trackerLogins, type Tracker } from './tracker.ts'
import type { Ctx, Model, Reviewer } from './types.ts'

// /factory:review <pr>: the routed reviewers check a PR from someone else. The factory builds, pushes, and merges nothing.
export const reviewDir = (root: string, pr: number): string => `${root}/.factory/reviews/${pr}`
const MODE = '- Mode: pr-review'

export type ReviewStart = { pr: number; jobDir: string; roundDir: string; worktree: string; reviewers: { reviewer: Reviewer; model: Model }[] }

export async function reviewStart(ctx: Ctx, t: Tracker, pr: number): Promise<ReviewStart> {
  const ticket = await t.get(pr)
  if (ticket.kind !== 'pr' || ticket.state !== 'open') {
    throw new FactoryError('not-pr', `#${pr} is not an open pull request`, 'Give the number of an open pull request.')
  }
  const info = await t.prInfo(pr)
  if (info.headRef.startsWith('factory/')) {
    throw new FactoryError('factory-pr', `#${pr} is a pull request of the factory`, 'The factory reviews its own PRs in each round. Use /factory:run for its issue.')
  }
  const cfg = await loadConfig(ctx)
  const dir = reviewDir(ctx.root, pr)
  const wt = `${dir}/worktree`
  // A new review starts fresh: an old folder holds only the files of an earlier review.
  const old = { removed: [] as string[], kept: [] as ReviewPost['kept'] }
  if (!(await removeWorktree(ctx, wt, old))) {
    throw new FactoryError('review-kept', `${wt} has changes and stays`, old.kept[0]?.command ?? `git -C ${wt} status`)
  }
  await rmrf(ctx, dir)
  const ref = `origin/pr/${pr}`
  await must(ctx, ['git', 'fetch', 'origin', cfg.baseBranch])
  await must(ctx, ['git', 'fetch', 'origin', `+pull/${pr}/head:refs/remotes/${ref}`])
  const base = await must(ctx, ['git', 'merge-base', `origin/${cfg.baseBranch}`, ref])
  // Detached: no local branch, so nothing can push to the PR branch.
  await must(ctx, ['git', 'worktree', 'add', '--detach', wt, ref])
  // A PR from someone else has no intake: it gets the reviewers of a high-risk job.
  // shortcut: a fixed risk, upgrade when small PRs need fewer reviewers.
  const r = route({ decision: 'ACCEPT', risk: 'high', surfaces: ['none'], lane: 'regular' }, cfg)
  const job = renderJob({
    issue: pr, title: ticket.title.replace(/\s+/g, ' ').trim(), jobDir: dir, worktree: wt, branch: info.headRef, base, baseBranch: cfg.baseBranch,
    pr, round: 1, specUpdated: null, reviewed: null, route: r, language: cfg.language ?? 'English',
  })
  await ctx.fs.write(`${dir}/job.md`, `${job}\n## Mode\n${MODE}\n`)
  const run = !info.fork ? 'yes' : (cfg.trustedBots ?? TRUSTED_BOTS).includes(info.author) ? 'yes (trusted bot)' : 'no'
  await ctx.fs.write(`${dir}/issue.md`, renderIssue(ticket, await trackerLogins(t), { info, run }))
  const reviewers = (Object.entries(r) as [Reviewer, Model][]).map(([reviewer, model]) => ({ reviewer, model }))
  return { pr, jobDir: dir, roundDir: `${dir}/round-1`, worktree: wt, reviewers }
}

export type ReviewPost = { pr: number; verdict: 'PASS' | 'CHANGES'; removed: string[]; kept: { path: string; reason: string; command: string }[] }

export async function reviewPost(ctx: Ctx, t: Tracker, pr: number): Promise<ReviewPost> {
  const dir = reviewDir(ctx.root, pr)
  const job = await ctx.fs.read(`${dir}/job.md`).catch(() => null)
  const r = job === null ? null : parseRoute(job)
  if (job === null || fieldOf(job, 'Mode') !== 'pr-review' || r === null || Object.keys(r).length === 0) {
    throw new FactoryError('no-review', `${dir} holds no PR review`, `Run /factory:review ${pr} first.`)
  }
  const reviewers = Object.keys(r) as Reviewer[]
  const texts = await Promise.all(reviewers.map(x => ctx.fs.read(`${dir}/round-1/${reviewFile(x)}`).catch(() => null)))
  const missing = reviewers.filter((_, i) => texts[i] === null)
  if (missing.length > 0) {
    throw new FactoryError('reviews-missing', `These review files are missing: ${missing.join(', ')}.`, 'Wait for every routed reviewer to finish.')
  }
  const lines = [`Factory review of PR #${pr}. The factory changed nothing on the branch.`, '']
  let verdict: 'PASS' | 'CHANGES' = 'PASS'
  reviewers.forEach((x, i) => {
    const p = parseReview(texts[i]!)
    if (p.verdict === 'CHANGES') verdict = 'CHANGES'
    lines.push(`- ${x}: ${p.verdict}`)
    for (const f of p.findings) lines.push(`  - [${f.severity}] ${inert(f.text)}`)
  })
  // One marker comment: a second review of the same PR updates it.
  await t.upsertComment(pr, 'review', `${lines.join('\n')}\n`)
  const report = { removed: [] as string[], kept: [] as ReviewPost['kept'] }
  if (await removeWorktree(ctx, `${dir}/worktree`, report)) {
    await rmrf(ctx, dir)
    report.removed.push(dir)
  }
  return { pr, verdict, ...report }
}
