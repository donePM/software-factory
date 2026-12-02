import { followState } from './assignee.ts'
import { loadConfig } from './config.ts'
import { type CleanupReport, cleanupJob, closeTicket, finishMerged } from './cleanup.ts'
import { FactoryError, must } from './exec.ts'
import { gateJob } from './gatejob.ts'
import { planConflict, resolveMechanical } from './integrate.ts'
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
// Only the accepted commit, a conflict resolution with a passed review, can have another tree.
async function checkReviewed(ctx: Ctx, wt: string, reviewed: string | null, origin: string, fix = REVIEW_FIX, accepted: string | null = null): Promise<string> {
  if (reviewed === null) throw notReviewed('the job has no reviewed commit', fix)
  const head = await must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  for (let c = head; c !== reviewed;) {
    const [, first, second, ...rest] = (await must(ctx, ['git', '-C', wt, 'rev-list', '--parents', '-n', '1', c])).split(/\s+/)
    const clean = first !== undefined && second !== undefined && rest.length === 0
      && (await ctx.run(['git', '-C', wt, 'merge-base', '--is-ancestor', second, origin])).exitCode === 0
      && (c === accepted || await sameTree(ctx, wt, c, first, second))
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

type Synced = { outcome: 'synced' | 'conflict' } | { outcome: 'resolved' | 'small'; files: string[] }

// Merges origin/<base> into the worktree. With regenerate, it resolves a mechanical conflict and commits it.
// It undoes each other conflict: 'small' goes to the integrator, 'conflict' to build.
async function syncBase(ctx: Ctx, wt: string, issue: number, base: string, regenerate?: Record<string, string>): Promise<Synced> {
  const origin = `origin/${base}`
  const message = ['-m', `chore(factory): sync with ${base}`, '-m', `Refs: #${issue}`]
  const sync = await ctx.run(['git', '-C', wt, 'merge', '--no-edit', ...message, origin])
  if (sync.exitCode === 0) return { outcome: 'synced' }
  // Only a stopped merge leaves MERGE_HEAD. Other failures (lock, disk, bad ref) are no conflict.
  const conflict = (await ctx.run(['git', '-C', wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'])).exitCode === 0
  if (!conflict) {
    throw new FactoryError('sync-failed', `git merge ${origin} failed in ${wt}: ${(sync.stderr || sync.stdout).trim()}`, 'Fix the git problem in the worktree. Then merge again. The label did not change.')
  }
  const plan = regenerate === undefined ? null : await planConflict(ctx, wt, regenerate)
  if (plan?.level === 'mechanical' && await resolveMechanical(ctx, wt, plan, regenerate ?? {}, message)) return { outcome: 'resolved', files: plan.files }
  await ctx.run(['git', '-C', wt, 'merge', '--abort'])
  return plan?.level === 'small' ? { outcome: 'small', files: plan.files } : { outcome: 'conflict' }
}

const CONFLICT_FILES = ['conflict.md', 'resolution.md', 'review-resolution.md']
const HEAD_LINE = /^- Head: ([0-9a-f]{40})$/m
const COMMIT_LINE = /^Commit: ([0-9a-f]{40})$/m

async function readOr(ctx: Ctx, p: string): Promise<string | null> {
  return await ctx.fs.exists(p) ? ctx.fs.read(p) : null
}

// A level 2 conflict is pending when <jobDir>/merge/conflict.md exists. from is the head before the integrator.
// accepted is the integrator's merge commit, only when the resolution review passed and HEAD is that commit.
async function pendingResolution(ctx: Ctx, wt: string, dir: string, origin: string): Promise<{ from: string; accepted: string | null } | null> {
  const from = HEAD_LINE.exec(await readOr(ctx, `${dir}/merge/conflict.md`) ?? '')?.[1]
  if (from === undefined) return null
  const resolution = await readOr(ctx, `${dir}/merge/resolution.md`) ?? ''
  const review = await readOr(ctx, `${dir}/merge/review-resolution.md`) ?? ''
  const commit = COMMIT_LINE.exec(review)?.[1]
  if (!resolution.startsWith('STATUS: DONE') || !review.startsWith('VERDICT: PASS') || commit === undefined || COMMIT_LINE.exec(resolution)?.[1] !== commit) {
    return { from, accepted: null }
  }
  const head = await must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  const [, first, second, ...rest] = (await must(ctx, ['git', '-C', wt, 'rev-list', '--parents', '-n', '1', commit])).split(/\s+/).filter(x => x !== '')
  const ok = head === commit && first === from && second !== undefined && rest.length === 0
    && (await ctx.run(['git', '-C', wt, 'merge-base', '--is-ancestor', second, origin])).exitCode === 0
  return { from, accepted: ok ? commit : null }
}

const clearResolution = async (ctx: Ctx, dir: string): Promise<void> => {
  await ctx.run(['rm', '-f', ...CONFLICT_FILES.map(f => `${dir}/merge/${f}`)])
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

const renderConflict = (head: string, target: string, files: string[], regenerate: Record<string, string>): string => [
  '# Conflict', '',
  `- Head: ${head}`,
  `- Merge: ${target}`,
  ...files.map(f => `- File: ${f}`),
  ...files.filter(f => regenerate[f] !== undefined).map(f => `- Regenerate: ${f}: ${regenerate[f]}`),
  '',
].join('\n')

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
      // The integrator works in this worktree: the next merge of the job syncs it.
      if (await ctx.fs.exists(`${job.jobDir}/merge/conflict.md`)) continue
      await checkReviewed(ctx, job.worktree, job.reviewed, `origin/${base}`)
      // shortcut: no conflict resolution here, a later merge would not accept the commit. Upgrade when such conflicts are common.
      if ((await syncBase(ctx, job.worktree, m, base)).outcome === 'synced') {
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
  const fix = await reviewFix(t, ticket)
  // The conflict goes to build. A merge start approves the reviewed commit. The approval comment carries it
  // over the sync round, so the approver of that round does not ask an answered escalation again.
  const stop = async (reviewed: string, why = ''): Promise<never> => {
    await record(t, issue, found, reviewed)
    const reason = `${conflictReason(origin, job.branch)}${why}`
    const next = await toBuild(ctx, t, issue, state, job.round, origin, job.branch)
    if (job.round === 0) {
      throw new FactoryError('sync-conflict-stop', reason, `The factory undid the merge. The job is needs-human: a fastlane job has no build round. Run /factory:run ${issue}. The job goes to the regular process.`)
    }
    if (next.state !== 'build') {
      throw new FactoryError('sync-conflict-limit', `${reason} ${next.note ?? ''}`.trim(), `The job is needs-human at the round limit. Increase maxRounds in .factory/config.json. Then run /factory:run ${issue}.`)
    }
    throw new FactoryError('sync-conflict', reason, `The factory undid the merge and started round ${next.round}. Follow pipeline.md as /factory:run ${issue}. The builder merges ${origin}. Then the reviews run again.`)
  }

  const pending = await pendingResolution(ctx, wt, job.jobDir, origin)
  if (pending !== null && pending.accepted === null) {
    // The integrator gave up, or the review of its resolution did not pass: undo it.
    await must(ctx, ['git', '-C', wt, 'reset', '--hard', pending.from])
    await clearResolution(ctx, job.jobDir)
    await stop(await checkReviewed(ctx, wt, job.reviewed, origin, fix), ' The conflict resolution did not pass its review.')
  }
  const reviewed = await checkReviewed(ctx, wt, job.reviewed, origin, fix, pending?.accepted ?? null)
  if (pending !== null) await clearResolution(ctx, job.jobDir)
  const before = await must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  const synced = await syncBase(ctx, wt, issue, base, cfg.merge.regenerate ?? {})
  if (synced.outcome === 'conflict') await stop(reviewed)
  if (synced.outcome === 'small') {
    // Level 2: the state stays, so the approval of this merge start stays valid for the next merger.
    await record(t, issue, found, reviewed)
    const target = await must(ctx, ['git', '-C', wt, 'rev-parse', origin])
    await ctx.fs.write(`${job.jobDir}/merge/conflict.md`, renderConflict(before, target, synced.files, cfg.merge.regenerate ?? {}))
    await t.comment(issue, `The sync with the base branch has a small conflict in ${synced.files.join(', ')}. The integrator resolves it. A reviewer checks the resolution. Then the merge goes on.`)
    throw new FactoryError('sync-resolve', `${conflictReason(origin, job.branch)} The conflict is small: ${synced.files.join(', ')}.`,
      `The factory undid the merge. Start factory:integrator with ${job.jobDir}. Follow pipeline.md: the resolution review and the merger follow. The approval stays valid.`)
  }
  if (synced.outcome === 'resolved') {
    await t.comment(issue, `The factory resolved a mechanical conflict with the base branch in ${synced.files.join(', ')}.`)
  }
  // A resolution that the gate finds red goes to build. The merge commit of the resolution does not stay.
  const resolvedFrom = synced.outcome === 'resolved' ? before : pending?.from ?? null

  const head = async (): Promise<string> => must(ctx, ['git', '-C', wt, 'rev-parse', 'HEAD'])
  const sha = await head()
  // The gate and later checks compare against the base the branch now has.
  job = { ...job, base: await must(ctx, ['git', '-C', wt, 'merge-base', 'HEAD', origin]) }
  await writeJob(ctx, job)
  const intake = await ctx.fs.read(`${job.jobDir}/intake.md`)
  await t.upsertComment(issue, 'intake', intakeComment(job, intake))

  const gate = await gateJob(ctx, issue, 'merge')
  if (gate.verdict !== 'PASS' && resolvedFrom !== null) {
    await must(ctx, ['git', '-C', wt, 'reset', '--hard', resolvedFrom])
    await stop(reviewed, ` The gate is red on the conflict resolution. See ${job.jobDir}/merge/checks.md.`)
  }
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
