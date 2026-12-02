import { must, resend } from './exec.ts'
import { compactLog, type LogEntry, markLog, readLog } from './ghlog.ts'
import type { Ctx } from './types.ts'

// shortcut: a pending write older than one day is dropped, upgrade when a factory pauses longer and still needs its writes.
const MAX_AGE_MS = 24 * 60 * 60 * 1000

// Writes that give the same result when they run twice. A comment POST is checked against the comments on GitHub.
// Status labels, new issues, PRs, reviews and merges are not sent again: the tool call that failed returns the error, and its caller calls the tool again.
const REPLAY: RegExp[] = [
  /^POST repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
  /^PATCH repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/,
  /^(POST|DELETE) repos\/[^/]+\/[^/]+\/issues\/\d+\/assignees$/,
  /^POST repos\/[^/]+\/[^/]+\/issues\/\d+\/labels$/,
  /^PATCH repos\/[^/]+\/[^/]+\/issues\/\d+$/,
  /^DELETE repos\/[^/]+\/[^/]+\/git\/refs\/heads\/.+$/,
]

// "METHOD path" of a gh api write, or "project <command>".
function target(argv: readonly string[]): string {
  if (argv[1] === 'project') return `project ${argv[2] ?? ''}`
  const m = argv.findIndex(a => a === '-X' || a === '--method')
  const path = argv.slice(2).find(a => a.startsWith('repos/')) ?? ''
  return `${m >= 0 ? argv[m + 1] ?? '' : 'POST'} ${path}`
}

const replayable = (t: string): boolean => t === 'project item-edit' || t === 'project item-add' || REPLAY.some(r => r.test(t))

async function hasComment(ctx: Ctx, path: string, stdin: string | undefined): Promise<boolean> {
  const body = (JSON.parse(stdin ?? '{}') as { body?: string }).body
  const text = await must(ctx, ['gh', 'api', `${path}?per_page=100`, '--paginate', '--jq', '.[]'])
  return text.split('\n').some(line => line.trim() !== '' && (JSON.parse(line) as { body?: string }).body === body)
}

// Sends the pending writes of the log in their order, before the tool call does its own work.
// A rate limit stops the replay: the rest stays pending for the next tool call.
export async function replayPending(ctx: Ctx): Promise<void> {
  await compactLog(ctx).catch(() => undefined)
  const entries = await readLog(ctx)
  const now = ctx.now().getTime()
  for (const [i, e] of entries.entries()) {
    if (e.status !== 'pending' || e.id === undefined || e.argv === undefined) continue
    const t = target(e.argv)
    const later = (x: LogEntry): boolean => x.argv !== undefined && x.status === 'pending' && target(x.argv) === t
    if (!(now - Date.parse(e.time) < MAX_AGE_MS) || !replayable(t)) {
      await markLog(ctx, e.id, 'dropped', e.code)
      continue
    }
    // A later write to the same place sets the end result. Comment POSTs add a comment each and are checked by their text.
    const post = t.startsWith('POST ') && t.endsWith('/comments')
    if (!post && entries.slice(i + 1).some(later)) {
      await markLog(ctx, e.id, 'superseded')
      continue
    }
    try {
      if (post && await hasComment(ctx, t.slice('POST '.length), e.stdin)) {
        await markLog(ctx, e.id, 'superseded')
        continue
      }
      // A bot write goes out again with the app token of its repo.
      const repo = /^repos\/([^/]+\/[^/]+)\//.exec(t.split(' ')[1] ?? '')?.[1]
      const wctx: Ctx = e.bot === true && repo !== undefined && ctx.appRun !== undefined ? { ...ctx, run: ctx.appRun(repo) } : ctx
      await resend(wctx, e.id, e.argv, e.stdin)
    } catch (err) {
      if ((err as { code?: string }).code === 'rate-limited') return
    }
  }
}
