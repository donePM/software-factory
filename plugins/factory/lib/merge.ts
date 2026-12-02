import { followState } from './assignee.ts'
import { loadConfig } from './config.ts'
import { type CleanupReport, cleanupJob, closeTicket, finishMerged } from './cleanup.ts'
import { FactoryError, must } from './exec.ts'
import { gateJob } from './gatejob.ts'
import { intakeComment, jobAdvance, jobSync, reviewedOf, verifyJob } from './job.ts'
import { branchName, writeJob } from './jobfile.ts'
import { stateOf } from './labels.ts'
import { findMarked } from './markers.ts'
import { atRoundLimit, causeOf } from './status.ts'
import { trackerLogins, type Tracker } from './tracker.ts'
import type { Ctx, PrState, State, Ticket } from './types.ts'

const HEAD_READS = 10
const HEAD_READ_DELAY_MS = 1000
const CLOSES = /^Closes #([1-9][0-9]*)\s*$/m

const noPair = (n: number, why: string): FactoryError =>
  new FactoryError('no-pair', `#${n} ${why}`, 'Pass the number of a factory issue that has a PR, or of its factory PR.')

// An issue n needs a PR on factory/<n>. A PR needs `factory:pr`, a "Closes #<i>" line and the head factory/<i>.
export async function resolvePair(_ctx: Ctx, t: Tracker, n: number): Promise<{ issue: number; pr: PrState }> {
  const ticket = await t.get(n)
  if (ticket.labels.includes('factory:pr')) {
    const issue = Number(CLOSES.exec(ticket.body)?.[1])
    if (!Number.isInteger(issue)) throw noPair(n, 'has no "Closes #<issue>" line')
    const pr = await t.prState(n)
    if (pr.headRefName !== branchName(issue)) throw noPair(n, `is on ${pr.headRefName}, not ${branchName(issue)}`)
    return { issue, pr }
  }
  const state = stateOf(ticket.labels)
  if (state === null || state === 'conflict') throw noPair(n, 'has no single factory status label')
  const pr = await t.findPr(branchName(n))
  if (pr === null) throw noPair(n, `has no PR on ${branchName(n)}`)
  if (pr.headRefName !== branchName(n)) throw noPair(n, `has a PR on ${pr.headRefName}, not ${branchName(n)}`)
  return { issue: n, pr }
}

// The approval names the reviewed commit: a later round needs a new approval.
const approvalBody = (login: string, sha: string): string => `Approved by @${login} for merge. Reviewed commit: ${sha}.`

const REVIEW_FIX = 'Commits came after the reviews, or no review ran. The job must go back to build for a new review.'
const notReviewed = (why: string, fix = REVIEW_FIX): FactoryError => new FactoryError('not-reviewed', why, fix)

// At the round limit, build refuses a new round. So the fix names the step that works.
const reviewFix = async (t: Tracker, ticket: Ticket): Promise<string> => atRoundLimit(causeOf(ticket.comments, await trackerLogins(t)))
  ? `The job reached the round limit. Increase maxRounds in .factory/config.json. Then run /factory:run ${ticket.number}.`
  : REVIEW_FIX

// GitHub does not allow a review on your own PR, so the approval then becomes a marker comment.
async function record(t: Tracker, issue: number, pr: PrState, sha: string): Promise<'review' | 'comment'> {
  const login = await t.login()
  const body = approvalBody(login, sha)
  if (pr.author !== login) await t.approvePr(pr.number, body)
  // The comment also shows the approval in issue.md, because a PR review is not an issue comment.
  await t.upsertComment(issue, 'approval', body)
  return pr.author === login ? 'comment' : 'review'
}

