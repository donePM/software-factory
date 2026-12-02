import { repoFromUrl } from './github.ts'
import type { StackRef } from './config.ts'
import { detectAll, STACKS } from './stacks/index.ts'
import type { ToolReq } from './stacks/types.ts'
import type { Ctx } from './types.ts'

export type Check = { check: string; ok: boolean; detail: string; fix?: string }

const LOGIN = '! gh auth login --web'

export const first = (text: string): string => text.trim().split('\n')[0] ?? ''

async function tool(ctx: Ctx, name: string): Promise<Check> {
  const r = await ctx.run([name, '--version'])
  if (r.exitCode === 0) return { check: name, ok: true, detail: first(r.stdout) }
  return { check: name, ok: false, detail: `${name} is not installed`, fix: `brew install ${name}` }
}

// The detection version key of each tool that a version manager installs. Other tools have no version check.
const RUNTIMES: Record<string, string> = { node: 'node', php: 'php', go: 'go', python3: 'python' }
const MISE_FILES = ['mise.toml', '.mise.toml', '.tool-versions']

type Version = [number, number]

const versionsIn = (text: string): Version[] =>
  [...text.matchAll(/(\d+)(?:\.(\d+))?/g)].map(m => [Number(m[1]), Number(m[2] ?? 0)])

const older = (a: Version, b: Version): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

// shortcut: the lowest version in the wanted text is the minimum (^8.2 || ^9.0 -> 8.2), no range parser; upgrade when a repo needs an upper bound.
export function tooOld(installed: string, wanted: string): string | null {
  const have = /(\d+)\.(\d+)/.exec(installed)
  const want = versionsIn(wanted).reduce<Version | null>((low, v) => (low === null || older(v, low) ? v : low), null)
  if (have === null || want === null) return null
  const v: Version = [Number(have[1]), Number(have[2])]
  return older(v, want) ? `${v[0]}.${v[1]}` : null
}

async function req(ctx: Ctx, r: ToolReq, wanted: string | undefined, mise: boolean): Promise<Check> {
  const res = await ctx.run([r.cmd, ...r.versionArgs])
  const check = r.cmd === 'sh' ? 'engine types' : r.cmd
  const fix = mise && r.cmd in RUNTIMES ? 'mise install' : r.fix
  if (res.exitCode !== 0) return { check, ok: false, detail: `${check} is not available`, fix }
  const detail = first(res.stdout) || 'ok'
  const old = wanted === undefined ? null : tooOld(detail, wanted)
  if (old !== null) return { check, ok: false, detail: `${check} ${old} is older than ${wanted}`, fix }
  return { check, ok: true, detail }
}

async function usesMise(ctx: Ctx): Promise<boolean> {
  for (const f of MISE_FILES) if (await ctx.fs.exists(`${ctx.root}/${f}`)) return true
  return false
}

async function stackChecks(ctx: Ctx, stacks: StackRef[]): Promise<Check[]> {
  let found
  try {
    found = await detectAll(ctx, ctx.root)
  } catch (e) {
    return [{ check: 'stacks', ok: false, detail: `stack detection failed: ${(e as Error).message}`, fix: 'Run the factory inside a git repository.' }]
  }
  const mise = await usesMise(ctx)
  const out: Check[] = []
  const seen = new Set<string>()
  for (const d of found) {
    if (stacks.length > 0 && !stacks.some(s => s.id === d.stack && s.path === d.path)) continue
    const stack = STACKS.find(s => s.id === d.stack)
    for (const r of stack?.requires(d) ?? []) {
      const key = JSON.stringify([r.cmd, r.versionArgs])
      if (seen.has(key)) continue
      seen.add(key)
      const versionKey = RUNTIMES[r.cmd]
      out.push(await req(ctx, r, versionKey === undefined ? undefined : d.versions[versionKey], mise))
    }
  }
  return out
}

// text: the output of `gh auth status`. Fine-grained tokens show no scope line, so only a listed scope set can miss a scope.
export function lacksScope(text: string, scope: string): boolean {
  const scopes = /Token scopes:(.*)/.exec(text)?.[1]
  return scopes !== undefined && !scopes.split(',').map(s => s.trim().replace(/^'|'$/g, '')).includes(scope)
}

type Auth = { check: Check; text: string; login: string }

async function auth(ctx: Ctx): Promise<Auth> {
  const r = await ctx.run(['gh', 'auth', 'status'])
  const text = `${r.stdout}\n${r.stderr}`
  const login = /account (\S+)/.exec(text)?.[1] ?? 'unknown'
  const out = (check: Check): Auth => ({ check, text, login })
  if (r.exitCode !== 0) {
    if (/not logged in/i.test(text)) return out({ check: 'gh auth', ok: false, detail: 'gh is not logged in', fix: LOGIN })
    return out({ check: 'gh auth', ok: false, detail: `gh auth status failed: ${first(text)}`, fix: 'Wait a moment. Then run setup again.' })
  }
  if (lacksScope(text, 'repo')) {
    return out({ check: 'gh auth', ok: false, detail: `${login} has no repo scope`, fix: 'gh auth refresh -s repo' })
  }
  return out({ check: 'gh auth', ok: true, detail: `logged in as ${login}` })
}

