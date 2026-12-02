import { type Config, loadConfig } from './config.ts'
import { checkMessage, typeOf } from './conventional.ts'
import { type CleanupReport, cleanupJob, closeTicket } from './cleanup.ts'
import { FactoryError, must, mkdirp, rmrf } from './exec.ts'
import { ISSUE_PAGE, parseDocs, type Page } from './docs.ts'
import { WIKI_GIT, WIKI_TIMEOUT_MS } from './doctor.ts'
import { countAttempts } from './gate.ts'
import { followState } from './assignee.ts'
import { gateJob, passedAt } from './gatejob.ts'
import { parseIntake } from './intake.ts'
import { parseDecision, parseReview } from './review.ts'
import { needsDesign, reviewFile, route } from './route.ts'
import type { AssetsResult } from './assets.ts'
import { uploadAssets } from './assets.ts'
import { choiceFile, DEFAULT_DESIGN_ROUNDS, designComment, designDirOf, designOf, replyOf, withChoice } from './design.ts'
import { type PrView, renderIssue } from './issue-file.ts'
import { isTicket, stateOf } from './labels.ts'
import { typesSource } from './stacks/claude-plugin.ts'
import { byFactory, findMarked, firstLine, ROUND_MARKER, stripMarker, type Logins } from './markers.ts'
import { STOP, stopOf } from './queue.ts'
import { TRUSTED_BOTS } from './config-schema.ts'
import {
  branchName, fieldOf, jobDir, lastSection, parseBase, parsePr, parseReviewed, parseRoute, parseSpecUpdated, readJob, renderRoute, worktreeDir, writeJob,
  type Job,
} from './jobfile.ts'
import { trackerLogins, type Tracker } from './tracker.ts'
import { assertTransition } from './transitions.ts'
import type { Ctx, Reviewer, State, Ticket } from './types.ts'

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

async function moveJob(t: Tracker, job: Job, to: State): Promise<void> {
  await t.setState(job.issue, to)
  await followState(t, job.pr === null ? [job.issue] : [job.issue, job.pr], to)
}

async function ok(ctx: Ctx, argv: string[]): Promise<boolean> {
  return (await ctx.run(argv)).exitCode === 0
}

// ls-remote --exit-code: 0 present, 2 absent, anything else is a failure (network, auth).
async function onOrigin(ctx: Ctx, branch: string): Promise<boolean> {
  const r = await ctx.run(['git', 'ls-remote', '--exit-code', '--heads', 'origin', branch])
  if (r.exitCode === 0) return true
  if (r.exitCode === 2) return false
  throw new FactoryError('command-failed', `git ls-remote failed: ${r.stderr.trim()}`, 'Check the network and the origin remote. Then run job_sync again.')
}

