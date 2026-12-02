import type { StackRef } from '../config.ts'
import { FactoryError } from '../exec.ts'
import type { Ctx } from '../types.ts'
import { claudePlugin } from './claude-plugin.ts'
import { dotnet } from './dotnet.ts'
import { go } from './go.ts'
import { node } from './node.ts'
import { php } from './php.ts'
import { python } from './python.ts'
import { rust } from './rust.ts'
import { swift } from './swift.ts'
import type { Detection, ReadFile, Stack, Step, StepName } from './types.ts'

export const STACKS: Stack[] = [claudePlugin, node, php, go, rust, python, swift, dotnet]

const STEP_ORDER: StepName[] = ['install', 'format', 'lint', 'typecheck', 'build', 'test', 'audit', 'start']

export async function listFiles(ctx: Ctx, repo: string): Promise<string[]> {
  const r = await ctx.run(['git', '-C', repo, 'ls-files', '--cached', '--others', '--exclude-standard'])
  if (r.exitCode !== 0) throw new FactoryError('git-failed', `git ls-files failed: ${r.stderr.trim()}`)
  return r.stdout.split('\n').filter(l => l !== '')
}

export async function detectAll(ctx: Ctx, repo: string): Promise<Detection[]> {
  const files = await listFiles(ctx, repo)
  const out: Detection[] = []
  for (const s of STACKS) out.push(...(await s.detect(ctx, repo, files)))
  return out
}

const join = (repo: string, p: string): string => (p === '.' ? repo : `${repo}/${p}`)

const at = (path: string, name: string): string => (path === '.' ? name : `${path}/${name}`)

// The lines below a head line, up to the next line that matches end.
const block = (text: string, head: RegExp, end: RegExp): string[] => {
  const out: string[] = []
  let inside = false
  for (const l of text.split('\n')) {
    if (end.test(l)) inside = head.test(l)
    else if (inside) out.push(l)
  }
  return out
}

type Runner = { file: string; has: (text: string, name: string) => boolean; argv: (name: string) => string[] }

// shortcut: line match, not a YAML/TOML parser; upgrade when a repo uses flow style or multi-line keys
export const RUNNERS: Runner[] = [
  { file: 'Makefile', has: (t, n) => new RegExp(`^${n}:`, 'm').test(t), argv: n => ['make', '-f', 'Makefile', n] },
  { file: 'justfile', has: (t, n) => new RegExp(`^@?${n}(\\s[^:=]*)?:(?!=)`, 'm').test(t), argv: n => ['just', '--justfile', 'justfile', n] },
  {
    file: 'Taskfile.yml',
    has: (t, n) => {
      const lines = block(t, /^tasks:\s*(#.*)?$/, /^[^\s#]/)
      const indent = lines.find(l => /^\s+[^\s#]/.test(l))?.match(/^\s+/)?.[0]
      return indent !== undefined && lines.some(l => l.startsWith(`${indent}${n}:`))
    },
    argv: n => ['task', '--taskfile', 'Taskfile.yml', n],
  },
  {
    file: 'mise.toml',
    has: (t, n) =>
      new RegExp(`^\\s*\\[tasks\\.("?)${n}\\1\\]`, 'm').test(t) ||
      block(t, /^\s*\[tasks\]/, /^\s*\[/).some(l => new RegExp(`^\\s*${n}\\s*=`).test(l)),
    argv: n => ['mise', 'run', n],
  },
]

export async function resolveSteps(
  ctx: Ctx,
  repo: string,
  read: ReadFile,
  refs: StackRef[],
  ds: Detection[],
): Promise<Step[]> {
  const out: Step[] = []
  const seen = new Set<string>()
  const add = (s: Step): void => {
    const key = JSON.stringify([s.argv, s.cwd])
    if (seen.has(key)) return
    seen.add(key)
    out.push(s)
  }
  for (const d of ds) {
    const stack = STACKS.find(s => s.id === d.stack)
    if (!stack) continue
    const ref = refs.find(r => r.id === d.stack && r.path === d.path)
    // A stack step's cwd is relative to the repo; every source resolves it the same way.
    const own = (await stack.steps(ctx, read, d)).map(s => ({ ...s, cwd: join(repo, s.cwd) }))
    const names = own.map(s => s.name)
    for (const n of STEP_ORDER) if (ref?.steps?.[n] !== undefined && !names.includes(n)) names.push(n)
    const texts: [Runner, string | null][] = []
    for (const r of RUNNERS) texts.push([r, await read(at(d.path, r.file))])
    const cwd = join(repo, d.path)
    for (const name of names) {
      const cmd = ref?.steps?.[name]
      const runner = texts.find(([r, t]) => t !== null && r.has(t, name))?.[0]
      if (cmd !== undefined) {
        add({ name, argv: ['sh', '-c', cmd], cwd, source: 'config', stack: d.stack })
      } else if (runner !== undefined) {
        add({ name, argv: runner.argv(name), cwd, source: 'runner', stack: d.stack })
      } else {
        for (const s of own) if (s.name === name) add(s)
      }
    }
  }
  return out
}