function projectScope({ text, login }: Auth): Check {
  if (lacksScope(text, 'project')) {
    return { check: 'project scope', ok: false, detail: `${login} has no project scope`, fix: 'gh auth refresh -s project' }
  }
  return { check: 'project scope', ok: true, detail: `${login} has the project scope` }
}

async function origin(ctx: Ctx): Promise<Check> {
  const r = await ctx.run(['git', 'remote', 'get-url', 'origin'])
  const url = r.stdout.trim()
  if (r.exitCode !== 0 || url === '') {
    return { check: 'origin', ok: false, detail: 'no origin remote', fix: 'git remote add origin <GitHub URL>' }
  }
  try {
    return { check: 'origin', ok: true, detail: repoFromUrl(url) }
  } catch {
    return { check: 'origin', ok: false, detail: `origin is not a GitHub URL: ${url}`, fix: 'Point origin at a GitHub repository.' }
  }
}

export const WIKI_TIMEOUT_MS = 30_000
// The empty helper drops the helpers of the user, so git asks only gh for the credentials.
export const WIKI_GIT = ['git', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']
const WIKI_RUN = { env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: WIKI_TIMEOUT_MS }

function parseWikiOn(stdout: string): boolean {
  try {
    return (JSON.parse(stdout) as { hasWikiEnabled?: unknown }).hasWikiEnabled === true
  } catch {
    return false
  }
}

// undefined: gh repo view failed, so the state is not known.
export async function wikiOn(ctx: Ctx, repo: string): Promise<boolean | undefined> {
  const view = await ctx.run(['gh', 'repo', 'view', repo, '--json', 'hasWikiEnabled'])
  return view.exitCode === 0 ? parseWikiOn(view.stdout) : undefined
}

export async function wikiCheck(ctx: Ctx, repo: string): Promise<Check> {
  const page = `https://github.com/${repo}/wiki`
  const view = await ctx.run(['gh', 'repo', 'view', repo, '--json', 'hasWikiEnabled'])
  if (view.exitCode !== 0) {
    return { check: 'wiki', ok: false, detail: `gh repo view failed: ${first(view.stderr)}`, fix: 'Wait a moment. Then run setup again.' }
  }
  if (!parseWikiOn(view.stdout)) {
    return { check: 'wiki', ok: false, detail: `the wiki of ${repo} is off`, fix: `Run gh repo edit ${repo} --enable-wiki. Then open ${page} and create the first page.` }
  }
  const url = `https://github.com/${repo}.wiki.git`
  // shortcut: a failed ls-remote means "repo missing" and a failed push means "no push access", upgrade when git errors get a stable format.
  const ls = await ctx.run([...WIKI_GIT, 'ls-remote', url], WIKI_RUN)
  if (ls.exitCode !== 0) {
    return { check: 'wiki', ok: false, detail: `the wiki repo of ${repo} does not exist: ${first(ls.stderr)}`, fix: `Open ${page} and create the first page.` }
  }
  // A public wiki passes ls-remote without credentials. The dry-run push sends no objects and creates no ref.
  const push = await ctx.run([...WIKI_GIT, '-C', ctx.root, 'push', '--dry-run', '--no-verify', url, 'HEAD:refs/heads/factory-wiki-check'], WIKI_RUN)
  if (push.exitCode !== 0) {
    return { check: 'wiki', ok: false, detail: `git cannot push to the wiki of ${repo}: ${first(push.stderr)}`, fix: `Run gh auth status. gh must be logged in with the repo scope and you need write access to ${repo}. Then run setup again.` }
  }
  return { check: 'wiki', ok: true, detail: `the wiki of ${repo} is ready` }
}

export async function doctor(ctx: Ctx, stacks: StackRef[], project = false, wiki = false): Promise<Check[]> {
  const git = await tool(ctx, 'git')
  if (!git.ok) return [git]
  const gh = await tool(ctx, 'gh')
  const checks = [git, gh]
  if (gh.ok) {
    const a = await auth(ctx)
    checks.push(a.check)
    if (project && a.check.ok) checks.push(projectScope(a))
  }
  const o = await origin(ctx)
  checks.push(o)
  if (wiki && gh.ok && o.ok) checks.push(await wikiCheck(ctx, o.detail))
  checks.push(...(await stackChecks(ctx, stacks)))
  return checks
}