// Restore order: on origin, then a local branch, then a new branch from `start`.
async function ensureWorktree(ctx: Ctx, wt: string, branch: string, start: string): Promise<void> {
  if (await ctx.fs.exists(wt)) return
  if (await onOrigin(ctx, branch)) {
    await must(ctx, ['git', 'fetch', 'origin', branch])
    await must(ctx, ['git', 'worktree', 'add', wt, branch])
  } else if (await ok(ctx, ['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    await must(ctx, ['git', 'worktree', 'add', wt, branch])
  } else {
    await must(ctx, ['git', 'worktree', 'add', '-b', branch, wt, start])
  }
}

// The builder type-checks with the same engine types as the gate. A failed copy shows up in the gate.
async function copyTypes(ctx: Ctx, wt: string, cfg: Config): Promise<void> {
  for (const s of cfg.stacks) {
    if (s.id !== 'claude-plugin' || !(await ctx.fs.exists(s.path === '.' ? `${wt}/tsconfig.json` : `${wt}/${s.path}/tsconfig.json`))) continue
    await ctx.run(['sh', '-c', typesSource(s.path)], { cwd: wt })
  }
}

// A zero-width space breaks GitHub closing keywords and @mentions in agent text, so it closes and pings nothing.
const ZWSP = '\u200b'
export const inert = (text: string): string =>
  text
    .replace(/\b(c(?=lose[sd]?\b)|f(?=ix(?:e[sd])?\b)|r(?=esolve[sd]?\b))/gi, `$1${ZWSP}`)
    .replace(/@(?=[\w-])/g, `@${ZWSP}`)

// The spec-writer reads the other jobs to skip a part that one of them already builds.
// shortcut: a snapshot at the last job_create or job_sync, upgrade when specs of the same minute still overlap.
async function writeRunning(ctx: Ctx, n: number): Promise<void> {
  const root = `${ctx.root}/.factory/jobs`
  const ids = (await ctx.fs.list(root).catch(() => [])).filter(s => /^[0-9]+$/.test(s)).map(Number).filter(m => m !== n).sort((a, b) => a - b)
  const lines: string[] = []
  for (const m of ids) {
    const dir = jobDir(ctx.root, m)
    if (!(await ctx.fs.exists(`${dir}/job.md`))) continue
    const title = fieldOf(await ctx.fs.read(`${dir}/job.md`), 'Title') ?? ''
    lines.push(`- #${m} ${title}: ${(await ctx.fs.exists(`${dir}/spec.md`)) ? `${dir}/spec.md` : 'no spec.md yet'}`)
  }
  await ctx.fs.write(`${jobDir(ctx.root, n)}/running.md`, `${lines.length === 0 ? '- none' : lines.join('\n')}\n`)
}

// A PR from someone else runs on this machine only from a branch of this repo or from a trusted bot.
async function prView(t: Tracker, ticket: Ticket, cfg: Config): Promise<PrView | undefined> {
  if (ticket.kind !== 'pr') return undefined
  const info = await t.prInfo(ticket.number)
  return { info, run: !info.fork ? 'yes' : (cfg.trustedBots ?? TRUSTED_BOTS).includes(info.author) ? 'yes (trusted bot)' : 'no' }
}

const prRef = (n: number): string => `origin/pr/${n}`

export async function jobCreate(ctx: Ctx, t: Tracker, n: number): Promise<Job> {
  const who = await trackerLogins(t)
  const ticket = await t.get(n)
  // The factory label is the trust boundary: only a person with triage rights sets it.
  if (!isTicket(ticket) || ticket.state !== 'open' || !ticket.labels.includes('factory')) {
    throw new FactoryError('not-factory', `#${n} is not an open issue or PR with the label factory`, 'Add the label factory to an open issue or PR. Then run it again.')
  }
  const from = stateOf(ticket.labels)
  const resume = from === 'needs-info'
  let old: Job | null = null
  if (resume && (await ctx.fs.exists(`${jobDir(ctx.root, n)}/job.md`))) old = await readJob(ctx, n) // bad-job stops before the label moves
  await t.setState(n, 'intake') // refuses illegal moves before any git call
  await followState(t, [n], 'intake')
  const cfg = await loadConfig(ctx)
  const pr = await prView(t, ticket, cfg)
  if (pr?.run === 'no') {
    await t.comment(n, `${STOP}#${n} is a pull request from a fork. The factory does not run its code on this machine. Review it by hand, or add its author to trustedBots in .factory/config.json.`)
    await t.setState(n, 'needs-human')
    await followState(t, [n], 'needs-human')
    throw new FactoryError('fork-pr', `#${n} is a pull request from a fork of ${pr.info.author}`, 'Review the PR by hand, or add its author to trustedBots. Then move it on.')
  }
  const dir = jobDir(ctx.root, n)
  const wt = worktreeDir(ctx.root, n)
  const branch = branchName(n)
  const origin = `origin/${cfg.baseBranch}`

  let base = old?.base ?? 'none'
  if (old === null || base === 'none' || !(await ctx.fs.exists(wt))) {
    await must(ctx, ['git', 'fetch', 'origin', cfg.baseBranch])
    // A PR ticket starts from its head: the jobs diff from the merge base holds the PR commits.
    if (pr !== undefined) await must(ctx, ['git', 'fetch', 'origin', `+pull/${n}/head:refs/remotes/${prRef(n)}`])
    if (old === null || base === 'none') base = await must(ctx, pr === undefined ? ['git', 'rev-parse', origin] : ['git', 'merge-base', origin, prRef(n)])
    await ensureWorktree(ctx, wt, branch, pr !== undefined ? prRef(n) : old !== null && old.base !== 'none' ? old.base : origin)
  }
  await copyTypes(ctx, wt, cfg)
  const job: Job = {
    issue: n,
    title: oneLine(ticket.title),
    jobDir: dir,
    worktree: wt,
    branch,
    base,
    baseBranch: cfg.baseBranch,
    pr: old?.pr ?? null,
    round: old?.round ?? 0,
    specUpdated: old?.specUpdated ?? null,
    reviewed: old?.reviewed ?? null,
    route: old?.route ?? {},
    language: old?.language ?? cfg.language ?? 'English',
    ...(old?.board === undefined ? {} : { board: old.board }),
  }
  await writeJob(ctx, job)
  await ctx.fs.write(`${dir}/issue.md`, renderIssue(ticket, who, pr))
  await writeRunning(ctx, n)
  return job
}

export type SyncResult = { job: Job; state: State | null; rebuilt: string[]; specChanged: boolean; specAsked: boolean; attempts: number; designDir?: string }

// The newest factory stop is the spec stop of this round: the operator approves the spec change in a comment.
export function specAsked(ticket: Ticket, who: string | Logins, round: number): boolean {
  const stop = stopOf(ticket.comments, who)
  return stateOf(ticket.labels) === 'needs-human' && round > 0 && stop?.body.split(/\r\n|\r|\n/, 1)[0] === `Factory stopped: Round ${round} needs a spec change.`
}

// intake.md is the text before the first "## Job" or "## Route" heading.
function beforeSections(text: string): string {
  const out: string[] = []
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (/^## (Job|Route)\s*$/.test(line)) break
    out.push(line)
  }
  return `${out.join('\n').trimEnd()}\n`
}

async function mergeBase(ctx: Ctx, baseBranch: string, branch: string): Promise<string> {
  for (const ref of [branch, `origin/${branch}`]) {
    const r = await ctx.run(['git', 'merge-base', `origin/${baseBranch}`, ref])
    if (r.exitCode === 0 && r.stdout.trim() !== '') return r.stdout.trim()
  }
  return 'none'
}

export async function jobSync(ctx: Ctx, t: Tracker, n: number): Promise<SyncResult> {
  const who = await trackerLogins(t)
  const ticket = await t.get(n)
  const state = stateOf(ticket.labels)
  if (state === null || state === 'conflict' || state === 'done' || state === 'rejected') {
    throw new FactoryError('bad-state', `#${n} is ${state === null ? 'in the backlog' : state}, job_sync does not apply`, 'Use job_create to start a job.')
  }
  const dir = jobDir(ctx.root, n)
  const cfg = await loadConfig(ctx)
  await ctx.fs.write(`${dir}/issue.md`, renderIssue(ticket, who, await prView(t, ticket, cfg)))
  await writeRunning(ctx, n)
  const rebuilt: string[] = []
  let job: Job

  if (await ctx.fs.exists(`${dir}/job.md`)) {
    job = await readJob(ctx, n)
  } else {
    const branch = branchName(n)
    const intake = findMarked(ticket.comments, 'intake', who)
    const text = intake === undefined ? '' : stripMarker(intake.body)
    const jobPart = lastSection(text, 'Job') ?? ''
    if (intake !== undefined) {
      await ctx.fs.write(`${dir}/intake.md`, beforeSections(text))
      rebuilt.push('intake.md')
    }
    const base = parseBase(fieldOf(jobPart, 'Base'))
    const fromComment = fieldOf(jobPart, 'Round')
    let round = fromComment !== null && /^[0-9]+$/.test(fromComment) ? Number(fromComment) : 0
    for (const c of ticket.comments) {
      const m = byFactory(c, who) ? ROUND_MARKER.exec(firstLine(c.body)) : null
      if (m) round = Math.max(round, Number(m[1]))
    }
    job = {
      issue: n,
      title: oneLine(ticket.title),
      jobDir: dir,
      worktree: worktreeDir(ctx.root, n),
      branch,
      base: base === null || base === 'none' ? await mergeBase(ctx, cfg.baseBranch, branch) : base,
      baseBranch: cfg.baseBranch,
      pr: parsePr(fieldOf(jobPart, 'PR')) ?? null,
      round,
      specUpdated: parseSpecUpdated(fieldOf(jobPart, 'Spec updated')) ?? null,
      reviewed: parseReviewed(fieldOf(jobPart, 'Reviewed')) ?? null,
      route: parseRoute(text) ?? {},
      language: cfg.language ?? 'English',
    }
    await writeJob(ctx, job)
    rebuilt.push('job.md')
    const spec = findMarked(ticket.comments, 'spec', who)
    if (spec !== undefined) {
      await ctx.fs.write(`${dir}/spec.md`, stripMarker(spec.body))
      rebuilt.push('spec.md')
    }
    const fastlane = findMarked(ticket.comments, 'fastlane', who)
    if (fastlane !== undefined) {
      await ctx.fs.write(`${dir}/fastlane.md`, stripMarker(fastlane.body))
      rebuilt.push('fastlane.md')
    }
    // A decision from another round (or with no round) is stale: the approver must decide again.
    const decision = /^Round: ([0-9]+)\r?\n\r?\n/.exec(stripMarker(findMarked(ticket.comments, 'decision', who)?.body ?? ''))
    if (decision !== null && Number(decision[1]) === round) {
      await ctx.fs.write(`${dir}/decision.md`, decision.input.slice(decision[0].length))
      rebuilt.push('decision.md')
    }
    // An old docs comment holds only the link, so the documenter must run again.
    const docs = /^Docs: .*\r?\n\r?\n/.exec(stripMarker(findMarked(ticket.comments, 'docs', who)?.body ?? ''))
    const page = docs === null ? '' : docs.input.slice(docs[0].length)
    if (page.startsWith('STATUS: DONE')) {
      await ctx.fs.write(`${dir}/docs.md`, page)
      rebuilt.push('docs.md')
    }
  }

  // The PR of a docs job is merged, so the documenter needs the code of the base branch.
  const fromBase = state === 'docs' || job.base === 'none'
  if (state === 'docs' && !(await ctx.fs.exists(job.worktree))) await must(ctx, ['git', 'fetch', 'origin', job.baseBranch])
  await ensureWorktree(ctx, job.worktree, job.branch, fromBase ? `origin/${job.baseBranch}` : job.base)
  await copyTypes(ctx, job.worktree, cfg)
  // The documenter reads the live wiki pages, so each docs run starts from a fresh clone.
  if (state === 'docs') {
    const wiki = `${dir}/wiki`
    await rmrf(ctx, wiki)
    const r = await wikiGit(ctx, wikiClone(t.repo, wiki))
    if (r.exitCode !== 0) throw new FactoryError('wiki-clone', `the wiki clone failed: ${(r.stderr || r.stdout).trim() || `git exited with ${r.exitCode}`}`, wikiFix(t.repo))
    // The page blobs of the clone: the push compares them with the remote, so it never overwrites a page that another job pushed after this clone.
    const tree = await wikiGit(ctx, ['-C', wiki, 'ls-tree', 'HEAD'])
    if (tree.exitCode === 0) await ctx.fs.write(`${dir}/wiki.tree`, tree.stdout)
  }

  let specChanged = false
  const spec = findMarked(ticket.comments, 'spec', who)
  if (spec !== undefined && (job.specUpdated === null || Date.parse(spec.updatedAt) > Date.parse(job.specUpdated))) {
    await ctx.fs.write(`${dir}/spec.md`, stripMarker(spec.body))
    job = { ...job, specUpdated: spec.updatedAt }
    await writeJob(ctx, job)
    specChanged = true
  }
  const attempts = countAttempts(await readIfExists(ctx, `${state === 'fastlane' ? `${dir}/fastlane` : roundOf(job)}/checks.log`))
  const intake = await readIfExists(ctx, `${dir}/intake.md`)
  const design = intake !== null && needsDesign(parseIntake(intake)) ? designOf(ticket.comments, who) : null
  if (design?.chosen != null && !(await ctx.fs.exists(`${dir}/design/choice.md`))) {
    await ctx.fs.write(`${dir}/design/choice.md`, choiceFile(dir, design, design.chosen))
    rebuilt.push('design/choice.md')
  }
  const open = state === 'spec' && intake !== null && needsDesign(parseIntake(intake)) && design?.chosen == null
  return { job, state, rebuilt, specChanged, specAsked: specAsked(ticket, who, job.round), attempts, ...(open ? { designDir: designDirOf(dir, (design?.round ?? 0) + 1) } : {}) }
}

export type AdvanceInput = { issue: number; to: State; reason?: string; from?: State }
export type AdvanceResult = { job: Job; state: State; round: number; roundDir: string; reviewers?: Reviewer[]; note?: string; cleanup?: CleanupReport; warnings?: string[]; autoMerge?: true; designDir?: string; stale?: string[] }

const SUPPORTED: State[] = ['spec', 'needs-design', 'fastlane', 'needs-info', 'rejected', 'build', 'review', 'approved', 'needs-human']
const MENTION = /^[A-Za-z0-9-]+(\[bot\])?$/

// The one writer of the intake comment: intake.md, then "## Job" and "## Route", both always present.
export function intakeComment(job: Job, intake: string, mention?: string): string {
  const lines = [beforeSections(intake).trimEnd()]
  if (mention !== undefined) lines.push('', mention)
  lines.push(
    '', '## Job',
    `- Base: ${job.base}`,
    `- Spec updated: ${job.specUpdated ?? 'none'}`,
    `- PR: ${job.pr === null ? 'none' : `#${job.pr}`}`,
    `- Round: ${job.round}`,
    `- Reviewed: ${job.reviewed ?? 'none'}`,
    '', '## Route',
  )
  const r = renderRoute(job.route)
  if (r !== '') lines.push(r)
  return `${lines.join('\n')}\n`
}

const roundOf = (job: Job): string => `${job.jobDir}/round-${job.round}`

async function readIfExists(ctx: Ctx, p: string): Promise<string | null> {
  return (await ctx.fs.exists(p)) ? ctx.fs.read(p) : null
}

async function readRequired(ctx: Ctx, p: string, code: string, fix: string): Promise<string> {
  const text = await readIfExists(ctx, p)
  if (text === null) throw new FactoryError(code, `${p} does not exist`, fix)
  return text
}

type Reviews = { missing: string[]; parsed: Partial<Record<Reviewer, ReturnType<typeof parseReview>>> }

async function readReviews(ctx: Ctx, job: Job, roundDir: string): Promise<Reviews> {
  const reviewers = Object.keys(job.route) as Reviewer[]
  if (reviewers.length === 0) throw new FactoryError('no-route', 'job.md has an empty Route', 'Call job_advance with to: spec again.')
  const out: Reviews = { missing: [], parsed: {} }
  for (const r of reviewers) {
    const text = await readIfExists(ctx, `${roundDir}/${reviewFile(r)}`)
    if (text === null) out.missing.push(r)
    else out.parsed[r] = parseReview(text)
  }
  if (out.missing.length > 0) {
    throw new FactoryError('reviews-missing', `These review files are missing: ${out.missing.join(', ')}.`, 'Wait for every routed reviewer to finish.')
  }
  return out
}

// Gate verdict, each routed reviewer's verdict and every blocker line. Display only: it decides nothing.
export async function roundSummary(ctx: Ctx, job: Job, roundDir: string, upload: AssetsResult | null = null): Promise<string> {
  const checks = await readIfExists(ctx, `${roundDir}/checks.md`)
  const gate = /^VERDICT: (PASS|FAIL)$/m.exec(checks?.split(/\r\n|\r|\n/, 1)[0] ?? '')?.[1] ?? 'missing'
  const lines = [`Round ${job.round}`, '', `Gate: ${gate}`]
  for (const r of Object.keys(job.route) as Reviewer[]) {
    const text = await readIfExists(ctx, `${roundDir}/${reviewFile(r)}`)
    if (text === null) {
      lines.push(`- ${r}: missing`)
      continue
    }
    const p = parseReview(text)
    lines.push(`- ${r}: ${p.verdict}`)
    for (const f of p.findings) if (f.severity === 'blocker') lines.push(`  - [blocker] ${f.text}`)
  }
  if (upload !== null) lines.push('', 'Screenshots:', '', ...upload.images.map(img => `![${img.name}](${img.url})`), '', `Images: ${upload.folder}`)
  return `${lines.join('\n')}\n`
}

// The ui-reviewer saves its screenshots in <roundDir>/screenshots. They go up to the factory-assets branch for the round comment.
// shortcut: a retried job_advance uploads the same images again in a new commit, upgrade when retries often repeat uploads.
async function roundComment(ctx: Ctx, t: Tracker, job: Job): Promise<string> {
  const roundDir = roundOf(job)
  const dir = `${roundDir}/screenshots`
  const images = (await ctx.fs.list(dir).catch(() => [])).filter(f => /\.png$/i.test(f)).sort()
  const upload = images.length === 0 ? null : await uploadAssets(ctx, t.repo, { issue: job.issue, round: `round-${job.round}`, files: images.map(f => `${dir}/${f}`) })
  return roundSummary(ctx, job, roundDir, upload)
}

function checkSpec(spec: string): string {
  if ((spec.split(/\r\n|\r|\n/, 1)[0] ?? '').trimEnd() !== 'STATUS: READY') {
    throw new FactoryError('spec-not-ready', 'spec.md must start with "STATUS: READY"', 'Finish the spec first.')
  }
  const title = /^Title:\s*(.+)$/m.exec(spec)?.[1]?.trim()
  if (title === undefined) throw new FactoryError('spec-no-title', 'spec.md has no "Title:" line', 'The spec-writer must add a Title line.')
  const problem = checkMessage(title)
  if (problem !== null) throw new FactoryError('bad-title', `spec title "${title}": ${problem}`, 'Use a Conventional Commits title.')
  return title
}

// The ticket is the authority; job.md is a cache an agent can edit. Refuse when it differs.
// The reviewed commit from the intake comment: the factory wrote it, agents cannot change it.
export function reviewedOf(ticket: Ticket, who: string | Logins): string | null {
  const comment = findMarked(ticket.comments, 'intake', who)
  if (comment === undefined) return null
  return parseReviewed(fieldOf(lastSection(stripMarker(comment.body), 'Job') ?? '', 'Reviewed')) ?? null
}

export async function verifyJob(ctx: Ctx, t: Tracker, ticket: Ticket, job: Job): Promise<void> {
  const differs = (key: string): FactoryError => new FactoryError('bad-job', `job.md differs from the ticket: ${key}`, 'Run job_sync after you remove job.md, or restore the file.')
  if (job.baseBranch !== (await loadConfig(ctx)).baseBranch) throw differs('Base branch')
  const comment = findMarked(ticket.comments, 'intake', await trackerLogins(t))
  if (comment === undefined) throw differs('intake comment')
  const text = stripMarker(comment.body)
  const part = lastSection(text, 'Job') ?? ''
  if ((fieldOf(part, 'Base') ?? 'none') !== job.base) throw differs('Base')
  if (parsePr(fieldOf(part, 'PR')) !== job.pr) throw differs('PR')
  if (fieldOf(part, 'Round') !== String(job.round)) throw differs('Round')
  if ((parseReviewed(fieldOf(part, 'Reviewed')) ?? null) !== job.reviewed) throw differs('Reviewed')
  if (renderRoute(parseRoute(text) ?? {}) !== renderRoute(job.route)) throw differs('Route')
}

export async function jobAdvance(ctx: Ctx, t: Tracker, input: AdvanceInput): Promise<AdvanceResult> {
  const { issue: n, to, reason } = input
  const ticket = await t.get(n)
  const from = stateOf(ticket.labels)
  if (from === 'conflict') throw new FactoryError('label-conflict', `#${n} has several status labels`, 'Remove all but one status label.')
  // A late notification must not move a job that left the step it reports on.
  if (input.from !== undefined && from !== input.from) throw new FactoryError('state-moved', `#${n} is ${from ?? 'not a job'}, not ${input.from}`, 'Ignore this notification.')
  if (!SUPPORTED.includes(to) && !(to === 'done' && from === 'docs')) throw new FactoryError('unsupported-target', `job_advance cannot move to ${to}`, 'Use the merge tool for an open PR. For a merged PR, run /factory:run without an issue number.')
  assertTransition(from, to)
  const dir = jobDir(ctx.root, n)
  if (!(await ctx.fs.exists(`${dir}/job.md`))) throw new FactoryError('no-job', `${dir}/job.md does not exist`, 'Run job_create first.')
  let job = await readJob(ctx, n)
  const result = (state: State, extra: Partial<AdvanceResult> = {}): AdvanceResult => ({ job, state, round: job.round, roundDir: roundOf(job), ...extra })
  const intakeText = async (): Promise<string> => readRequired(ctx, `${dir}/intake.md`, 'no-intake', 'Run the intake step first.')
  const upsertIntake = (mention?: string) => async (text: string): Promise<void> => {
    await t.upsertComment(n, 'intake', intakeComment(job, text, mention))
  }

  if (to === 'needs-human' && reason !== undefined) {
    const build = from === 'build' ? await readIfExists(ctx, `${roundOf(job)}/build.md`) : null
    const asks = build !== null && firstLine(build).trimEnd() === 'STATUS: BLOCKED'
      && (lastSection(build, 'Summary') ?? '').split(/\r\n|\r|\n/).find(l => l.trim() !== '')?.trim() === 'Needs a spec change.'
    await t.comment(n, asks ? `Factory stopped: Round ${job.round} needs a spec change.\n\n${reason}` : `Factory stopped: ${reason}`)
    await moveJob(t, job, 'needs-human')
    return result('needs-human')
  }

  if (from !== 'intake') await verifyJob(ctx, t, ticket, job)

  if (to === 'spec') {
    // shortcut: a blocked spec update needs a manual edit of the spec comment, upgrade when it happens often.
    if (from === 'needs-human' && job.round > 0 && !specAsked(ticket, await trackerLogins(t), job.round)) {
      throw new FactoryError('bad-state', `round ${job.round} has started`, 'Call job_advance with to: build.')
    }
    // A fastlane over its diff limit goes to the regular process. The fastlane commit stays as the start point.
    const limit = from === 'fastlane' ? (lastSection((await readIfExists(ctx, `${dir}/fastlane/checks.md`)) ?? '', 'Fastlane limit') ?? '').trim() : ''
    if (from === 'fastlane' && limit === '') {
      throw new FactoryError('fastlane-within-limit', `${dir}/fastlane/checks.md has no "## Fastlane limit"`, 'Only a fastlane over its diff limit goes to spec. Call job_advance with to: needs-human and a reason.')
    }
    const text = await intakeText()
    const intake = parseIntake(text)
    if (intake.decision !== 'ACCEPT') throw new FactoryError('intake-not-accept', `intake.md says ${intake.decision}`, 'Only an ACCEPT intake goes to spec.')
    const cfg = await loadConfig(ctx)
    // A ui-new job runs design rounds in spec until the operator chooses a draft.
    let designDir: string | undefined
    if (needsDesign(intake)) {
      const who = await trackerLogins(t)
      const design = designOf(ticket.comments, who)
      if (from === 'needs-design') {
        if (design === null) throw new FactoryError('no-design', `#${n} has no design comment`, 'Call job_advance with to: needs-human and a reason.')
        const reply = replyOf(ticket.comments, who, design)
        const ask = `Run /factory:choose ${n} <draft>, or comment what to change. Then run /factory:run ${n}.`
        if (reply === null) throw new FactoryError('no-choice', `no operator comment after design round ${design.round}`, ask)
        if ('draft' in reply) {
          if (!design.drafts.includes(reply.draft)) throw new FactoryError('bad-choice', `design round ${design.round} has no draft ${reply.draft}`, ask)
          const text = withChoice(design.text, reply.draft)
          await t.upsertComment(n, 'design', text)
          await ctx.fs.write(`${dir}/design/choice.md`, choiceFile(dir, { ...design, text }, reply.draft))
        } else if (design.round + 1 > (cfg.design?.maxRounds ?? DEFAULT_DESIGN_ROUNDS)) {
          const limit = cfg.design?.maxRounds ?? DEFAULT_DESIGN_ROUNDS
          await t.comment(n, `Factory stopped: Design round ${design.round} reached the design round limit of ${limit}. Increase design.maxRounds in .factory/config.json, or comment what to change. Then run /factory:run ${n}.`)
          await moveJob(t, job, 'needs-human')
          return result('needs-human')
        } else designDir = designDirOf(dir, design.round + 1)
      } else if (design?.chosen == null) designDir = designDirOf(dir, (design?.round ?? 0) + 1)
    }
    if (designDir !== undefined) await mkdirp(ctx, designDir)
    job = { ...job, route: route(intake, cfg) }
    await writeJob(ctx, job)
    await upsertIntake()(text)
    if (from === 'needs-human' && job.round === 0) await rmrf(ctx, `${dir}/spec.md`) // the spec-writer writes a new spec
    if (limit !== '') await t.comment(n, `Fastlane limit exceeded:\n${limit}\n\nThe job goes to the regular process. The fastlane commit stays on ${job.branch}.`)
    await moveJob(t, job, 'spec')
    return result('spec', designDir === undefined ? {} : { designDir })
  }

  if (to === 'fastlane') {
    const text = await intakeText()
    const intake = parseIntake(text)
    if (intake.decision !== 'ACCEPT' || intake.lane !== 'fastlane') {
      throw new FactoryError('intake-not-fastlane', `intake.md says ${intake.decision} with LANE: ${intake.lane}`, 'Only an ACCEPT intake with LANE: fastlane goes to fastlane.')
    }
    await upsertIntake()(text)
    await moveJob(t, job, 'fastlane')
    return result('fastlane')
  }

  if (to === 'needs-info') {
    const text = await intakeText()
    if (parseIntake(text).decision !== 'NEEDS-INFO') throw new FactoryError('intake-mismatch', 'intake.md must say DECISION: NEEDS-INFO')
    if ((lastSection(text, 'Questions') ?? '').trim() === '') throw new FactoryError('intake-no-questions', 'intake.md needs a non-empty "## Questions"')
    const mention = MENTION.test(ticket.author) ? `@${ticket.author} Please answer the questions above.` : undefined
    await upsertIntake(mention)(text)
    await moveJob(t, job, 'needs-info')
    return result('needs-info')
  }

  if (to === 'rejected' && from !== 'intake') {
    if (reason === undefined || reason.trim() === '') throw new FactoryError('reason-required', 'A rejection outside intake needs a reason.', 'Give a reason.')
    await t.comment(n, `Rejected: ${reason}`)
    if (job.pr !== null && (await t.prState(job.pr)).state === 'OPEN') await t.closePr(job.pr)
    await t.deleteBranch(branchName(n))
    await moveJob(t, job, 'rejected')
    await closeTicket(t, ticket, 'rejected')
    return result('rejected', { cleanup: await cleanupJob(ctx, t, n, 'rejected', job.pr ?? undefined) })
  }

  if (to === 'rejected') {
    const text = await intakeText()
    if (parseIntake(text).decision !== 'REJECT') throw new FactoryError('intake-mismatch', 'intake.md must say DECISION: REJECT')
    if ((lastSection(text, 'Reason') ?? '').trim() === '') throw new FactoryError('intake-no-reason', 'intake.md needs a non-empty "## Reason"')
    await upsertIntake()(text)
    await moveJob(t, job, 'rejected')
    await closeTicket(t, ticket, 'rejected')
    return result('rejected', { cleanup: await cleanupJob(ctx, t, n, 'rejected') })
  }

  if (to === 'done') return advanceDocs(ctx, t, job, ticket)
  if (to === 'needs-design') return advanceDesign(ctx, t, job, ticket)
  if (to === 'build') return advanceBuild(ctx, t, job, from, await specMoved(t, ticket, job))
  if (to === 'review') return advanceReview(ctx, t, job)
  if (to === 'approved' && from === 'fastlane') return advanceFastlane(ctx, t, job)
  if (to === 'needs-human' && from !== 'review') throw new FactoryError('reason-required', 'A move to needs-human outside review needs a reason.', 'Give a reason.')
  if (to === 'approved' && (await specMoved(t, ticket, job))) {
    throw new FactoryError('spec-changed', 'the spec changed after this round started', 'Call job_advance with to: build. Then start a new builder.')
  }
  return advanceDecision(ctx, t, job, to)
}

const done = (job: Job, state: State, extra: Partial<AdvanceResult> = {}): AdvanceResult => ({ job, state, round: job.round, roundDir: roundOf(job), ...extra })

async function startRound(ctx: Ctx, t: Tracker, next: Job): Promise<AdvanceResult> {
  const job: Job = { ...next, reviewed: null } // the new round has no reviewed commit yet
  const intake = await readRequired(ctx, `${job.jobDir}/intake.md`, 'no-intake', 'Run the intake step first.')
  // The comment first: job.md must not be ahead of the ticket when the upsert fails.
  await t.upsertComment(job.issue, 'intake', intakeComment(job, intake))
  await writeJob(ctx, job)
  await rmrf(ctx, `${job.jobDir}/decision.md`) // a new round needs a new decision
  await mkdirp(ctx, roundOf(job))
  await moveJob(t, job, 'build')
  return done(job, 'build')
}

// job_sync took a newer spec after the round started: job.md differs from the intake comment.
async function specMoved(t: Tracker, ticket: Ticket, job: Job): Promise<boolean> {
  const comment = findMarked(ticket.comments, 'intake', await trackerLogins(t))
  if (comment === undefined) return false
  const posted = fieldOf(lastSection(stripMarker(comment.body), 'Job') ?? '', 'Spec updated') ?? 'none'
  return posted !== (job.specUpdated ?? 'none')
}

async function advanceBuild(ctx: Ctx, t: Tracker, old: Job, from: State | null, specChanged: boolean): Promise<AdvanceResult> {
  const n = old.issue
  if (from !== 'spec' && old.round === 0) {
    throw new FactoryError('bad-state', 'no round has started yet', 'Advance spec to build first.')
  }
  if (from === 'spec') {
    const spec = await readRequired(ctx, `${old.jobDir}/spec.md`, 'no-spec', 'Run the spec step first.')
    checkSpec(spec)
    const posted = await t.upsertComment(n, 'spec', spec)
    old = { ...old, specUpdated: posted.updatedAt }
  }
  const max = (await loadConfig(ctx)).maxRounds
  const over = (job: Job): boolean => job.round + 1 > max
  if (from === 'review') {
    const { parsed } = await readReviews(ctx, old, roundOf(old))
    if (!specChanged && !Object.values(parsed).some(p => p.verdict === 'CHANGES')) {
      throw new FactoryError('no-changes', 'no review asks for changes', 'Use approved or needs-human when every review passes.')
    }
    await t.upsertComment(n, `round-${old.round}`, await roundComment(ctx, t, old))
    // Only a spec change can fix these findings: another build round cannot make progress.
    const asks = specChanged ? [] : Object.entries(parsed).flatMap(([r, p]) => p.findings.filter(f => f.spec).map(f => `- ${r}: ${inert(f.text)}`))
    if (asks.length > 0) {
      const note = `Round ${old.round} needs a spec change.`
      await t.comment(n, [`Factory stopped: ${note}`, '', ...asks, '', `Comment the spec change you approve, or edit the spec comment. Then run /factory:run ${n}.`].join('\n'))
      await moveJob(t, old, 'needs-human')
      return done(old, 'needs-human', { note })
    }
  } else if (from !== 'spec') {
    checkSpec(await readRequired(ctx, `${old.jobDir}/spec.md`, 'no-spec', 'Run the spec step first.'))
  }
  if (over(old)) {
    const note = `Round ${old.round} reached the round limit of ${max}.`
    await t.comment(n, `Factory stopped: ${note}`)
    if (from !== 'needs-human') await moveJob(t, old, 'needs-human')
    return done(old, 'needs-human', { note })
  }
  return startRound(ctx, t, { ...old, round: old.round + 1 })
}

async function advanceReview(ctx: Ctx, t: Tracker, old: Job): Promise<AdvanceResult> {
  if (old.round < 1) throw new FactoryError('bad-round', 'job.md Round is 0, no build ran', 'Advance to build first.')
  const roundDir = roundOf(old)
  const spec = await readRequired(ctx, `${old.jobDir}/spec.md`, 'no-spec', 'Run the spec step first.')
  const title = checkSpec(spec)
  const build = await readRequired(ctx, `${roundDir}/build.md`, 'build-incomplete', 'The builder must write build.md.')
  if ((build.split(/\r\n|\r|\n/, 1)[0] ?? '').trimEnd() !== 'STATUS: DONE') {
    throw new FactoryError('build-incomplete', 'build.md must start with "STATUS: DONE"', 'The builder must finish first.')
  }
  const job = await publish(ctx, t, old, `round-${old.round}`, title, build)
  await moveJob(t, job, 'review')
  return done(job, 'review', { reviewers: Object.keys(job.route) as Reviewer[] })
}

// Gate, push and PR of a job round. Returns the job with the PR, the reviewed commit and the new Base.
async function publish(ctx: Ctx, t: Tracker, old: Job, round: string, title: string, report: string): Promise<Job> {
  const n = old.issue
  // checks.md can be written by agents: run the gate here, through the gate tool's own path.
  const head = async (): Promise<string> => (await must(ctx, ['git', '-C', old.worktree, 'rev-parse', 'HEAD']))
  const sha = await head()
  // gate-runner usually ran the gate at this HEAD already: run it again only when it did not pass here.
  if (passedAt(ctx, n, round) !== sha) {
    const gate = await gateJob(ctx, n, round)
    if (gate.verdict !== 'PASS') throw new FactoryError('gate-not-green', `The gate is ${gate.verdict}. See ${old.jobDir}/${round}/checks.md.`, 'Fix the failures. Then run the gate again.')
    if ((await head()) !== sha) throw new FactoryError('gate-not-green', 'HEAD moved during the gate', 'Run the gate again.')
  }
  await must(ctx, ['git', '-C', old.worktree, 'push', 'origin', `${sha}:refs/heads/${old.branch}`])
  let job = old
  if (job.pr === null) {
    const found = await t.findPr(old.branch)
    let pr = found !== null && found.state === 'OPEN' ? found.number : null
    if (pr === null) {
      const kind = typeOf(title)!
      const labels = ['factory:pr', `type:${kind.type}`, ...(kind.breaking ? ['type:breaking'] : [])]
      const summary = inert((lastSection(report, 'Summary') ?? '').trim())
      pr = (await t.openPr(old.branch, old.baseBranch, title, `Closes #${n}\n\n## Summary\n\n${summary}\n`, labels)).number
    }
    job = { ...old, pr }
  }
  // Reviewers diff from Base: after a sync merge, the old Base also shows the base branch commits.
  job = { ...job, reviewed: sha, base: await must(ctx, ['git', '-C', old.worktree, 'merge-base', 'HEAD', `origin/${old.baseBranch}`]) }
  // Always: a spec change during build updates Spec updated, and approved compares it with this comment.
  // The comment first: job.md must not be ahead of the ticket when the upsert fails.
  await t.upsertComment(n, 'intake', intakeComment(job, await readRequired(ctx, `${job.jobDir}/intake.md`, 'no-intake', 'Run the intake step first.')))
  await writeJob(ctx, job)
  return job
}

// The drafts of one design round go to the issue. The screenshots and the HTML drafts go up to the factory-assets branch.
async function advanceDesign(ctx: Ctx, t: Tracker, job: Job, ticket: Ticket): Promise<AdvanceResult> {
  const n = job.issue
  const intake = parseIntake(await readRequired(ctx, `${job.jobDir}/intake.md`, 'no-intake', 'Run the intake step first.'))
  const design = designOf(ticket.comments, await trackerLogins(t))
  if (!needsDesign(intake) || design?.chosen != null) throw new FactoryError('no-design', `#${n} has no open design round`, 'Start factory:spec-writer.')
  const round = (design?.round ?? 0) + 1
  const dir = designDirOf(job.jobDir, round)
  const fix = 'The designer must write design.md with "STATUS: DONE".'
  const text = await readRequired(ctx, `${dir}/design.md`, 'design-not-done', fix)
  if (firstLine(text).trimEnd() !== 'STATUS: DONE') throw new FactoryError('design-not-done', 'design.md must start with "STATUS: DONE"', fix)
  const files = (await ctx.fs.list(dir).catch(() => [])).filter(f => /^draft-[a-c](-mobile\.png|\.png|\.html)$/.test(f)).sort()
  const upload = files.length === 0 ? null : await uploadAssets(ctx, t.repo, { issue: n, round: `design-${round}`, files: files.map(f => `${dir}/${f}`), html: true })
  await t.upsertComment(n, 'design', designComment(n, round, inert(text.split(/\r\n|\r|\n/).slice(1).join('\n')), upload))
  await moveJob(t, job, 'needs-design')
  return done(job, 'needs-design')
}

// No spec and no reviews: the gate on the fastlane commit decides, and the human approves the PR as always.
async function advanceFastlane(ctx: Ctx, t: Tracker, old: Job): Promise<AdvanceResult> {
  const fix = 'The fastlane agent must write fastlane.md with "STATUS: DONE" and a Title line.'
  const text = await readRequired(ctx, `${old.jobDir}/fastlane.md`, 'fastlane-not-done', fix)
  if (firstLine(text).trimEnd() !== 'STATUS: DONE') throw new FactoryError('fastlane-not-done', 'fastlane.md must start with "STATUS: DONE"', fix)
  const title = /^Title:\s*(.+)$/m.exec(text)?.[1]?.trim()
  if (title === undefined) throw new FactoryError('fastlane-not-done', 'fastlane.md has no "Title:" line', fix)
  const problem = checkMessage(title)
  if (problem !== null) throw new FactoryError('bad-title', `fastlane title "${title}": ${problem}`, 'Use a Conventional Commits title.')
  const job = await publish(ctx, t, old, 'fastlane', title, text)
  await t.upsertComment(job.issue, 'fastlane', text)
  await moveJob(t, job, 'approved')
  const autoMerge = (await loadConfig(ctx)).merge.auto === true
  return done(job, 'approved', autoMerge ? { autoMerge } : {})
}

async function advanceDecision(ctx: Ctx, t: Tracker, job: Job, to: State): Promise<AdvanceResult> {
  const n = job.issue
  const roundDir = roundOf(job)
  const { parsed } = await readReviews(ctx, job, roundDir)
  const decision = parseDecision(await readRequired(ctx, `${job.jobDir}/decision.md`, 'no-decision', 'The approver must write decision.md.'))
  const allPass = Object.values(parsed).every(p => p.verdict === 'PASS')
  const ok = to === 'approved' ? decision.decision === 'APPROVE' && allPass : decision.decision === 'ESCALATE'
  if (!ok) {
    throw new FactoryError('decision-mismatch', `decision ${decision.decision} and the review verdicts do not fit ${to}`, 'Approve only when every review passes and the decision is APPROVE.')
  }
  if (job.pr === null) throw new FactoryError('no-pr', 'job.md has no PR', 'Advance to review first.')
  if (to === 'approved') {
    const head = await must(ctx, ['git', '-C', job.worktree, 'rev-parse', 'HEAD'])
    if (head !== job.reviewed) {
      throw new FactoryError('head-moved', `HEAD ${head} is not the reviewed commit ${job.reviewed ?? 'none'}`, `Commits came after the reviews. Call job_advance with to: needs-human and this error as reason. Then a human comments in the issue and runs /factory:run ${n}.`)
    }
  }
  await t.upsertComment(n, `round-${job.round}`, await roundComment(ctx, t, job))
  await t.upsertComment(n, 'decision', `Round: ${job.round}\n\n${await ctx.fs.read(`${job.jobDir}/decision.md`)}`)
  const pr = await t.prState(job.pr)
  if (pr.headRefName !== job.branch) throw new FactoryError('bad-pr', `PR #${job.pr} is not on ${job.branch}`, 'Run job_sync.')
  // Both ways an old draft PR leaves draft: GitHub does not merge a draft, and a human may merge an escalated job.
  // The merge tries again, so a failure here does not block the job.
  const warnings: string[] = []
  if (pr.isDraft) {
    await t.prReady(job.pr).catch((e: unknown) => {
      warnings.push(`PR #${job.pr} is still a draft: ${e instanceof Error ? e.message : String(e)} Fix: Click "Ready for review" on the PR, or let the merge try again.`)
    })
  }
  if (to === 'needs-human') await t.prComment(job.pr, decision.question ?? '')
  await moveJob(t, job, to)
  const autoMerge = to === 'approved' && (await loadConfig(ctx)).merge.auto === true
  return done(job, to, { ...(warnings.length === 0 ? {} : { warnings }), ...(autoMerge ? { autoMerge } : {}) })
}

// The merge closed the issue, and queue refuses a closed issue: the sweep of a plain run moves the job on.
const RETRY = 'Then run /factory:run without an issue number.'

const wikiFix = (repo: string): string => `Open https://github.com/${repo}/wiki and create the first page. ${RETRY}`

// The wiki repo uses the gh login of the operator. A missing wiki repo of a private repo can ask for a user name, so git must not prompt.
const wikiGit = (ctx: Ctx, args: string[]) => ctx.run([...WIKI_GIT, ...args], { env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: WIKI_TIMEOUT_MS })
const wikiClone = (repo: string, wiki: string): string[] => ['clone', '--depth', '1', `https://github.com/${repo}.wiki.git`, wiki]

// Name to blob, from the lines "<mode> <type> <blob>\t<name>" of git ls-tree.
const blobs = (tree: string): Map<string, string> =>
  new Map(tree.split('\n').filter(l => l.includes('\t')).map(l => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2] ?? '']))

