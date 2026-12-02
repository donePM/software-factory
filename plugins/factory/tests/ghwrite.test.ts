import { expect, test } from 'claude-code/testing'
import { isWrite, must, RATE_LIMIT_FIX } from '../lib/exec.ts'
import { logPath, readLog } from '../lib/ghlog.ts'
import { replayPending } from '../lib/ghreplay.ts'
import { invoke } from '../hooks/tools.ts'
import type { RunResult } from '../lib/types.ts'
import { fakeCtx } from './support/host.ts'

// A clock that moves only on sleep. Each gh call takes the next result, the last one repeats.
function clockCtx(results: Partial<RunResult>[] = [{}], files: Record<string, string> = {}) {
  const ctx = fakeCtx({ files })
  let t = Date.parse('2026-01-01T00:00:00Z')
  const times: number[] = []
  let i = 0
  ctx.now = () => new Date(t)
  ctx.sleep = async ms => {
    ctx.sleeps.push(ms)
    t += ms
  }
  ctx.run = async argv => {
    ctx.calls.push([...argv])
    times.push(t)
    const r = results[Math.min(i++, results.length - 1)]
    return { exitCode: 0, stdout: '', stderr: '', ...r }
  }
  return Object.assign(ctx, { times })
}

const POST = ['gh', 'api', '-X', 'POST', 'repos/a/b/issues/5/comments', '--input', '-']
const SECONDARY = { exitCode: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)' }

test('isWrite knows the gh writes', () => {
  expect(isWrite(POST)).toBe(true)
  expect(isWrite(['gh', 'api', '-X', 'GET', 'search/issues', '-f', 'q=x'])).toBe(false)
  expect(isWrite(['gh', 'api', 'repos/a/b/issues/5'])).toBe(false)
  expect(isWrite(['gh', 'api', 'graphql', '-f', 'query=mutation($id: ID!) { x }'])).toBe(true)
  expect(isWrite(['gh', 'api', 'graphql', '-f', 'query={ viewer { login } }'])).toBe(false)
  expect(isWrite(['gh', 'project', 'item-edit', '--id', 'x'])).toBe(true)
  expect(isWrite(['gh', 'project', 'item-list', '1'])).toBe(false)
  expect(isWrite(['git', 'push'])).toBe(false)
})

test('two parallel writes run one at a time and at least 1 s apart', async () => {
  const ctx = clockCtx()
  await Promise.all([must(ctx, POST, { stdin: '{"body":"a"}' }), must(ctx, POST, { stdin: '{"body":"b"}' })])
  expect(ctx.times).toHaveLength(2)
  expect(ctx.times[1]! - ctx.times[0]!).toBeGreaterThanOrEqual(1000)
  const log = await readLog(ctx)
  expect(log.map(e => [e.op, e.issue, e.status])).toEqual([['write', 5, 'done'], ['write', 5, 'done']])
  expect(log[0]!.argv).toBeUndefined()
})

test('a write waits for a write of another process in the log', async () => {
  const ctx = clockCtx([{}], { [logPath('/repo')]: '{"time":"2025-12-31T23:59:59.600Z","op":"write","status":"done"}\n' })
  await must(ctx, POST, { stdin: '{}' })
  expect(ctx.sleeps).toEqual([600])
})

test('a read waits for no write', async () => {
  const ctx = clockCtx([{}], { [logPath('/repo')]: '{"time":"2026-01-01T00:00:00.000Z","op":"write","status":"done"}\n' })
  await must(ctx, ['gh', 'api', 'repos/a/b/issues/5'])
  expect(ctx.sleeps).toEqual([])
})

test('a secondary rate limit retries after the Retry-After time', async () => {
  const ctx = clockCtx([{ ...SECONDARY, stderr: `${SECONDARY.stderr}\nRetry-After: 30` }, { stdout: 'ok' }])
  expect(await must(ctx, POST, { stdin: '{}' })).toBe('ok')
  expect(ctx.sleeps).toEqual([30_000])
  expect(ctx.times[1]! - ctx.times[0]!).toBe(30_000)
})

test('a secondary rate limit waits until x-ratelimit-reset', async () => {
  const reset = Date.parse('2026-01-01T00:01:30Z') / 1000
  const ctx = clockCtx([{ ...SECONDARY, stderr: `${SECONDARY.stderr}\nx-ratelimit-reset: ${reset}` }, { stdout: 'ok' }])
  expect(await must(ctx, ['gh', 'api', 'repos/a/b/issues/5'])).toBe('ok')
  expect(ctx.sleeps).toEqual([90_000])
})

test('after the last retry a write gives the rate-limit error and stays pending', async () => {
  const ctx = clockCtx([SECONDARY])
  const err = await must(ctx, POST, { stdin: '{"body":"a"}' }).catch(e => e)
  expect(err.code).toBe('rate-limited')
  expect(err.fix).toBe(RATE_LIMIT_FIX)
  expect(ctx.calls).toHaveLength(3)
  expect(ctx.sleeps).toEqual([60_000, 120_000])
  const log = await readLog(ctx)
  expect(log.map(e => [e.status, e.code, e.stdin])).toEqual([['pending', 'rate-limited', '{"body":"a"}']])
})

