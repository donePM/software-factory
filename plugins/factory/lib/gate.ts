import { type Config, loadConfig, type StackRef } from './config.ts'
import { checkMessage } from './conventional.ts'
import { FactoryError } from './exec.ts'
import { TYPES_FIX, TYPES_MISSING_EXIT } from './stacks/claude-plugin.ts'
import { detectAll, resolveSteps, RUNNERS, STACKS } from './stacks/index.ts'
import type { Detection, ReadFile, Step, StepName } from './stacks/types.ts'
import { renderTexts, TEXTS_MODULE, TEXTS_SCRIPT } from './texts.ts'
import type { Ctx } from './types.ts'

// limitBase: the fastlane limit diffs from it instead of base. A Dependabot job gives its PR head: only the fastlane commits count.
export type GateInput = { worktree: string; round: string; base?: string; limitBase?: string; prTitle?: string; jobDir?: string; port?: number }
// A custom check of the config runs as a step with the name 'check' and the stack 'custom'.
type Run = Omit<Step, 'name'> & { name: StepName | 'check' }
export type StepResult = Run & { exitCode: number; ms: number; skipped?: string }
export type GateResult = {
  verdict: 'PASS' | 'FAIL'
  steps: StepResult[]
  // Only the commits that break Conventional Commits. Empty means all commits pass.
  badCommits: { sha: string; problem: string }[]
  title?: string
  protected: string[]
  scriptsChanged: string[]
  missingStacks: string[]
  // Problems of the host, not of the branch. The builder cannot fix them.
  host: string[]
  // Only round fastlane: each break of the diff limit. Not empty sends the job to the regular process.
  fastlaneLimit: string[]
  // Each static analysis baseline with more entries than at the merge base. A baseline may only shrink.
  baselineGrown: string[]
  report: string
}

const ORDER: StepName[] = ['install', 'format', 'lint', 'typecheck', 'build', 'test', 'audit']
const STEP_TIMEOUT_MS = 600000
// A start step serves the app and never ends. The script starts it in its own process group and passes when the port
// answers, or when the process still runs after 30 s. Then it stops the group: the process and its children.
// An early exit gives the exit code of the step.
// shortcut: nc checks only that the port is open, upgrade to an HTTP ready path when a stack needs it.
export const START_SCRIPT = [
  'set -m',
  '"$@" &',
  'pid=$!',
  'i=0',
  'while [ "$i" -lt 30 ]; do',
  '  if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; exit $?; fi',
  '  if [ -n "$PORT" ] && nc -z 127.0.0.1 "$PORT" 2>/dev/null; then break; fi',
  '  sleep 1; i=$((i + 1))',
  'done',
  'kill -TERM -- "-$pid" 2>/dev/null; sleep 1; kill -KILL -- "-$pid" 2>/dev/null',
  'exit 0',
].join('\n')
const START_TIMEOUT_MS = 60000
const ROUND = /^(round-[1-9][0-9]*|fastlane|merge|setup)$/
// Group 1 is the folder that reads the file. mise also reads .config/mise.toml, mise/config.toml, and mise.<env>.toml.
const RUNNER_FILE = /^(?:(.*?)\/)??(?:Makefile|GNUmakefile|makefile|\.npmrc|justfile|Taskfile\.yml|\.?mise(?:\.[^/]+)?\.toml|\.config\/mise\.toml|mise\/config\.toml|[^/]*\.mk)$/

// Ignored files that can change what the steps run, and ignored protected paths.
// A runner file counts only where the steps read it: the repo root and each stack path.
const isRunnerFile = (path: string, protectedPaths: string[], dirs: string[]): boolean => {
  if (protectedPaths.includes(path)) return true
  const m = RUNNER_FILE.exec(path)
  return m !== null && dirs.includes(m[1] ?? '.')
}

