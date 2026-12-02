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
}

export const logPath = (root: string): string => `${root}/.factory/github-log.jsonl`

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

export async function appendLog(ctx: Ctx, entry: LogEntry): Promise<void> {
  await ctx.fs.append(logPath(ctx.root), `${JSON.stringify(entry)}\n`)
}

// The end status of the write with this id, as a new line.
export async function markLog(ctx: Ctx, id: string, status: NonNullable<LogEntry['status']>, code?: string): Promise<void> {
  await appendLog(ctx, { time: ctx.now().toISOString(), op: 'write', id, status, ...(code === undefined ? {} : { code }) })
}

// Above the limit, a temp file with the folded entries replaces the log in one rename.
// shortcut: a line that another process appends between the read and the rename is lost. At worst a write then looks pending
// and the replay sends it once more, and only writes that give the same result twice are sent again. Upgrade when $.fs can lock a file.
export async function compactLog(ctx: Ctx, limit: number = COMPACT_BYTES): Promise<void> {
  const text = await readText(ctx)
  if (text.length <= limit) return
  const entries = fold(parse(text))
  const cut = entries.length - KEEP
  const kept = entries.filter((e, i) => i >= cut || e.status === 'pending')
  const path = logPath(ctx.root)
  const tmp = `${path}.${ctx.now().getTime()}.tmp`
  await ctx.fs.write(tmp, kept.map(e => `${JSON.stringify(e)}\n`).join(''))
  await ctx.fs.rename(tmp, path)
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
