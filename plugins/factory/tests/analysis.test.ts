import { expect, test } from 'claude-code/testing'
import { ANALYSIS_TITLE, ensureAnalysisTicket, missingAnalysis } from '../lib/analysis.ts'
import type { Detection } from '../lib/stacks/types.ts'
import type { Tracker } from '../lib/tracker.ts'
import { fakeCtx } from './support/host.ts'

const det = (stack: string, path = '.'): Detection => ({ stack, path, variant: 'library', versions: {}, tools: [] })

test('a stack without its analysis config is missing', async () => {
  const ctx = fakeCtx({ files: { '/repo/api/phpstan.neon': '', '/repo/tsconfig.json': '{ "compilerOptions": { "strict": false } }' } })
  const r = await missingAnalysis(ctx, [det('php', 'api'), det('php', 'web'), det('node'), det('go'), det('claude-plugin')])
  expect(r.map(d => `${d.stack}:${d.path}`)).toEqual(['php:web', 'node:.', 'go:.'])
})

test('a strict tsconfig and a clippy lints table count as analysis', async () => {
  const ctx = fakeCtx({ files: { '/repo/tsconfig.json': '{ "compilerOptions": { "strict": true } }', '/repo/core/Cargo.toml': '[lints.clippy]\npedantic = "deny"\n' } })
  expect(await missingAnalysis(ctx, [det('node'), det('rust', 'core')])).toEqual([])
})

type Made = { title: string; body: string; labels: string[] }
const tracker = (hits: { number: number; title: string; labels: string[] }[], made: Made[], queries: string[] = []): Tracker =>
  ({
    repo: 'a/b',
    searchIssues: async (q: string) => {
      queries.push(q)
      return hits
    },
    createIssue: async (title: string, body: string, labels: string[]) => {
      made.push({ title, body, labels })
      return 42
    },
  }) as unknown as Tracker

test('the ticket names each stack and carries the factory label', async () => {
  const made: Made[] = []
  const queries: string[] = []
  const r = await ensureAnalysisTicket(tracker([], made, queries), [det('php', 'web'), det('go')])
  expect(r).toEqual({ number: 42, created: true })
  expect(made.length).toBe(1)
  expect(made[0]!.title).toBe(ANALYSIS_TITLE)
  expect(made[0]!.labels).toEqual(['factory'])
  expect(made[0]!.body).toContain('`php` in `web`')
  expect(made[0]!.body).toContain('`go` in `.`')
  expect(made[0]!.body).toContain('baseline')
  expect(queries[0]).toContain(ANALYSIS_TITLE)
})

test('an issue with the same title blocks a second ticket', async () => {
  const made: Made[] = []
  const r = await ensureAnalysisTicket(tracker([{ number: 3, title: 'chore: introduce static analysis tools later', labels: [] }, { number: 7, title: ANALYSIS_TITLE, labels: [] }], made), [det('go')])
  expect(r).toEqual({ number: 7, created: false })
  expect(made).toEqual([])
})

test('no missing stack gives no ticket and no search', async () => {
  const made: Made[] = []
  const queries: string[] = []
  expect(await ensureAnalysisTicket(tracker([], made, queries), [])).toBeUndefined()
  expect(queries).toEqual([])
})