// Lists dirty entries and ignored runner files. Needs a clean committed tree: pushed content must be what the gate ran.
async function dirtyTree(ctx: Ctx, wt: string, protectedPaths: string[], dirs: string[]): Promise<string[]> {
  const entries = (out: string): string[] => out.split('\0').filter(e => e !== '')
  const dirty = entries(await git(ctx, wt, ['status', '--porcelain', '-z', '--untracked-files=all'])).map(e => e.slice(3))
  const ignored = entries(await git(ctx, wt, ['status', '--porcelain', '-z', '--ignored', '--untracked-files=all']))
    .filter(e => e.startsWith('!! '))
    .map(e => e.slice(3))
    .filter(f => isRunnerFile(f, protectedPaths, dirs))
    .map(f => `${f} (ignored)`)
  return [...dirty, ...ignored]
}

const rank = (n: StepName): number => {
  const i = ORDER.indexOf(n)
  return i < 0 ? ORDER.length : i
}

// Sorts by step name across all stacks (stable). A detection's `after` lists step names;
// each step of that detection moves behind the last step with one of those names.
export function planGate(steps: Step[], ds: Detection[] = []): Step[] {
  const out = steps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s.name) - rank(b.s.name) || a.i - b.i)
    .map(x => x.s)
  for (const d of ds) {
    for (const n of d.after ?? []) {
      const mine = out.filter(s => s.stack === d.stack)
      for (const s of mine) {
        const from = out.indexOf(s)
        let last = -1
        out.forEach((o, i) => {
          if (o.name === n && o.stack !== d.stack) last = i
        })
        if (last > from) {
          out.splice(from, 1)
          out.splice(last, 0, s)
        }
      }
    }
  }
  return out
}

const at = (path: string, name: string): string => (path === '.' ? name : `${path}/${name}`)

async function git(ctx: Ctx, wt: string, args: string[]): Promise<string> {
  const r = await ctx.run(['git', '-C', wt, ...args])
  if (r.exitCode !== 0) throw new FactoryError('git-failed', `git ${args[0]} failed: ${r.stderr.trim()}`)
  return r.stdout
}

