import { expect, test } from 'claude-code/testing'
import { appendLog, compactLog, lastTime, lockPath, logPath, markLog, readLog } from '../lib/ghlog.ts'
import { GITIGNORE } from '../lib/setup.ts'
import { makeCtx } from '../hooks/tools.ts'
import { fakeCtx } from './support/host.ts'

const LOG = logPath('/repo')
const LOCK = lockPath('/repo')
const OWNER = `${LOCK}/owner`

test('each log write appends one line and never rewrites the file', async () => {
  const ctx = fakeCtx()
  const writes: string[] = []
  const write = ctx.fs.write
  ctx.fs.write = async (p, text) => {
    writes.push(p)
    await write(p, text)
  }
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'refresh' })
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'write', id: 'a', status: 'pending', argv: ['gh'] })
  await markLog(ctx, 'a', 'done')
  expect(writes).toEqual([])
  expect(ctx.files[LOG]!.split('\n')).toHaveLength(4)
})

test('two interleaved writers lose no line', async () => {
  const ctx = fakeCtx()
  const one = (i: number) => appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'write', id: `a${i}`, status: 'pending' })
  const two = (i: number) => appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'write', id: `b${i}`, status: 'pending' })
  await Promise.all([0, 1, 2, 3, 4].flatMap(i => [one(i), two(i)]))
  expect((await readLog(ctx)).map(e => e.id).sort()).toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1', 'b2', 'b3', 'b4'])
})

test('the fold takes the last line of each id', async () => {
  const ctx = fakeCtx()
  ctx.now = () => new Date('2026-01-01T00:00:05Z')
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'write', id: 'a', issue: 5, status: 'pending', argv: ['gh'], stdin: '{}' })
  await appendLog(ctx, { time: '2026-01-01T00:00:01.000Z', op: 'refresh' })
  await markLog(ctx, 'a', 'pending', 'rate-limited')
  expect(await readLog(ctx)).toEqual([
    { time: '2026-01-01T00:00:05.000Z', op: 'write', id: 'a', issue: 5, status: 'pending', code: 'rate-limited', argv: ['gh'], stdin: '{}' },
    { time: '2026-01-01T00:00:01.000Z', op: 'refresh' },
  ])
  await markLog(ctx, 'a', 'done')
  expect((await readLog(ctx))[0]).toEqual({ time: '2026-01-01T00:00:05.000Z', op: 'write', id: 'a', issue: 5, status: 'done' })
  expect(lastTime(await readLog(ctx), e => e.op === 'write')).toBe(Date.parse('2026-01-01T00:00:05Z'))
})

test('compaction above the size limit keeps each pending write and the last 200 other entries', async () => {
  const ctx = fakeCtx()
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'write', id: 'p', status: 'pending', argv: ['gh'] })
  for (let i = 0; i < 250; i++) await appendLog(ctx, { time: '2026-01-01T00:00:01.000Z', op: 'refresh' })
  await compactLog(ctx, 1_000_000)
  expect(await readLog(ctx)).toHaveLength(251)
  await compactLog(ctx, 100)
  const log = await readLog(ctx)
  expect(log).toHaveLength(201)
  expect(log[0]).toEqual({ time: '2026-01-01T00:00:00.000Z', op: 'write', id: 'p', status: 'pending', argv: ['gh'] })
  expect(Object.keys(ctx.files).filter(p => p.startsWith(`${LOG}.`))).toEqual([])
})

test('a bad line in the log gives no entry', async () => {
  const ctx = fakeCtx({ files: { [LOG]: 'not json\n{"time":"2026-01-01T00:00:00.000Z","op":"refresh"}\n' } })
  const log = await readLog(ctx)
  expect(log).toEqual([{ time: '2026-01-01T00:00:00.000Z', op: 'refresh' }])
  expect(lastTime(log, e => e.op === 'refresh')).toBe(Date.parse('2026-01-01T00:00:00Z'))
  expect(lastTime(log, e => e.op === 'write')).toBeNaN()
})

