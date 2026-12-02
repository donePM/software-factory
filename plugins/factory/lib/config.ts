import { FactoryError, must } from './exec.ts'
import { type Migration, migrations } from './migrations/index.ts'
import { CONFIG_SCHEMA, CONFIG_VERSION, type ConfigEntry, isObj } from './config-schema.ts'
import type { Ctx, Model, Reviewer, StepName } from './types.ts'

export { CONFIG_VERSION, LANGUAGE_ERROR, validLanguage } from './config-schema.ts'

export type StackRef = { id: string; path: string; steps?: Partial<Record<StepName, string>> }
type Models = Partial<Record<Reviewer, Model>>
export type Config = {
  version: number
  tracker: { type: 'github'; url: string }
  concurrency: number
  maxRounds: number
  baseBranch: string
  // regenerate: generated file -> shell command that writes it, for a mechanical sync conflict.
  merge: { method: 'merge'; auto?: boolean; regenerate?: Record<string, string> }
  repo: { standard: number }
  stacks: StackRef[]
  routing: Record<'low' | 'medium' | 'high', Models>
  surfaces: Record<string, Models>
  protectedPaths: string[]
  // Shell commands that the gate runs in the worktree after the stack steps.
  checks?: string[]
  project?: { enabled: boolean; number?: number }
  language?: string
  docs?: { target: 'docs' | 'wiki'; path?: string }
  // hold false: a job in approved or needs-human does not hold new issues.
  queue?: { hold?: boolean }
  // The diff limit of the fastlane gate.
  fastlane?: { maxFiles?: number; maxLines?: number }
  // The design rounds of a ui-new job before it goes to the human.
  design?: { maxRounds?: number }
  // Logins whose fork PRs run on this machine.
  trustedBots?: string[]
}

// Sets a dotted key. Creates the missing parent objects, so the key order follows the schema.
function put(obj: Record<string, unknown>, key: string, v: unknown): void {
  const parts = key.split('.')
  const last = parts.pop()!
  let cur = obj
  for (const p of parts) {
    if (!isObj(cur[p])) cur[p] = {}
    cur = cur[p] as Record<string, unknown>
  }
  cur[last] = v
}

function get(obj: Record<string, unknown>, key: string): unknown {
  let cur: unknown = obj
  for (const p of key.split('.')) cur = isObj(cur) ? cur[p] : undefined
  return cur
}

export function defaultConfig(url: string, baseBranch: string, stacks: StackRef[]): Config {
  const given: Record<string, unknown> = { 'tracker.url': url, baseBranch, stacks }
  const c: Record<string, unknown> = {}
  for (const e of CONFIG_SCHEMA) {
    const v = e.key in given ? given[e.key] : e.default
    if (v !== undefined) put(c, e.key, JSON.parse(JSON.stringify(v)))
  }
  return c as Config
}

export function validateConfig(x: unknown): string[] {
  if (!isObj(x)) return ['config must be an object']
  const errs: string[] = []
  const failed = new Set<string>()
  for (const e of CONFIG_SCHEMA) {
    const dot = e.key.lastIndexOf('.')
    const parent = dot > 0 ? e.key.slice(0, dot) : undefined
    if (parent !== undefined && (failed.has(parent) || !isObj(get(x, parent)))) {
      failed.add(e.key)
      continue
    }
    const v = get(x, e.key)
    if (v === undefined && e.optional) {
      failed.add(e.key)
      continue
    }
    const found = e.check ? e.check(v) : []
    if (found.length > 0) failed.add(e.key)
    errs.push(...found)
  }
  return errs
}

export function configPath(root: string): string {
  return `${root}/.factory/config.json`
}

const SETUP = 'Run /factory:setup'

export async function loadConfig(ctx: Ctx): Promise<Config> {
  const path = configPath(ctx.root)
  if (!(await ctx.fs.exists(path))) throw new FactoryError('no-config', `${path} does not exist`, SETUP)
  let raw: unknown
  try {
    raw = JSON.parse(await ctx.fs.read(path))
  } catch (e) {
    throw new FactoryError('config-invalid', `${path} is not valid JSON: ${(e as Error).message}`)
  }
  if (isObj(raw) && typeof raw.version === 'number' && raw.version < CONFIG_VERSION) {
    throw new FactoryError('config-outdated', `config version ${raw.version} is older than ${CONFIG_VERSION}`, SETUP)
  }
  if (isObj(raw) && typeof raw.version === 'number' && raw.version > CONFIG_VERSION) {
    throw new FactoryError('config-too-new', `config version ${raw.version} is newer than the plugin's ${CONFIG_VERSION}`, 'Update the factory plugin.')
  }
  const errs = validateConfig(raw)
  if (errs.length > 0) throw new FactoryError('config-invalid', errs.join('\n'))
  return raw as Config
}

const WIDTH = 80

// JSON.stringify with indent 2, but an array of plain values stays on one line when it fits in 80 columns.
// Prettier and oxfmt (vp fmt) print JSON this way, so the format step of the gate accepts the file.
function formatJson(v: unknown, indent: string, prefix: string, suffix: string): string {
  if (Array.isArray(v) && v.length > 0 && v.every(x => x === null || typeof x !== 'object')) {
    const flat = `[${v.map(x => JSON.stringify(x)).join(', ')}]`
    if (indent.length + prefix.length + flat.length + suffix.length <= WIDTH) return flat
  }
  const inner = `${indent}  `
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]'
    const items = v.map((x, i) => inner + formatJson(x, inner, '', i < v.length - 1 ? ',' : ''))
    return `[\n${items.join(',\n')}\n${indent}]`
  }
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined)
    if (entries.length === 0) return '{}'
    const items = entries.map(([k, x], i) => {
      const key = `${JSON.stringify(k)}: `
      return inner + key + formatJson(x, inner, key, i < entries.length - 1 ? ',' : '')
    })
    return `{\n${items.join(',\n')}\n${indent}}`
  }
  return JSON.stringify(v)
}

