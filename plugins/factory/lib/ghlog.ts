import type { Ctx } from './types.ts'

// One line per event in the local file .factory/github-log.jsonl. GitHub stays the truth: the log only paces and delivers writes.
export type LogEntry = {
  time: string
  op: string
  issue?: number
  status?: 'pending' | 'done' | 'failed' | 'superseded' | 'dropped'
  code?: string
  argv?: string[]
  stdin?: string
}

export const logPath = (root: string): string => `${root}/.factory/github-log.jsonl`

// The file keeps every pending write and the last lines of the rest.
const KEEP = 200

// A missing file or a bad line gives no entry.
export async function readLog(ctx: Ctx): Promise<LogEntry[]> {
  const text = await ctx.fs.read(logPath(ctx.root)).catch(() => '')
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

export async function writeLog(ctx: Ctx, entries: LogEntry[]): Promise<void> {
  const cut = entries.length - KEEP
  const kept = entries.filter((e, i) => i >= cut || e.status === 'pending')
  await ctx.fs.write(logPath(ctx.root), kept.map(e => `${JSON.stringify(e)}\n`).join(''))
}

export async function appendLog(ctx: Ctx, entry: LogEntry): Promise<void> {
  await writeLog(ctx, [...(await readLog(ctx)), entry])
}

// The time of the last matching entry in ms, or NaN when there is none.
export function lastTime(entries: LogEntry[], match: (e: LogEntry) => boolean): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (match(e)) return Date.parse(e.time)
  }
  return NaN
}