// HEAD must be the reviewed commit, or a chain of sync merges on top of it that earlier merge runs made.
// Each sync merges the commit under it (first parent) and a base commit, with the tree that git makes from the two.
async function checkReviewed(ctx: Ctx, wt: string, reviewed: string | null, origin: string, fix = REVIEW_FIX): Promise<string> {
  if (reviewed === null) throw notReviewed('the job has no reviewed commit', fix)
  const head = await must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  for (let c = head; c !== reviewed;) {
    const [, first, second, ...rest] = (await must(ctx, ['git', '-C', wt, 'rev-list', '--parents', '-n', '1', c])).split(/\s+/)
    const clean = first !== undefined && second !== undefined && rest.length === 0
      && (await ctx.run(['git', '-C', wt, 'merge-base', '--is-ancestor', second, origin])).exitCode === 0
      && await sameTree(ctx, wt, c, first, second)
    if (!clean) throw notReviewed(`HEAD ${head} is not the reviewed commit ${reviewed}`, fix)
    c = first
  }
  return reviewed
}

async function sameTree(ctx: Ctx, wt: string, commit: string, a: string, b: string): Promise<boolean> {
  const made = await ctx.run(['git', '-C', wt, 'merge-tree', '--write-tree', a, b])
  if (made.exitCode !== 0) return false // a conflict: the factory never commits one
  return made.stdout.split('\n', 1)[0]?.trim() === (await must(ctx, ['git', '-C', wt, 'rev-parse', `${commit}^{tree}`]))
}