export async function writeConfig(ctx: Ctx, c: Config): Promise<void> {
  await ctx.fs.write(configPath(ctx.root), `${formatJson(c, '', '', '')}\n`)
}

export type MigrateResult = { from: number; to: number; applied: string[]; backup?: string }

const KEEP_BACKUPS = 3

async function pruneBackups(ctx: Ctx, dir: string): Promise<void> {
  const found: { v: number; name: string }[] = []
  for (const name of await ctx.fs.list(dir)) {
    const m = /^config\.(\d+)\.json$/.exec(name)
    if (m) found.push({ v: Number(m[1]), name })
  }
  found.sort((a, b) => a.v - b.v)
  for (const old of found.slice(0, Math.max(0, found.length - KEEP_BACKUPS))) {
    await must(ctx, ['rm', '-f', `${dir}/${old.name}`])
  }
}

// Runs the migrations in memory. Writes nothing.
export async function planMigration(
  ctx: Ctx,
  list: Migration[] = migrations,
): Promise<MigrateResult & { config: Config; text: string }> {
  const path = configPath(ctx.root)
  if (!(await ctx.fs.exists(path))) throw new FactoryError('no-config', `${path} does not exist`, SETUP)
  const text = await ctx.fs.read(path)
  let cfg: unknown
  try {
    cfg = JSON.parse(text)
  } catch (e) {
    throw new FactoryError('config-invalid', `${path} is not valid JSON: ${(e as Error).message}`)
  }
  if (!isObj(cfg) || typeof cfg.version !== 'number') throw new FactoryError('config-invalid', 'version must be a number')
  const from = cfg.version
  const target = list.length > 0 ? Math.max(...list.map(m => m.from)) + 1 : CONFIG_VERSION
  if (from > target) {
    throw new FactoryError('config-too-new', `config version ${from} is newer than the plugin's ${target}`, 'Update the factory plugin.')
  }
  if (from === target) return { from, to: from, applied: [], config: cfg as Config, text }
  const applied: string[] = []
  let cur: unknown = cfg
  for (let v = from; v < target; v++) {
    const step = list.find(m => m.from === v)
    if (!step) throw new FactoryError('migration-missing', `no migration from version ${v}`)
    cur = step.up(cur)
    if (isObj(cur)) cur.version = v + 1
    applied.push(step.name)
  }
  const errs = validateConfig(cur)
  if (errs.length > 0) throw new FactoryError('config-invalid', `migration result is invalid:\n${errs.join('\n')}`)
  return { from, to: target, applied, config: cur as Config, text }
}

export async function migrate(ctx: Ctx, list: Migration[] = migrations): Promise<MigrateResult> {
  const { from, to, applied, config, text } = await planMigration(ctx, list)
  if (applied.length === 0) return { from, to, applied }
  const dir = `${ctx.root}/.factory/backup`
  const backup = `.factory/backup/config.${from}.json`
  await ctx.fs.write(`${ctx.root}/${backup}`, text)
  await pruneBackups(ctx, dir)
  await writeConfig(ctx, config)
  return { from, to, applied, backup }
}

export type ConfigKey = Omit<ConfigEntry, 'check'> & { value: unknown }

// The schema with the current value of each key. An absent key has the value undefined.
export async function configDescribe(ctx: Ctx): Promise<{ keys: ConfigKey[] }> {
  const cfg = (await loadConfig(ctx)) as unknown as Record<string, unknown>
  return { keys: CONFIG_SCHEMA.map(({ check: _check, ...e }) => ({ ...e, value: get(cfg, e.key) })) }
}

export type ConfigSetResult = { key: string; before: unknown; after: unknown; transform: boolean; diff: string }

// Validates the new value against the whole config, writes it, and returns the diff of the key.
// The version is not set here: the migrate tool raises it.
export async function configSet(ctx: Ctx, input: { key: string; value: unknown }): Promise<ConfigSetResult> {
  const entry = CONFIG_SCHEMA.find(e => e.key === input.key)
  if (entry === undefined || entry.key === 'version') {
    const keys = CONFIG_SCHEMA.map(e => e.key).filter(k => k !== 'version')
    throw new FactoryError('unknown-key', `${input.key} is not a config key you can set`, `Use one of ${keys.join(', ')}.`)
  }
  const cfg = (await loadConfig(ctx)) as unknown as Record<string, unknown>
  const before = get(cfg, entry.key)
  const next = JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>
  put(next, entry.key, input.value)
  const errs = validateConfig(next)
  if (errs.length > 0) throw new FactoryError('config-invalid', errs.join('\n'), 'Give a value that the schema allows. config_describe shows it.')
  await writeConfig(ctx, next as Config)
  const diff = [
    ...(before === undefined ? [] : [`- ${entry.key}: ${JSON.stringify(before)}`]),
    `+ ${entry.key}: ${JSON.stringify(input.value)}`,
  ].join('\n')
  return { key: entry.key, before, after: input.value, transform: entry.transform, diff }
}
