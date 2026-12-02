import { loadConfig } from './config.ts'
import { FactoryError } from './exec.ts'
import { runGate, type GateResult } from './gate.ts'
import { dependabotFastlane } from './issue-file.ts'
import { jobDir, jobPort, readJob } from './jobfile.ts'
import type { Ctx } from './types.ts'

const NO_JOB = 'Run job_create first.'
const SHA40 = /^[0-9a-f]{40}$/

async function checkBase(ctx: Ctx, wt: string, base: string, branch: string): Promise<void> {
  const bad = (m: string): FactoryError => new FactoryError('bad-job-base', m, NO_JOB)
  if (!SHA40.test(base)) throw bad(`job.md Base "${base}" is not a full 40-character sha`)
  const head = (await ctx.run(['git', '-C', wt, 'rev-parse', 'HEAD'])).stdout.trim()
  if (head === base) throw bad('job.md Base equals the worktree HEAD')
  if ((await ctx.run(['git', '-C', wt, 'merge-base', '--is-ancestor', base, 'HEAD'])).exitCode !== 0) {
    throw bad('job.md Base is not an ancestor of the worktree HEAD')
  }
  if ((await ctx.run(['git', '-C', ctx.root, 'merge-base', '--is-ancestor', base, branch])).exitCode !== 0) {
    throw bad(`job.md Base is not an ancestor of ${branch}`)
  }
}

// The gate diffs from the merge base: a sync merge moves it past the Base of job.md.
// The fetch comes first: it resets an origin ref that the builder changed.
async function mergeBase(ctx: Ctx, wt: string, baseBranch: string): Promise<string> {
  const fetched = await ctx.run(['git', '-C', wt, 'fetch', 'origin', baseBranch])
  if (fetched.exitCode !== 0) {
    throw new FactoryError('fetch-failed', `git fetch origin ${baseBranch} failed: ${fetched.stderr.trim()}`, 'Check the network and the origin remote. Then run the gate again.')
  }
  const r = await ctx.run(['git', '-C', wt, 'merge-base', 'HEAD', `origin/${baseBranch}`])
  const sha = r.stdout.trim()
  if (r.exitCode !== 0 || !SHA40.test(sha)) {
    throw new FactoryError('bad-job-base', `no merge base of HEAD and origin/${baseBranch}`, `Merge origin/${baseBranch} into the job branch. Then run the gate again.`)
  }
  return sha
}

// The one path to a job gate: config and plugin from the main checkout, the merge base with the base branch, title from spec.md.
export async function gateJob(ctx: Ctx, n: number, round: string): Promise<GateResult> {
  const dir = jobDir(ctx.root, n)
  if (!(await ctx.fs.exists(`${dir}/job.md`))) throw new FactoryError('no-job', `${dir}/job.md does not exist`, NO_JOB)
  const job = await readJob(ctx, n)
  // A fastlane job has no spec: its title comes from fastlane.md.
  const file = !(await ctx.fs.exists(`${dir}/spec.md`)) && (await ctx.fs.exists(`${dir}/fastlane.md`)) ? 'fastlane.md' : 'spec.md'
  if (!(await ctx.fs.exists(`${dir}/${file}`))) throw new FactoryError('no-spec', `${dir}/spec.md does not exist`, 'Run the spec step first.')
  const title = /^Title:\s*(.+)$/m.exec(await ctx.fs.read(`${dir}/${file}`))?.[1]?.trim()
  if (title === undefined) throw new FactoryError('spec-no-title', `${file} has no "Title:" line`, `The ${file === 'spec.md' ? 'spec-writer' : 'fastlane agent'} must add a Title line.`)
  const { baseBranch } = await loadConfig(ctx)
  await checkBase(ctx, job.worktree, job.base, `origin/${baseBranch}`)
  const base = await mergeBase(ctx, job.worktree, baseBranch)
  const before = await headOf(ctx, job.worktree)
  // A Dependabot fastlane: the PR commits are the update, so the limit counts only the commits after the PR head.
  const bot = round === 'fastlane' && (await ctx.fs.exists(`${dir}/issue.md`)) && dependabotFastlane(await ctx.fs.read(`${dir}/issue.md`))
  const result = await runGate(ctx, { worktree: job.worktree, round, base, ...(bot ? { limitBase: `refs/remotes/origin/pr/${n}` } : {}), prTitle: title, jobDir: dir, port: jobPort(n) })
  const key = keyOf(ctx, n, round)
  passed.delete(key)
  if (result.verdict === 'PASS' && before !== '' && (await headOf(ctx, job.worktree)) === before) passed.set(key, before)
  return result
}

// Passing gates of this process: a later job_advance review at the same HEAD reuses the result.
const passed = new Map<string, string>()
const keyOf = (ctx: Ctx, n: number, round: string): string => `${ctx.root}#${n}#${round}`
const headOf = async (ctx: Ctx, wt: string): Promise<string> => (await ctx.run(['git', '-C', wt, 'rev-parse', 'HEAD'])).stdout.trim()

// The HEAD sha of the last passing gate for this job round, if the HEAD did not move during it.
export const passedAt = (ctx: Ctx, n: number, round: string): string | undefined => passed.get(keyOf(ctx, n, round))

export const forgetGates = (): void => passed.clear()