// Merges origin/<base> into the worktree. It undoes a conflict and returns false.
async function syncBase(ctx: Ctx, wt: string, issue: number, base: string): Promise<boolean> {
  const origin = `origin/${base}`
  const sync = await ctx.run(['git', '-C', wt, 'merge', '--no-edit', '-m', `chore(factory): sync with ${base}`, '-m', `Refs: #${issue}`, origin])
  if (sync.exitCode === 0) return true
  // Only a stopped merge leaves MERGE_HEAD. Other failures (lock, disk, bad ref) are no conflict.
  const conflict = (await ctx.run(['git', '-C', wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0
  if (!conflict) {
    throw new FactoryError('sync-failed', `git merge ${origin} failed in ${wt}: ${(sync.stderr || sync.stdout).trim()}`, 'Fix the git problem in the worktree. Then merge again. The label did not change.')
  }
  await ctx.run(['git', '-C', wt, 'merge', '--abort'])
  return false
}

// After a sync conflict: a new build round with sync.md, so the builder merges the base branch.
// A fastlane job has round 0 and no spec: it stops at needs-human, and /factory:run takes it to spec (#286).
async function toBuild(ctx: Ctx, t: Tracker, issue: number, from: State, round: number, origin: string, branch: string) {
  if (round === 0) {
    const reason = `${conflictReason(origin, branch)} ${fastlaneStop(issue)}`
    return jobAdvance(ctx, t, { issue, to: 'needs-human', from, reason })
  }
  // jobAdvance counts the round, applies the round limit, and sets the label and the assignees.
  const next = await jobAdvance(ctx, t, { issue, to: 'build', from })
  if (next.state !== 'build') return next
  const reason = conflictReason(origin, branch)
  await ctx.fs.write(`${next.roundDir}/sync.md`, `Merge ${origin} into ${branch}: the merge has a conflict. Resolve the conflict.\n`)
  await t.comment(issue, `The sync with the base branch has a conflict: ${reason} Round ${next.round} starts. The builder merges ${origin}. Then the reviews run again.`)
  return next
}

const conflictReason = (origin: string, branch: string): string => `merging ${origin} into ${branch} has a conflict.`
const fastlaneStop = (issue: number): string => `A fastlane job has no build round. Run /factory:run ${issue}. The job goes to the regular process.`

export type Sync = { issue: number; outcome: 'synced' } | { issue: number; outcome: 'conflict'; state: State } | { issue: number; outcome: 'failed'; error: string }
  | { outcome: 'backlog-failed'; error: string }

const message = (e: unknown): string => e instanceof Error ? e.message : String(e)

// Only approved jobs: no agent and no human uses their worktrees. An error in one job does not stop the next.
// shortcut: no gate after a sync, the gate runs at the merge of each job. Upgrade when a red gate at merge time is common.
async function syncOthers(ctx: Ctx, t: Tracker, merged: number, base: string): Promise<Sync[]> {
  let backlog: Ticket[]
  try {
    backlog = await t.backlog()
  } catch (e) {
    return [{ outcome: 'backlog-failed', error: message(e) }]
  }
  const syncs: Sync[] = []
  for (const other of backlog) {
    const m = other.number
    if (m === merged || stateOf(other.labels) !== 'approved') continue
    try {
      if ((await t.findPr(branchName(m)))?.state !== 'OPEN') continue
      const { job } = await jobSync(ctx, t, m)
      await verifyJob(ctx, t, await t.get(m), job)
      await must(ctx, ['git', '-C', job.worktree, 'fetch', 'origin', base])
      await checkReviewed(ctx, job.worktree, job.reviewed, `origin/${base}`)
      if (await syncBase(ctx, job.worktree, m, base)) {
        await must(ctx, ['git', '-C', job.worktree, 'push', 'origin', `HEAD:refs/heads/${branchName(m)}`])
        syncs.push({ issue: m, outcome: 'synced' })
      } else {
        syncs.push({ issue: m, outcome: 'conflict', state: (await toBuild(ctx, t, m, 'approved', job.round, `origin/${base}`, job.branch)).state })
      }
    } catch (e) {
      syncs.push({ issue: m, outcome: 'failed', error: message(e) })
    }
  }
  return syncs
}

// Approval and merge apply only after the reviews: the job is approved, or a human must decide.
async function finishedState(t: Tracker, issue: number, what: string): Promise<{ ticket: Ticket; state: 'approved' | 'needs-human' }> {
  const ticket = await t.get(issue)
  const state = stateOf(ticket.labels)
  if (state !== 'approved' && state !== 'needs-human') {
    throw new FactoryError('bad-state', `#${issue} is ${state ?? 'in the backlog'}, ${what} needs approved or needs-human`, 'Let the reviews finish first.')
  }
  return { ticket, state }
}

export async function approve(ctx: Ctx, t: Tracker, n: number): Promise<{ issue: number; pr: number; how: 'review' | 'comment' }> {
  const { issue, pr } = await resolvePair(ctx, t, n)
  const { ticket } = await finishedState(t, issue, 'approve')
  const reviewed = reviewedOf(ticket, await trackerLogins(t))
  if (reviewed === null) throw notReviewed('the job has no reviewed commit', await reviewFix(t, ticket))
  return { issue, pr: pr.number, how: await record(t, issue, pr, reviewed) }
}

export type MergeResult = { issue: number; pr: number; head: string; mergeCommit: string | null; alreadyMerged: boolean; cleanup: CleanupReport; syncs: Sync[]; state: ReturnType<typeof stateOf> }

export async function merge(ctx: Ctx, t: Tracker, n: number): Promise<MergeResult> {
  const { issue, pr: found } = await resolvePair(ctx, t, n)
  // A human merged the PR on GitHub: only the housekeeping is left.
  if (found.state === 'MERGED') {
    const cleanup = await finishMerged(ctx, t, await t.get(issue), found.number)
    const state = stateOf((await t.get(issue)).labels)
    return { issue, pr: found.number, head: found.headRefOid, mergeCommit: found.mergeCommit, alreadyMerged: true, cleanup, syncs: [], state }
  }
  const cfg = await loadConfig(ctx)
  const base = cfg.baseBranch
  const origin = `origin/${base}`
  const { ticket, state } = await finishedState(t, issue, 'merge')
  if (found.state !== 'OPEN') throw new FactoryError('bad-state', `PR #${found.number} is ${found.state}`, 'Only an open PR can merge.')

  let { job } = await jobSync(ctx, t, issue)
  await verifyJob(ctx, t, ticket, job)
  if (job.pr !== found.number) throw new FactoryError('bad-pr', `job.md names PR ${job.pr}, not #${found.number}`, 'Run job_sync after you remove job.md.')
  const wt = job.worktree

  await must(ctx, ['git', '-C', wt, 'fetch', 'origin', base])
  const reviewed = await checkReviewed(ctx, wt, job.reviewed, origin, await reviewFix(t, ticket))
  if (!(await syncBase(ctx, wt, issue, base))) {
    // A merge start approves the reviewed commit. The approval comment carries it over the sync round,
    // so the approver of that round does not ask an answered escalation again.
    await record(t, issue, found, reviewed)
    const reason = conflictReason(origin, job.branch)
    const next = await toBuild(ctx, t, issue, state, job.round, origin, job.branch)
    if (job.round === 0) {
      throw new FactoryError('sync-conflict-stop', reason, `The factory undid the merge. The job is needs-human: a fastlane job has no build round. Run /factory:run ${issue}. The job goes to the regular process.`)
    }
    if (next.state !== 'build') {
      throw new FactoryError('sync-conflict-limit', `${reason} ${next.note ?? ''}`.trim(), `The job is needs-human at the round limit. Increase maxRounds in .factory/config.json. Then run /factory:run ${issue}.`)
    }
    throw new FactoryError('sync-conflict', reason, `The factory undid the merge and started round ${next.round}. Follow pipeline.md as /factory:run ${issue}. The builder merges ${origin}. Then the reviews run again.`)
  }

  const head = async (): Promise<string> => must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  const sha = await head()
  // The gate and later checks compare against the base the branch now has.
  job = { ...job, base: await must(ctx, ['git', '-C', wt, 'merge-base', 'HEAD', origin]) }
  await writeJob(ctx, job)
  const intake = await ctx.fs.read(`${job.jobDir}/intake.md`)
  await t.upsertComment(issue, 'intake', intakeComment(job, intake))

  const gate = await gateJob(ctx, issue, 'merge')
  if (gate.verdict !== 'PASS') throw new FactoryError('gate-failed', gate.report, `Fix the failures. Then merge again. See ${job.jobDir}/merge/checks.md.`)
  if ((await head()) !== sha) throw new FactoryError('gate-not-green', 'HEAD moved during the gate', 'Merge again.')
  await must(ctx, ['git', '-C', wt, 'push', 'origin', `${sha}:refs/heads/${job.branch}`])

  // GitHub shows the pushed head with a delay. Only the old head may cause a new read.
  let pr = await t.prState(found.number)
  for (let read = 1; read < HEAD_READS && pr.headRefName === job.branch && pr.headRefOid === found.headRefOid && pr.headRefOid !== sha; read++) {
    await ctx.sleep(HEAD_READ_DELAY_MS)
    pr = await t.prState(found.number)
  }
  if (pr.headRefName !== job.branch || pr.headRefOid !== sha) {
    throw new FactoryError('head-mismatch', `PR #${pr.number} head is ${pr.headRefOid} on ${pr.headRefName}, not ${sha} on ${job.branch}`, 'Merge again.')
  }
  const marker = findMarked((await t.get(issue)).comments, 'approval', await trackerLogins(t))
  const recorded = marker?.body.includes(`Reviewed commit: ${reviewed}.`) === true || await t.prApproved(pr.number, sha)
  if (!recorded) await record(t, issue, pr, reviewed)

  // GitHub does not merge a draft.
  if (pr.isDraft) {
    await t.prReady(pr.number).catch((e: unknown) => {
      throw new FactoryError('draft-pr', `PR #${pr.number} is a draft and did not leave draft: ${e instanceof Error ? e.message : String(e)}`,
        'Click "Ready for review" on the PR. Then merge again.')
    })
  }
  await t.merge(pr.number, `${pr.title} (#${pr.number})`, sha)
  const after = await t.prState(pr.number)
  if (after.state !== 'MERGED') {
    throw new FactoryError('merge-failed', `PR #${pr.number} is not merged`, 'Check the PR on GitHub. Then merge again.')
  }
  // With a wiki target the documenter runs next, so the issue stays open and the job keeps its files.
  const next = cfg.docs?.target === 'wiki' ? 'docs' : 'done'
  await t.setState(issue, next, next === 'docs' ? { prMerged: true } : {})
  await followState(t, [issue, pr.number], next)
  const done = await t.get(issue)
  if (next === 'done') await closeTicket(t, done, 'done', pr.number)
  // shortcut: no retry when GitHub gives no merge commit, upgrade when a real run shows null.
  const cleanup = next === 'done' ? await cleanupJob(ctx, t, issue, 'done') : { removed: [], kept: [] }
  return { issue, pr: pr.number, head: sha, mergeCommit: after.mergeCommit, alreadyMerged: false, cleanup, syncs: await syncOthers(ctx, t, issue, base), state: stateOf(done.labels) }
}
