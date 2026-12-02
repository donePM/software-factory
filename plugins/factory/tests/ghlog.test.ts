import { expect, test } from 'claude-code/testing'
import { appendLog, compactLog, lastTime, logPath, markLog, readLog } from '../lib/ghlog.ts'
import { GITIGNORE } from '../lib/setup.ts'
import { makeCtx } from '../hooks/tools.ts'
import { fakeCtx } from './support/host.ts'

const LOG = logPath('/repo')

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

test('the .factory/.gitignore of setup ignores the GitHub log', () => {
  const lines = GITIGNORE.split('\n')
  expect(lines[0]).toBe('*')
  expect(lines.some(l => l.startsWith('!') && 'github-log.jsonl'.startsWith(l.slice(1).replace('*', '')))).toBe(false)
})

test('makeCtx appends and renames through the shell in one call each', async () => {
  const calls: { argv: readonly string[]; stdin?: string }[] = []
  const $ = { session: { root: async () => '/repo' }, process: { run: async (argv: readonly string[], init: { stdin?: string }) => (calls.push({ argv, ...(init.stdin === undefined ? {} : { stdin: init.stdin }) }), { exitCode: 0, stdout: '', stderr: '' }) } }
  const ctx = await makeCtx($)
  await ctx.fs.append(LOG, 'a\n')
  await ctx.fs.rename(`${LOG}.tmp`, LOG)
  expect(calls).toEqual([
    { argv: ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat >> "$1"', 'sh', LOG], stdin: 'a\n' },
    { argv: ['sh', '-c', 'mv -f "$1" "$2"', 'sh', `${LOG}.tmp`, LOG] },
  ])
})
