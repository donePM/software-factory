import { ensureAnalysisTicket, missingAnalysis } from './analysis.ts'
import { type SweepReport, sweep } from './cleanup.ts'
import { type Check, doctor, first, wikiCheck, wikiOn } from './doctor.ts'
import { type Config, configPath, defaultConfig, LANGUAGE_ERROR, loadConfig, migrate, planMigration, validLanguage, writeConfig } from './config.ts'
import { FactoryError } from './exec.ts'
import { planGate } from './gate.ts'
import { detectAll, resolveSteps } from './stacks/index.ts'
import type { Detection, Step } from './stacks/types.ts'
import { githubTracker, repoFromUrl } from './github.ts'
import { labelSet } from './labels.ts'
import type { Migration } from './migrations/index.ts'
import { connectProject, type ProjectReport } from './project.ts'
import { planRepoFiles, type RepoFile, type SkippedFile, writeRepoFiles } from './repofiles.ts'
import type { StandardCheck } from './tracker.ts'
import type { Ctx } from './types.ts'

export type SetupInput = {
  apply: boolean
  baseBranch?: string
  concurrency?: number
  migrations?: Migration[]
  project?: boolean
  language?: string
  docs?: 'docs' | 'wiki'
  // SPDX key of the LICENSE to create, or none. Without it setup creates no LICENSE and asks.
  license?: string
}
export type SetupReport = {
  checks: Check[]
  config?: Config
  applied: boolean
  reason?: string
  created: boolean
  migrated: string[]
  standard: StandardCheck[]
  files: RepoFile[]
  // The files that setup cannot plan now, for example tests.yml after a failed action pin lookup.
  skipped: SkippedFile[]
  askLicense: boolean
  labels: number
  gitignore: boolean
  sweep: SweepReport
  next: string[]
  askProject: boolean
  askLanguage: boolean
  askDocs: boolean
  enableWiki: boolean
  wiki?: Check
  project?: ProjectReport
  // The stacks without strict static analysis, and on apply the ticket that introduces it.
  analysis?: { missing: string[]; number?: number; created?: boolean }
}

export const GITIGNORE = '*\n!.gitignore\n!config.json\n!checks.local.ts\n'

async function originUrl(ctx: Ctx): Promise<string> {
  const r = await ctx.run(['git', 'remote', 'get-url', 'origin'])
  return r.stdout.trim().replace(/\.git$/, '')
}

