import { expect, test } from 'claude-code/testing'
import { appendLog, lastTime, logPath, readLog } from '../lib/ghlog.ts'
import { fakeCtx } from './support/host.ts'

test('the log keeps each pending write and the last 200 other lines', async () => {
  const ctx = fakeCtx()
  await appendLog(ctx, { time: '2026-01-01T00:00:00.000Z', op: 'labels', status: 'pending' })
  for (let i = 0; i < 250; i++) await appendLog(ctx, { time: '2026-01-01T00:00:01.000Z', op: 'refresh' })
  const log = await readLog(ctx)
  expect(log).toHaveLength(201)
  expect(log[0]).toEqual({ time: '2026-01-01T00:00:00.000Z', op: 'labels', status: 'pending' })
})

test('a bad line in the log gives no entry', async () => {
  const ctx = fakeCtx({ files: { [logPath('/repo')]: 'not json\n{"time":"2026-01-01T00:00:00.000Z","op":"refresh"}\n' } })
  const log = await readLog(ctx)
  expect(log).toEqual([{ time: '2026-01-01T00:00:00.000Z', op: 'refresh' }])
  expect(lastTime(log, e => e.op === 'refresh')).toBe(Date.parse('2026-01-01T00:00:00Z'))
  expect(lastTime(log, e => e.op === 'write')).toBeNaN()
})
