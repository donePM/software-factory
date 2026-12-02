import type { Ctx } from './types.ts'

// The local file .factory/github-log.jsonl: a delivery queue for GitHub writes, not a second truth. GitHub stays the truth.
// Append-only: each event is one new line. A status change is a new line with the id of its write, and the last line of an id wins.
export type LogEntry = {
  time: string
  op: string
  id?: string
  issue?: number
  status?: 'pending' | 'done' | 'failed' | 'superseded' | 'dropped'
  code?: string
  argv?: string[]
  stdin?: string
  // The write went out with the app token: the replay sends it with the app token again.
  bot?: true
}

export const logPath = (root: string): string => `${root}/.factory/github-log.jsonl`
// Each append and each compaction holds this folder, so a compaction loses no line of another process.
export const lockPath = (root: string): string => `${root}/.factory/github-log.lock`

// A taken lock: retry after 50 ms, twice as long each time up to 500 ms, for at most 10 s.
const LOCK_FIRST_MS = 50
const LOCK_STEP_MAX_MS = 500
const LOCK_WAIT_MS = 10_000
// An append holds the lock for one cat, a compaction for one read and two writes: both take far less than 1 s.
// A lock older than 30 s belongs to a process that died before it freed the lock, so it is removed.
const LOCK_STALE_MS = 30_000

// Compaction keeps every pending write and the last entries of the rest.
const KEEP = 200
export const COMPACT_BYTES = 1_000_000

const readText = (ctx: Ctx): Promise<string> => ctx.fs.read(logPath(ctx.root)).catch(() => '')

// A bad line gives no entry.
function parse(text: string): LogEntry[] {
  const out: LogEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const e = JSON.parse(line) as LogEntry
      if (typeof e.time === 'string' && typeof e.op === 'string') out.push(e)
    } catch {}
  }
  return out
}

// One entry for each id, at the place of its first line, with the fields of its last line.
// Only a pending write keeps the argv and stdin for the replay.
function fold(lines: LogEntry[]): LogEntry[] {
  const out: LogEntry[] = []
  const byId = new Map<string, number>()
  for (const line of lines) {
    const at = line.id === undefined ? undefined : byId.get(line.id)
    if (at === undefined) {
      if (line.id !== undefined) byId.set(line.id, out.length)
      out.push({ ...line })
      continue
    }
    const e: LogEntry = { ...out[at]!, time: line.time }
    if (line.status !== undefined) e.status = line.status
    if (line.code === undefined) delete e.code
    else e.code = line.code
    if (e.status !== 'pending') {
      delete e.argv
      delete e.stdin
    }
    out[at] = e
  }
  return out
}

// A missing file gives no entry.
export async function readLog(ctx: Ctx): Promise<LogEntry[]> {
  return fold(parse(await readText(ctx)))
}

async function breakStale(ctx: Ctx): Promise<boolean> {
  const dir = lockPath(ctx.root)
  const owner = await ctx.fs.read(`${dir}/owner`).catch(() => '')
  const age = ctx.now().getTime() - Date.parse(owner.trim().split(' ')[1] ?? '')
  if (!(age > LOCK_STALE_MS)) return false
  await ctx.fs.unlock(dir)
  return true
}

// Calls take until it gets the lock, or false after LOCK_WAIT_MS.
// shortcut: a lock folder with no owner file counts as fresh, so a process that dies between mkdir and the owner write
// costs each writer the full wait. Upgrade when such a lock shows up.
async function withLock(ctx: Ctx, take: () => Promise<boolean>): Promise<boolean> {
  let waited = 0
  let step = LOCK_FIRST_MS
  for (;;) {
    if (await take()) return true
    if (await breakStale(ctx)) continue
    if (waited >= LOCK_WAIT_MS) return false
    await ctx.sleep(step)
    waited += step
    step = Math.min(step * 2, LOCK_STEP_MAX_MS)
  }
}

// After LOCK_WAIT_MS the line goes in without the lock, with a lock-timeout line in the same write.
// A lost line can lose a pending write, a plain append can only race a compaction: so the plain append is the safer choice.
export async function appendLog(ctx: Ctx, entry: LogEntry): Promise<void> {
  const path = logPath(ctx.root)
  const line = `${JSON.stringify(entry)}\n`
  const lock = { dir: lockPath(ctx.root), owner: ctx.now().toISOString() }
  if (await withLock(ctx, () => ctx.fs.append(path, line, lock))) return
  const warn = { time: ctx.now().toISOString(), op: 'lock-timeout', code: `${lock.dir} stayed taken for ${LOCK_WAIT_MS / 1000} s` }
  await ctx.fs.append(path, `${JSON.stringify(warn)}\n${line}`)
}

// The end status of the write with this id, as a new line.
export async function markLog(ctx: Ctx, id: string, status: NonNullable<LogEntry['status']>, code?: string): Promise<void> {
  await appendLog(ctx, { time: ctx.now().toISOString(), op: 'write', id, status, ...(code === undefined ? {} : { code }) })
}

// Above the limit, a temp file with the folded entries replaces the log in one rename, all under the lock.
// A taken lock for LOCK_WAIT_MS skips the compaction until the next tool call.
export async function compactLog(ctx: Ctx, limit: number = COMPACT_BYTES): Promise<void> {
  if ((await readText(ctx)).length <= limit) return
  const dir = lockPath(ctx.root)
  if (!(await withLock(ctx, () => ctx.fs.lock(dir, ctx.now().toISOString())))) return
  try {
    const text = await readText(ctx)
    if (text.length <= limit) return
    const entries = fold(parse(text))
    const cut = entries.length - KEEP
    const kept = entries.filter((e, i) => i >= cut || e.status === 'pending')
    const path = logPath(ctx.root)
    const tmp = `${path}.${ctx.now().getTime()}.tmp`
    await ctx.fs.write(tmp, kept.map(e => `${JSON.stringify(e)}\n`).join(''))
    await ctx.fs.rename(tmp, path)
  } finally {
    await ctx.fs.unlock(dir)
  }
}

// The time of the last matching entry in ms, or NaN when there is none.
export function lastTime(entries: LogEntry[], match: (e: LogEntry) => boolean): number {
  let best = NaN
  for (const e of entries) {
    const t = Date.parse(e.time)
    if (match(e) && !Number.isNaN(t) && !(t <= best)) best = t
  }
  return best
}