// The page names passed the name rule of parseDocs. Only the fixed Issue-<digits>.md pattern deletes a page.
// The documenter can change its clone in <jobDir>/wiki, so the push uses a separate fresh clone.
// shortcut: no retry when two docs jobs push at the same time, upgrade when parallel docs jobs often collide.
// Returns the pages of docs.md that changed on the remote after the clone of job_sync (base: its ls-tree), and pushes nothing then.
async function publishWiki(ctx: Ctx, repo: string, n: number, wiki: string, pages: Page[], base: string | null): Promise<string[]> {
  const fixes: Record<string, string> = {
    clone: wikiFix(repo),
    push: `Run gh auth status. gh must be logged in with the repo scope and you need write access to ${repo}. ${RETRY}`,
  }
  const git = async (args: string[]): Promise<string> => {
    const r = await wikiGit(ctx, args)
    if (r.exitCode === 0) return r.stdout
    const step = args[0] === '-C' ? args[2]! : args[0]!
    const fix = fixes[step]
    throw new Error(`the wiki ${step} failed: ${(r.stderr || r.stdout).trim() || `git exited with ${r.exitCode}`}${fix === undefined ? '' : `\nFix: ${fix}`}`)
  }
  await rmrf(ctx, wiki)
  await git(wikiClone(repo, wiki))
  if (base !== null) {
    const was = blobs(base)
    const now = blobs(await git(['-C', wiki, 'ls-tree', 'HEAD']))
    const stale = [...new Set(pages.map(p => p.name))].filter(p => was.get(p) !== now.get(p))
    if (stale.length > 0) return stale
  }
  const old = (await ctx.fs.list(wiki)).filter(f => ISSUE_PAGE.test(f)).sort()
  if (old.length > 0) await git(['-C', wiki, 'rm', '--quiet', '--', ...old])
  for (const p of pages) await ctx.fs.write(`${wiki}/${p.name}`, `${p.text}\n`)
  if ((await git(['-C', wiki, 'status', '--porcelain'])).trim() === '') return []
  await git(['-C', wiki, 'add', '--', ...new Set(pages.map(p => p.name))])
  await git(['-C', wiki, 'commit', '-m', `docs(wiki): document #${n}`, '-m', `Refs: #${n}`])
  await git(['-C', wiki, 'push', 'origin', 'HEAD'])
  return []
}

