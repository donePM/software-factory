import { appendLog, lastTime, markLog, readLog } from './ghlog.ts'
import type { Ctx, RunOpts, RunResult } from './types.ts'

export class FactoryError extends Error {
  code: string
  fix?: string
  constructor(code: string, message: string, fix?: string) {
    super(message)
    this.name = 'FactoryError'
    this.code = code
    if (fix !== undefined) this.fix = fix
  }
}

export const RATE_LIMIT_FIX = 'Wait at least 5 minutes. Then call the tool again. Do not retry at once. GitHub can apply a secondary rate limit, and gh api rate_limit does not show it.'

// GitHub asks for pauses between writes: one write at a time, WRITE_GAP_MS apart.
export const WRITE_GAP_MS = 1000
// shortcut: 2 retries at 60 s and 120 s, and a header wait over 5 minutes gives the error at once.
// A tool call then waits at most about 3 minutes. Upgrade when GitHub asks for longer waits often.
const RETRIES = 2
const BASE_WAIT_MS = 60_000
const MAX_WAIT_MS = 300_000
const SECONDARY = /secondary rate limit|abuse detection/i
const READ_ONLY_PROJECT = ['list', 'view', 'item-list', 'field-list']
const FIELDS = ['-f', '-F', '--field', '--raw-field', '--input']

export function isWrite(argv: readonly string[]): boolean {
  if (argv[0] !== 'gh') return false
  if (argv[1] === 'project') return !READ_ONLY_PROJECT.includes(argv[2] ?? '')
  if (argv[1] !== 'api') return false
  const m = argv.findIndex(a => a === '-X' || a === '--method')
  if (m >= 0) return (argv[m + 1] ?? '').toUpperCase() !== 'GET'
  if (argv[2] === 'graphql') return argv.some(a => /^query=\s*mutation\b/.test(a))
  // gh api sends a POST when it has fields.
  return argv.some(a => FIELDS.includes(a))
}

// The wait before the next try in ms, or NaN for no retry.
// shortcut: gh prints no response headers without --include, so the headers count only when the text has them; upgrade when gh shows them on errors.
function retryWait(text: string, attempt: number, now: number): number {
  const after = /retry-after:\s*(\d+)/i.exec(text)
  const reset = /x-ratelimit-reset:\s*(\d+)/i.exec(text)
  const wait = after ? Number(after[1]) * 1000 : reset ? Number(reset[1]) * 1000 - now : BASE_WAIT_MS * 2 ** attempt
  return wait > MAX_WAIT_MS ? NaN : Math.max(wait, WRITE_GAP_MS)
}

async function attempt(ctx: Ctx, argv: readonly string[], opts: RunOpts | undefined, retries: number): Promise<string> {
  let r: RunResult = await ctx.run(argv, opts)
  for (let i = 0; i < retries && r.exitCode !== 0 && argv[0] === 'gh' && SECONDARY.test(r.stderr); i++) {
    const wait = retryWait(`${r.stderr}\n${r.stdout}`, i, ctx.now().getTime())
    if (Number.isNaN(wait)) break
    await ctx.sleep(wait)
    r = await ctx.run(argv, opts)
  }
  if (r.exitCode !== 0) {
    const message = `${argv[0]} ${argv[1] ?? ''}: ${r.stderr.trim()}`
    // A retry at once makes a secondary rate limit last longer.
    if (argv[0] === 'gh' && /rate limit/i.test(r.stderr)) {
      throw new FactoryError('rate-limited', message, RATE_LIMIT_FIX)
    }
    throw new FactoryError('command-failed', message)
  }
  return r.stdout.trim()
}

// One queue for all GitHub writes of this process, also across parallel tool calls.
// shortcut: other processes keep the gap only through the log file and can write at the same moment; upgrade when two factories run on one repo.
let queue: Promise<unknown> = Promise.resolve()
function queued<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job)
  queue = next.catch(() => undefined)
  return next
}

let seq = 0
// A log failure never fails the write.
const quiet = (p: Promise<void>): Promise<void> => p.catch(() => undefined)

// id: the log entry of a pending write that the replay sends again.
async function write(ctx: Ctx, argv: readonly string[], opts: RunOpts | undefined, retries: number, id?: string): Promise<string> {
  const last = lastTime(await readLog(ctx), e => e.op === 'write' && e.status !== 'dropped' && e.status !== 'superseded')
  const wait = last + WRITE_GAP_MS - ctx.now().getTime()
  if (wait > 0) await ctx.sleep(wait)
  const time = ctx.now().toISOString()
  const key = id ?? `${time}-${++seq}`
  if (id === undefined) {
    const issue = /\/(?:issues|pulls)\/(\d+)/.exec(argv.join(' '))
    await quiet(appendLog(ctx, {
      time, op: 'write', id: key, ...(issue ? { issue: Number(issue[1]) } : {}), status: 'pending', argv: [...argv], ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }), ...(ctx.writer === 'bot' ? { bot: true as const } : {}),
    }))
  }
  try {
    const out = await attempt(ctx, argv, opts, retries)
    await quiet(markLog(ctx, key, 'done'))
    return out
  } catch (e) {
    const code = e instanceof FactoryError ? e.code : 'internal'
    await quiet(markLog(ctx, key, code === 'rate-limited' ? 'pending' : 'failed', code))
    throw e
  }
}

export async function must(ctx: Ctx, argv: readonly string[], opts?: RunOpts): Promise<string> {
  if (isWrite(argv)) return queued(() => write(ctx, argv, opts, RETRIES))
  return attempt(ctx, argv, opts, RETRIES)
}

// Sends a pending write of the log once more, with no retry: the replay must not hold up the tool call.
export function resend(ctx: Ctx, id: string, argv: readonly string[], stdin?: string): Promise<string> {
  return queued(() => write(ctx, argv, stdin === undefined ? undefined : { stdin }, 0, id))
}

// Only for empty folders: ctx.fs.write creates parent folders itself.
export async function mkdirp(ctx: Ctx, dir: string): Promise<void> {
  await must(ctx, ['mkdir', '-p', dir])
}

export function normalize(path: string): string {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return '/' + out.join('/')
}

export async function rmrf(ctx: Ctx, path: string): Promise<void> {
  const base = normalize(`${ctx.root}/.factory`)
  const target = normalize(path)
  if (!target.startsWith(`${base}/`)) {
    throw new FactoryError('unsafe-path', `refusing to delete ${path}`, `The factory deletes only paths below ${base}/.`)
  }
  await must(ctx, ['rm', '-rf', target])
}