function scriptsOf(text: string | null): string | null {
  if (text === null) return null
  try {
    const v: unknown = JSON.parse(text)
    const s = typeof v === 'object' && v !== null ? (v as Record<string, unknown>).scripts : undefined
    if (typeof s !== 'object' || s === null) return ''
    return JSON.stringify(Object.entries(s).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  } catch {
    return `invalid:${text}`
  }
}

export const countAttempts = (log: string | null): number => log?.split('\n').filter(l => l.startsWith('## Attempt ')).length ?? 0

async function readIfExists(ctx: Ctx, p: string): Promise<string | null> {
  return (await ctx.fs.exists(p)) ? ctx.fs.read(p) : null
}

async function scriptsChanged(ctx: Ctx, wt: string, ds: Detection[], base: ReadFile): Promise<string[]> {
  const out: string[] = []
  for (const d of ds) {
    for (const r of RUNNERS) {
      const f = at(d.path, r.file)
      if ((await readIfExists(ctx, `${wt}/${f}`)) !== (await base(f))) out.push(f)
    }
    const pkg = at(d.path, 'package.json')
    if (scriptsOf(await readIfExists(ctx, `${wt}/${pkg}`)) !== scriptsOf(await base(pkg))) out.push(pkg)
  }
  return [...new Set(out)]
}

function fixFor(step: Pick<Step, 'argv' | 'cwd' | 'stack'>, ds: Detection[], wt: string): string {
  const same = ds.filter(d => d.stack === step.stack)
  const exact = same.filter(d => (d.path === '.' ? wt : `${wt}/${d.path}`) === step.cwd)
  const stack = STACKS.find(s => s.id === step.stack)
  for (const d of [...exact, ...same]) {
    const hit = stack?.requires(d).find(r => r.cmd === step.argv[0])
    if (hit) return hit.fix
  }
  return `install ${step.argv[0]}`
}

// A plugin that commits the texts module gets it checked before its tests run: a stale module tests old text.
async function staleTexts(ctx: Ctx, wt: string, ds: Detection[]): Promise<string[]> {
  const out: string[] = []
  for (const d of ds.filter(x => x.stack === 'claude-plugin' && x.variant === 'plugin')) {
    const dir = d.path === '.' ? wt : `${wt}/${d.path}`
    const file = `${dir}/${TEXTS_MODULE}`
    if (!(await ctx.fs.exists(file))) continue
    if ((await ctx.fs.read(file)) !== (await renderTexts(ctx.fs, dir))) {
      out.push(`${at(d.path, TEXTS_MODULE)} differs from the agent, skill, and pipeline files. Run \`node ${at(d.path, TEXTS_SCRIPT)}\` and commit the file.`)
    }
  }
  return out
}

const USES = /^\s*(?:-\s+)?uses:\s*(['"]?)([^\s'"#]+)\1\s*(?:#.*)?$/
const PINNED = /^(\.\/|docker:\/\/)|@[0-9a-fA-F]{40}$/

// Lists each workflow `uses:` value that is not a full commit SHA: a moved tag or branch changes what CI runs.
// shortcut: line match, not a YAML parser; upgrade when a workflow uses multi-line or flow-style uses values
async function unpinnedActions(ctx: Ctx, wt: string): Promise<string[]> {
  const dir = '.github/workflows'
  const names = (await ctx.fs.list(`${wt}/${dir}`).catch(() => [])).filter(n => /\.ya?ml$/.test(n)).sort()
  const out: string[] = []
  for (const n of names) {
    for (const line of (await ctx.fs.read(`${wt}/${dir}/${n}`)).split('\n')) {
      const v = USES.exec(line)?.[2]
      if (v !== undefined && !PINNED.test(v)) out.push(`${dir}/${n}: ${v}`)
    }
  }
  return out
}

// shortcut: package.json, Cargo.toml, composer.json and pyproject.toml also hold the version of a bump, so only lock files
// and pure dependency lists count; upgrade when a fastlane adds a dependency without a lock file
const DEPENDENCY_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|Cargo\.lock|go\.mod|go\.sum|Gemfile|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile|Pipfile\.lock|requirements[^/]*\.txt)$/
const MIGRATION = /(^|\/)(migrations?|migrate)\//i

// Checks a fastlane diff against the limit of the config (default 3 files, 30 lines), and for migrations and dependency files.
// Protected paths fail every gate, so they are not a break of this limit.
async function fastlaneLimit(ctx: Ctx, wt: string, base: string, cfg: Config): Promise<string[]> {
  const maxFiles = cfg.fastlane?.maxFiles ?? 3
  const maxLines = cfg.fastlane?.maxLines ?? 30
  const rows = (await git(ctx, wt, ['diff', '--numstat', '--no-renames', '-z', `${base}...HEAD`])).split('\0').filter(r => r !== '')
  const out: string[] = []
  let lines = 0
  const files: string[] = []
  for (const row of rows) {
    const [added = '', deleted = '', ...rest] = row.split('\t')
    const path = rest.join('\t')
    files.push(path)
    // A binary file shows "-": it counts as a file, not as lines.
    lines += (Number(added) || 0) + (Number(deleted) || 0)
  }
  if (files.length > maxFiles) out.push(`${files.length} files changed. The limit is ${maxFiles}.`)
  if (lines > maxLines) out.push(`${lines} lines changed. The limit is ${maxLines}.`)
  for (const f of files) {
    if (MIGRATION.test(f)) out.push(`Migration changed: ${f}`)
    else if (DEPENDENCY_FILE.test(f)) out.push(`Dependency file changed: ${f}`)
  }
  return out
}

// shortcut: known baseline file names only; golangci-lint new-from-rev keeps no file. Upgrade when a stack writes another baseline.
const BASELINE = /(^|\/)(phpstan-baseline\.(neon|php)|psalm-baseline\.xml|\.?swiftlint[-.]baseline(\.json)?|\.?golangci[-.]baseline[^/]*)$/

// The entries of a baseline: the items of a JSON array, the sum of the PHPStan `count:` lines, else the non-empty lines.
// shortcut: no parser per format; upgrade when a baseline format counts its entries in another way
export function baselineSize(text: string): number {
  try {
    const v: unknown = JSON.parse(text)
    if (Array.isArray(v)) return v.length
  } catch {
    // Not JSON: count lines below.
  }
  const counts = [...text.matchAll(/^\s*count:\s*(\d+)\s*$/gm)].map(m => Number(m[1]))
  if (counts.length > 0) return counts.reduce((a, b) => a + b, 0)
  return text.split('\n').filter(l => l.trim() !== '').length
}

// Compares each changed baseline with the merge base. A new baseline is the introduction, not a growth.
async function grownBaselines(ctx: Ctx, wt: string, base: string, changed: string[]): Promise<string[]> {
  const files = changed.filter(f => BASELINE.test(f))
  if (files.length === 0) return []
  const mb = (await git(ctx, wt, ['merge-base', base, 'HEAD'])).trim() || base
  const out: string[] = []
  for (const f of files) {
    const now = await readIfExists(ctx, `${wt}/${f}`)
    const old = await ctx.run(['git', '-C', wt, 'show', `${mb}:${f}`])
    if (now === null || old.exitCode !== 0) continue
    const [a, b] = [baselineSize(old.stdout), baselineSize(now)]
    if (b > a) out.push(`${f} grew from ${a} to ${b} entries.`)
  }
  return out
}

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')

export async function runGate(ctx: Ctx, input: GateInput): Promise<GateResult> {
  if (!ROUND.test(input.round)) {
    throw new FactoryError('bad-round', `round "${input.round}" is not valid`, 'Use round-<n>, fastlane, merge or setup.')
  }
  const wt = input.worktree
  const cfg = await loadConfig(ctx)
  const all = await detectAll(ctx, wt)
  const refs: StackRef[] = cfg.stacks
  const ds = refs.length === 0 ? all : all.filter(d => refs.some(r => r.id === d.stack && r.path === d.path))
  const { base } = input
  const read: ReadFile = async rel => {
    if (base !== undefined) {
      const r = await ctx.run(['git', '-C', wt, 'show', `${base}:${rel}`])
      return r.exitCode === 0 ? r.stdout : null
    }
    return readIfExists(ctx, `${ctx.root}/${rel}`)
  }
  const missingStacks = refs.filter(r => !all.some(d => d.stack === r.id && d.path === r.path)).map(r => `${r.id} ${r.path}`)
  // shortcut: script files of a check are not protected by default, upgrade when operators forget to protect them
  const checks: Run[] = (cfg.checks ?? []).map(c => ({ name: 'check', argv: ['sh', '-c', c], cwd: wt, source: 'config', stack: 'custom' }))
  // A default start step serves the app for the probe and the UI review; it never ends, so the gate skips it.
  const own = planGate(await resolveSteps(ctx, wt, read, refs, ds), ds).filter(s => s.name !== 'start' || s.source !== 'default')
  const planned: Run[] = [...own, ...checks]
  const stale = await staleTexts(ctx, wt, ds)
  const unpinned = await unpinnedActions(ctx, wt)

  // A detection this machine cannot run (swift app without full Xcode) skips its steps: not runnable here, not red.
  const blocked: { d: Detection; reason: string }[] = []
  for (const d of ds) {
    const reason = (await STACKS.find(x => x.id === d.stack)?.runnable?.(ctx, d)) ?? null
    if (reason !== null) blocked.push({ d, reason })
  }

  const steps: StepResult[] = []
  const outputs: string[] = []
  const engine: string[] = []
  const host: string[] = []
  for (const s of planned) {
    const skip = blocked.find(b => b.d.stack === s.stack && (b.d.path === '.' ? wt : `${wt}/${b.d.path}`) === s.cwd)
    if (skip !== undefined) {
      steps.push({ ...s, exitCode: 0, ms: 0, skipped: skip.reason })
      continue
    }
    const t0 = ctx.now().getTime()
    const start = s.name === 'start'
    const opts = { cwd: s.cwd, timeoutMs: start ? START_TIMEOUT_MS : STEP_TIMEOUT_MS }
    const argv = start ? ['sh', '-c', START_SCRIPT, 'sh', ...s.argv] : s.argv
    const r = await ctx.run(argv, start && input.port !== undefined ? { ...opts, env: { PORT: String(input.port) } } : opts)
    steps.push({ ...s, exitCode: r.exitCode, ms: ctx.now().getTime() - t0 })
    if (s.stack === 'claude-plugin' && s.name === 'typecheck') {
      const m = /engine types: used (\S+|committed \S+), wanted (\S+)/.exec(r.stdout)
      const committed = m?.[1]?.startsWith('committed ') ? m[1].slice('committed '.length) : undefined
      if (m && committed) engine.push(`Engine types: committed \`${committed}\`. Note: no bundled types exist for \`claude --version\` ${m[2]}, so the gate used the committed file.`)
      else if (m) engine.push(m[1] === m[2] ? `Engine types: ${m[1]}.` : `Engine types: ${m[1]}. Note: \`claude --version\` is ${m[2]}, so the gate used the types of ${m[1]}.`)
      if (r.exitCode === TYPES_MISSING_EXIT) {
        const wanted = /engine types not found for ([^,\s]+),/.exec(r.stderr)?.[1] ?? 'unknown'
        host.push(`${s.name} (${s.stack}): engine types not found for ${wanted}. Found: none. ${TYPES_FIX}`)
      }
    }
    outputs.push(`### ${s.name} (${s.stack}): ${s.argv.join(' ')}\nexit ${r.exitCode}\n${r.stdout}${r.stderr}`)
  }

  const commits: GateResult['badCommits'] = []
  let prot: string[] = []
  let dirty: string[] = []
  let runnerFiles: string[] = []
  let limit: string[] = []
  let grown: string[] = []
  if (base !== undefined) {
    dirty = await dirtyTree(ctx, wt, cfg.protectedPaths, ['.', ...ds.map(d => d.path)])
    const log = await git(ctx, wt, ['log', '--first-parent', '--no-merges', '--format=%H%x00%B%x1e', `${base}..HEAD`])
    for (const rec of log.split('\x1e')) {
      const [sha, msg = ''] = rec.replace(/^\n/, '').split('\0')
      if (sha === undefined || sha.trim() === '') continue
      const problem = checkMessage(msg.trim())
      if (problem !== null) commits.push({ sha: sha.trim(), problem })
    }
    const changed = (await git(ctx, wt, ['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`])).split('\0').filter(l => l !== '')
    prot = changed.filter(f => cfg.protectedPaths.includes(f))
    runnerFiles = changed.filter(f => RUNNER_FILE.test(f))
    grown = await grownBaselines(ctx, wt, base, changed)
    if (input.round === 'fastlane') limit = await fastlaneLimit(ctx, wt, input.limitBase ?? base, cfg)
  }
  const titleProblem = input.prTitle === undefined ? null : checkMessage(input.prTitle)
  const changedScripts = [...new Set([...(await scriptsChanged(ctx, wt, ds, read)), ...runnerFiles])]

  const red = steps.filter(s => s.exitCode !== 0)
  // Untested code must not pass: when every step was skipped as not runnable, no step ran.
  const noneRan = steps.length > 0 && steps.every(s => s.skipped !== undefined)
  // A job gate needs the configured stacks: with none, a branch could drop a stack and its checks.
  const noStacks = input.jobDir !== undefined && refs.length === 0
  const verdict = red.length + stale.length + unpinned.length + commits.length + prot.length + dirty.length + changedScripts.length + missingStacks.length + limit.length + grown.length > 0 || steps.length === 0 || noneRan || titleProblem !== null || noStacks ? 'FAIL' : 'PASS'

  const lines: string[] = [`VERDICT: ${verdict}`, '', '## Summary', '']
  const skipped = steps.filter(s => s.skipped !== undefined).length
  lines.push(`${steps.length - red.length - skipped} of ${steps.length} steps passed${skipped > 0 ? `, ${skipped} skipped` : ''}. Round: ${input.round}.`, '')
  lines.push('| Step | Stack | Command | Exit | Duration |', '| --- | --- | --- | --- | --- |')
  for (const s of steps) {
    const exit = s.skipped === undefined ? `${s.exitCode} | ${s.ms} ms` : 'skipped | -'
    lines.push(`| ${s.name} | ${s.stack} | \`${cell(s.name === 'check' ? (s.argv[2] ?? '') : s.argv.join(' '))}\` | ${exit} |`)
  }
  if (engine.length > 0) lines.push('', ...engine)
  for (const s of red) if (s.exitCode === 127 && s.name !== 'check') lines.push('', `Missing tool for ${s.name}: ${fixFor(s, ds, wt)}`)
  if (host.length > 0) lines.push('', '## Host problem', ...host.map(h => `- ${h}`))
  if (blocked.length > 0) lines.push('', '## Not runnable here', ...blocked.map(b => `- ${b.d.stack} ${b.d.path}: ${b.reason}`))
  if (stale.length > 0) lines.push('', '## Generated files', ...stale.map(s => `- ${s}`))
  if (unpinned.length > 0) lines.push('', '## Unpinned actions', ...unpinned.map(u => `- ${u}`))
  if (commits.length > 0) {
    lines.push('', '## Commits')
    for (const c of commits) lines.push(`- ${c.sha.slice(0, 12)}: ${c.problem}`)
  }
  if (titleProblem !== null) lines.push('', '## PR title', `- ${titleProblem}`)
  if (prot.length > 0) lines.push('', '## Protected paths', ...prot.map(p => `- ${p}`))
  if (dirty.length > 0) lines.push('', '## Working tree', ...dirty.map(d => `- ${d}`))
  if (missingStacks.length > 0) lines.push('', '## Stacks not detected', ...missingStacks.map(m => `- ${m}`))
  if (noneRan) lines.push('', '## No step ran', '- Every step was skipped as not runnable here. Fix: install the missing tool (for swift, full Xcode) or run the gate on a machine that has it.')
  if (steps.length === 0) lines.push('', '## No steps', '- No step ran.')
  if (noStacks) lines.push('', '## No stacks', '- .factory/config.json lists no stacks. Run /factory:setup to write them.')
  if (changedScripts.length > 0) lines.push('', '## Scripts changed', ...changedScripts.map(p => `- ${p}`))
  if (limit.length > 0) lines.push('', '## Fastlane limit', ...limit.map(l => `- ${l}`))
  if (grown.length > 0) lines.push('', '## Baseline grown', ...grown.map(g => `- ${g}`), '- Fix the new findings. A baseline may only shrink.')
  const report = `${lines.join('\n')}\n`

  const dir = input.jobDir === undefined ? `${ctx.root}/.factory/gate/setup` : `${input.jobDir}/${input.round}`
  const logPath = `${dir}/checks.log`
  const old = await readIfExists(ctx, logPath)
  const k = 1 + countAttempts(old)
  await ctx.fs.write(`${dir}/checks.md`, report)
  await ctx.fs.write(logPath, `${old ?? ''}## Attempt ${k}\n\n${outputs.join('\n\n')}\n\n`)

  const result: GateResult = { verdict, steps, badCommits: commits, protected: prot, scriptsChanged: changedScripts, missingStacks, host, fastlaneLimit: limit, baselineGrown: grown, report }
  if (titleProblem !== null) result.title = titleProblem
  return result
}