test('makeCtx takes the lock, appends and frees it in one shell call', async () => {
  const calls: { argv: readonly string[]; stdin?: string }[] = []
  let exitCode = 0
  const $ = { session: { root: async () => '/repo' }, process: { run: async (argv: readonly string[], init: { stdin?: string }) => (calls.push({ argv, ...(init.stdin === undefined ? {} : { stdin: init.stdin }) }), { exitCode, stdout: '', stderr: '' }) } }
  const ctx = await makeCtx($)
  expect(await ctx.fs.append(LOG, 'a\n', { dir: LOCK, owner: 't' })).toBe(true)
  expect(calls[0]!.argv.slice(3)).toEqual(['sh', LOG, LOCK, 't'])
  expect(calls[0]!.argv[2]).toContain('mkdir "$2"')
  expect(calls[0]!.argv[2]).toContain('cat >> "$1"')
  expect(calls[0]!.stdin).toBe('a\n')
  expect(await ctx.fs.lock(LOCK, 't')).toBe(true)
  await ctx.fs.unlock(LOCK)
  await ctx.fs.rename(`${LOG}.tmp`, LOG)
  expect(calls.slice(1).map(c => c.argv.slice(2))).toEqual([
    ['mkdir "$1" 2>/dev/null || exit 75; printf \'%s %s\\n\' "$PPID" "$2" > "$1/owner"', 'sh', LOCK, 't'],
    ['rm -rf "$1"', 'sh', LOCK],
    ['mv -f "$1" "$2"', 'sh', `${LOG}.tmp`, LOG],
  ])
  exitCode = 75
  expect(await ctx.fs.append(LOG, 'a\n', { dir: LOCK, owner: 't' })).toBe(false)
  expect(await ctx.fs.lock(LOCK, 't')).toBe(false)
})

const held = (time = '2026-01-01T00:00:00.000Z') => `1 ${time}\n`

test('a second writer waits until the first frees the lock', async () => {
  const ctx = fakeCtx({ files: { [OWNER]: held() } })
  ctx.sleep = async ms => {
    ctx.sleeps.push(ms)
    delete ctx.files[OWNER]
  }
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'refresh' })
  expect(ctx.sleeps).toEqual([50])
  expect(await readLog(ctx)).toHaveLength(1)
  expect(OWNER in ctx.files).toBe(false)
})

test('an append during a compaction waits and loses no line', async () => {
  const ctx = fakeCtx()
  for (let i = 0; i < 20; i++) await appendLog(ctx, { time: '2026-01-01T00:00:01.000Z', op: 'refresh' })
  let late: Promise<void> | undefined
  const write = ctx.fs.write
  ctx.fs.write = async (p, text) => {
    late ??= appendLog(ctx, { time: '2026-01-01T00:00:02.000Z', op: 'write', id: 'late', status: 'pending' })
    await write(p, text)
  }
  await compactLog(ctx, 10)
  await late
  expect(ctx.sleeps.length).toBeGreaterThan(0)
  expect((await readLog(ctx)).filter(e => e.id === 'late')).toHaveLength(1)
})

test('a lock older than 30 s is broken', async () => {
  const ctx = fakeCtx({ files: { [OWNER]: held('2025-12-31T23:59:29.000Z') } })
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'refresh' })
  expect(ctx.sleeps).toEqual([])
  expect(await readLog(ctx)).toHaveLength(1)
})

test('after 10 s on a taken lock the append goes on without it and says so', async () => {
  const ctx = fakeCtx({ files: { [OWNER]: held() } })
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'refresh' })
  expect(ctx.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(10_000)
  expect(Math.max(...ctx.sleeps)).toBe(500)
  expect((await readLog(ctx)).map(e => e.op)).toEqual(['lock-timeout', 'refresh'])
  expect(ctx.files[OWNER]).toBe(held())
})

test('a compaction on a taken lock gives up after 10 s and changes nothing', async () => {
  const text = '{"time":"2026-01-01T00:00:00.000Z","op":"refresh"}\n'.repeat(5)
  const ctx = fakeCtx({ files: { [LOG]: text, [OWNER]: held() } })
  await compactLog(ctx, 10)
  expect(ctx.files[LOG]).toBe(text)
})

test('the .factory/.gitignore of setup ignores the GitHub log and its lock', () => {
  const lines = GITIGNORE.split('\n')
  expect(lines[0]).toBe('*')
  for (const name of ['github-log.jsonl', 'github-log.lock']) {
    expect(lines.some(l => l.startsWith('!') && name.startsWith(l.slice(1).replace('*', '')))).toBe(false)
  }
})