async function defaultBranch(ctx: Ctx): Promise<string> {
  const r = await ctx.run(['git', 'symbolic-ref', 'refs/remotes/origin/HEAD'])
  const name = r.stdout.trim().replace(/^refs\/remotes\/origin\//, '')
  return r.exitCode === 0 && name !== '' ? name : 'main'
}

// The gate steps of the configured stacks for tests.yml, with a cwd relative to the repo. A broken stack file gives no steps: doctor and the gate report it.
async function ciSteps(ctx: Ctx, refs: Config['stacks'], found: Detection[]): Promise<Step[]> {
  const ds = found.filter(d => refs.some(r => r.id === d.stack && r.path === d.path))
  const read = async (rel: string) => ((await ctx.fs.exists(`${ctx.root}/${rel}`)) ? ctx.fs.read(`${ctx.root}/${rel}`) : null)
  return planGate(await resolveSteps(ctx, '.', read, refs, ds).catch(() => []), ds)
}

// The detected tool versions of the configured stacks for the setup actions of tests.yml. The first stack with a version wins.
function ciVersions(refs: Config['stacks'], found: Detection[]): Record<string, string> {
  const ds = found.filter(d => refs.some(r => r.id === d.stack && r.path === d.path))
  return Object.assign({}, ...ds.map(d => d.versions).reverse())
}

export async function setup(ctx: Ctx, input: SetupInput): Promise<SetupReport> {
  if (input.language !== undefined && !validLanguage(input.language)) throw new FactoryError('bad-input', LANGUAGE_ERROR)
  const found = await detectAll(ctx, ctx.root).catch(() => []) // doctor reports a failed detection
  const stacks: Config['stacks'] = found.map(d => ({ id: d.stack, path: d.path }))
  const checks = await doctor(ctx, stacks)
  const empty = { files: [], skipped: [], askLicense: false, created: false, enableWiki: false, migrated: [], standard: [], labels: 0, gitignore: false, sweep: { removed: [], kept: [], finished: [], docs: [] } }
  if (checks.some(c => !c.ok)) {
    const failed = checks.filter(c => !c.ok)
    const reason = `checks failed: ${failed.map(c => c.check).join(', ')}`
    return { checks, applied: false, reason, ...empty, next: failed.map(c => c.fix ?? c.detail), askProject: false, askLanguage: false, askDocs: false }
  }

  const path = configPath(ctx.root)
  const exists = await ctx.fs.exists(path)
  let migrated: string[] = []
  let cfg: Config
  if (!exists) {
    cfg = defaultConfig(await originUrl(ctx), input.baseBranch ?? (await defaultBranch(ctx)), stacks)
  } else if (input.apply) {
    migrated = (await migrate(ctx, input.migrations)).applied
    cfg = await loadConfig(ctx)
  } else {
    const plan = await planMigration(ctx, input.migrations)
    cfg = plan.config
    migrated = plan.applied
  }
  const stored = JSON.stringify(cfg)
  const askProject = !exists || cfg.project === undefined
  const askLanguage = !exists || cfg.language === undefined
  const askDocs = !exists || cfg.docs === undefined
  if (input.concurrency !== undefined) cfg.concurrency = input.concurrency
  if (input.baseBranch !== undefined) cfg.baseBranch = input.baseBranch
  if (input.project !== undefined) cfg.project = { ...cfg.project, enabled: input.project }
  if (input.language !== undefined) cfg.language = input.language
  if (input.docs === 'docs') cfg.docs = { target: 'docs', path: cfg.docs?.path ?? 'docs/' }
  if (input.docs === 'wiki') cfg.docs = { target: 'wiki' }
  const repo = repoFromUrl(cfg.tracker.url)
  const enableWiki = cfg.docs?.target === 'wiki' && (await wikiOn(ctx, repo)) === false
  const lacking = await missingAnalysis(ctx, found.filter(d => cfg.stacks.some(r => r.id === d.stack && r.path === d.path)))
  const missing = lacking.map(d => `${d.stack} in ${d.path}`)
  if (!input.apply) {
    const standard = await githubTracker(ctx, repo).applyStandard(false, cfg.baseBranch)
    const plan = await planRepoFiles(ctx, repo, cfg.stacks, input.license, cfg.baseBranch, await ciSteps(ctx, cfg.stacks, found), ciVersions(cfg.stacks, found))
    return { checks, config: cfg, applied: false, ...empty, migrated, standard, files: plan.files, skipped: plan.skipped, askLicense: plan.askLicense, labels: labelSet().length, next: ['Run setup again with apply true.'], askProject, askLanguage, askDocs, enableWiki, ...(missing.length > 0 ? { analysis: { missing } } : {}) }
  }

  const plan = await planRepoFiles(ctx, repo, cfg.stacks, input.license, cfg.baseBranch, await ciSteps(ctx, cfg.stacks, found), ciVersions(cfg.stacks, found))
  const created = !exists
  if (created || JSON.stringify(cfg) !== stored) await writeConfig(ctx, cfg)
  const ignorePath = `${ctx.root}/.factory/.gitignore`
  if (!(await ctx.fs.exists(ignorePath)) || (await ctx.fs.read(ignorePath)) !== GITIGNORE) {
    await ctx.fs.write(ignorePath, GITIGNORE)
  }
  const tracker = githubTracker(ctx, repo)
  const labels = labelSet()
  await tracker.ensureLabels(labels)
  const standard = await tracker.applyStandard(true, cfg.baseBranch)
  const files = await writeRepoFiles(ctx, plan.files)
  const swept = await sweep(ctx, tracker)
  const ticket = await ensureAnalysisTicket(tracker, lacking)
  const next = ['Commit .factory/config.json (chore(factory): add factory config).', 'Run the gate once on the base branch.']
  if (files.length > 0) next.splice(1, 0, `Commit the new project files ${files.map(f => f.path).join(', ')} (chore: add common project files).`)
  for (const s of plan.skipped) next.push(`Setup skipped ${s.path}: ${s.detail}. ${s.fix}`)
  if (ticket !== undefined) next.push(`Issue #${ticket.number} introduces the static analysis of ${missing.join(', ')}. It goes through the pipeline like any ticket.`)
  const edit = enableWiki ? await ctx.run(['gh', 'repo', 'edit', repo, '--enable-wiki']) : undefined
  const wiki = edit !== undefined && edit.exitCode !== 0
    ? { check: 'wiki', ok: false, detail: `gh repo edit failed: ${first(edit.stderr)}`, fix: `You need admin rights to turn on the wiki. Open https://github.com/${repo}/settings and turn on Wikis. Then run setup again.` }
    : cfg.docs?.target === 'wiki' ? await wikiCheck(ctx, repo) : undefined
  if (wiki !== undefined && !wiki.ok && wiki.fix !== undefined) next.push(wiki.fix)
  const report = { checks, config: cfg, applied: true, created, migrated, standard, files, skipped: plan.skipped, askLicense: plan.askLicense, labels: labels.length, gitignore: true, sweep: swept, next, askProject, askLanguage, askDocs, enableWiki: edit?.exitCode === 0, wiki, ...(ticket !== undefined ? { analysis: { missing, ...ticket } } : {}) }
  if (cfg.project?.enabled !== true) return report
  const project = await connectProject(ctx, tracker, cfg.project.number)
  if (project.number !== undefined && project.number !== cfg.project.number) {
    cfg.project = { ...cfg.project, number: project.number }
    await writeConfig(ctx, cfg)
  }
  return { ...report, project }
}