// The PR is merged already: a failed push stops the job, and the merge stays.
async function advanceDocs(ctx: Ctx, t: Tracker, job: Job, ticket: Ticket): Promise<AdvanceResult> {
  const n = job.issue
  const text = await readRequired(ctx, `${job.jobDir}/docs.md`, 'docs-not-done', 'The documenter must write docs.md.')
  const docs = parseDocs(text)
  if (docs.status !== 'DONE' || docs.pages.length === 0 || docs.pages.some(p => p.text === '')) {
    throw new FactoryError('docs-not-done', 'docs.md must start with "STATUS: DONE" and have at least one "## Page <Name>.md" with text', 'The documenter must finish first.')
  }
  let stale: string[]
  try {
    stale = await publishWiki(ctx, t.repo, n, `${job.jobDir}/wiki-push`, docs.pages, await readIfExists(ctx, `${job.jobDir}/wiki.tree`))
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await t.comment(n, `Factory stopped: ${msg}${msg.includes('\nFix: ') ? '' : `\n\nFix the cause. ${RETRY}`}`)
    await moveJob(t, job, 'needs-human')
    return done(job, 'needs-human')
  }
  // The documenter wrote these pages from an old clone: it must write docs.md again from a new clone.
  if (stale.length > 0) {
    await rmrf(ctx, `${job.jobDir}/docs.md`)
    return done(job, 'docs', { stale })
  }
  // jobSync rebuilds docs.md from the text after the link line.
  // shortcut: no guard for a docs.md over the GitHub comment limit, upgrade when a page reaches the limit.
  const links = [...new Set(docs.pages.map(p => `https://github.com/${t.repo}/wiki/${p.name.slice(0, -'.md'.length)}`))]
  await t.upsertComment(n, 'docs', `Docs: ${links.join(', ')}\n\n${text}`)
  await moveJob(t, job, 'done')
  await closeTicket(t, ticket, 'done', job.pr)
  return done(job, 'done', { cleanup: await cleanupJob(ctx, t, n, 'done') })
}