test('a header that asks for more than 5 minutes gives the error at once', async () => {
  const ctx = clockCtx([{ ...SECONDARY, stderr: `${SECONDARY.stderr}\nRetry-After: 3600` }])
  expect((await must(ctx, ['gh', 'api', 'user']).catch(e => e)).code).toBe('rate-limited')
  expect(ctx.calls).toHaveLength(1)
})

let ids = 0
const pending = (argv: string[], stdin: string, time = '2026-01-01T00:00:00.000Z'): string =>
  `${JSON.stringify({ time, op: 'write', id: `${time}-${++ids}`, issue: 5, status: 'pending', code: 'rate-limited', argv, stdin })}\n`

test('replay sends the pending writes in order and skips a comment that GitHub already has', async () => {
  const close = ['gh', 'api', '-X', 'PATCH', 'repos/a/b/issues/5', '--input', '-']
  const labels = ['gh', 'api', '-X', 'PUT', 'repos/a/b/issues/5/labels', '--input', '-']
  const files = { [logPath('/repo')]: pending(POST, '{"body":"old"}') + pending(labels, '{"labels":[]}') + pending(POST, '{"body":"new"}') + pending(close, '{"state":"closed"}') }
  const ctx = clockCtx([{ stdout: '{"id":1,"body":"old"}' }, {}], files)
  await replayPending(ctx)
  expect(ctx.calls).toEqual([
    ['gh', 'api', 'repos/a/b/issues/5/comments?per_page=100', '--paginate', '--jq', '.[]'],
    ['gh', 'api', 'repos/a/b/issues/5/comments?per_page=100', '--paginate', '--jq', '.[]'],
    POST,
    close,
  ])
  expect((await readLog(ctx)).map(e => e.status)).toEqual(['superseded', 'dropped', 'done', 'done'])
})

test('replay stops at a rate limit and keeps the rest pending in order', async () => {
  const close = ['gh', 'api', '-X', 'PATCH', 'repos/a/b/issues/5', '--input', '-']
  const files = { [logPath('/repo')]: pending(close, '{"state":"closed"}') + pending(close, '{"state":"open"}') }
  const ctx = clockCtx([SECONDARY], files)
  await replayPending(ctx)
  expect(ctx.calls).toEqual([close])
  expect((await readLog(ctx)).map(e => [e.status, e.stdin])).toEqual([['superseded', undefined], ['pending', '{"state":"open"}']])
})

test('a bot write logs the bot, and the replay sends it again with the app token', async () => {
  const close = ['gh', 'api', '-X', 'PATCH', 'repos/a/b/issues/5', '--input', '-']
  const ctx = clockCtx([SECONDARY])
  await must({ ...ctx, writer: 'bot' }, close, { stdin: '{"state":"closed"}' }).catch(() => undefined)
  expect((await readLog(ctx)).map(e => [e.status, e.bot])).toEqual([['pending', true]])
  const app: string[] = []
  ctx.appRun = repo => async argv => {
    app.push(`${repo} ${argv.join(' ')}`)
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const before = ctx.calls.length
  await replayPending(ctx)
  expect(ctx.calls.length).toBe(before)
  expect(app).toEqual([`a/b ${close.join(' ')}`])
  expect((await readLog(ctx)).map(e => e.status)).toEqual(['done'])
})

test('replay drops a pending write older than one day', async () => {
  const close = ['gh', 'api', '-X', 'PATCH', 'repos/a/b/issues/5', '--input', '-']
  const ctx = clockCtx([{}], { [logPath('/repo')]: pending(close, '{}', '2025-12-30T00:00:00.000Z') })
  await replayPending(ctx)
  expect(ctx.calls).toEqual([])
  expect((await readLog(ctx)).map(e => e.status)).toEqual(['dropped'])
})

test('a tool call replays the pending writes before its own work', async () => {
  const close = ['gh', 'api', '-X', 'PATCH', 'repos/a/b/issues/5', '--input', '-']
  const ctx = clockCtx([{}], { [logPath('/repo')]: pending(close, '{"state":"closed"}') })
  const seen: string[][][] = []
  const def = { name: 'x', description: '', inputSchema: {}, handler: async () => seen.push([...ctx.calls]) }
  expect(await invoke(def, ctx, {})).toEqual({ result: '1' })
  expect(seen).toEqual([[close]])
})

test('a failed replay never fails the tool call', async () => {
  const ctx = clockCtx([{}], { [logPath('/repo')]: 'x' })
  ctx.fs.read = async () => { throw new Error('boom') }
  const def = { name: 'x', description: '', inputSchema: {}, handler: async () => 'ok' }
  expect(await invoke(def, ctx, {})).toEqual({ result: 'ok' })
})
