import { expect, test } from 'claude-code/testing'
import { defaultConfig } from '../lib/config.ts'
import { reviewPost, reviewStart } from '../lib/prreview.ts'
import type { Tracker } from '../lib/tracker.ts'
import type { PrInfo, Ticket } from '../lib/types.ts'
import { fakeCtx, type Reply } from './support/host.ts'

const SHA = 'a'.repeat(40)
const HEAD = 'c'.repeat(40)
const DIR = '/repo/.factory/reviews/7'
const WT = `${DIR}/worktree`
const CFG = { '/repo/.factory/config.json': JSON.stringify(defaultConfig('u', 'main', [])) }
const INFO: PrInfo = { author: 'eve', fork: false, headRef: 'patch-1', headSha: HEAD, ci: 'success', diff: 'diff --git a/x b/x\n+y\n' }
const PR: Ticket = {
  kind: 'pr', number: 7, title: 'Fix x', body: 'Body', author: 'eve', labels: [], state: 'open',
  createdAt: '2026-01-01T00:00:00Z', url: 'u/7', comments: [],
}

function tracker(t: Ticket = PR, info: PrInfo = INFO): Tracker & { upserts: [number, string, string][] } {
  const upserts: [number, string, string][] = []
  return {
    upserts,
    repo: 'a/b',
    login: async () => 'op',
    get: async () => t,
    prInfo: async () => info,
    upsertComment: async (n: number, name: string, body: string) => {
      upserts.push([n, name, body])
      return { id: 1, author: 'op', body, createdAt: '', updatedAt: '' }
    },
  } as unknown as Tracker & { upserts: [number, string, string][] }
}

const startReplies: Reply[] = [
  { argv: ['git', 'merge-base', 'origin/main', 'origin/pr/7'], result: { stdout: `${SHA}\n` } },
  { argv: ['git', 'fetch'] },
  { argv: ['git', 'worktree', 'add'] },
  { argv: ['rm', '-rf'] },
]

test('reviewStart checks out the PR head detached and writes the review folder', async () => {
  const ctx = fakeCtx({ files: CFG, replies: startReplies })
  const r = await reviewStart(ctx, tracker(), 7)
  expect(ctx.calls).toContainEqual(['git', 'fetch', 'origin', '+pull/7/head:refs/remotes/origin/pr/7'])
  expect(ctx.calls).toContainEqual(['git', 'worktree', 'add', '--detach', WT, 'origin/pr/7'])
  // No branch and no push: the PR branch stays as it is.
  expect(ctx.calls.some(c => c.includes('-b') || c.includes('push'))).toBe(false)
  expect(r).toEqual({ pr: 7, jobDir: DIR, roundDir: `${DIR}/round-1`, worktree: WT, reviewers: [{ reviewer: 'code', model: 'sonnet' }, { reviewer: 'security', model: 'opus' }] })
  const job = ctx.files[`${DIR}/job.md`]!
  expect(job).toContain(`- Worktree: ${WT}\n- Branch: patch-1\n- Base: ${SHA}\n`)
  expect(job).toContain('## Route\n- code: sonnet\n- security: opus\n')
  expect(job).toContain('- Mode: pr-review\n')
  expect(ctx.files[`${DIR}/issue.md`]).toContain('- Local run: yes\n')
})

test('reviewStart marks a fork PR as no local run', async () => {
  const ctx = fakeCtx({ files: CFG, replies: startReplies })
  await reviewStart(ctx, tracker(PR, { ...INFO, fork: true }), 7)
  expect(ctx.files[`${DIR}/issue.md`]).toContain('- Local run: no\n')
})

for (const [name, t, info, code] of [
  ['an issue', { ...PR, kind: 'issue' }, INFO, 'not-pr'],
  ['a closed PR', { ...PR, state: 'closed' }, INFO, 'not-pr'],
  ['a PR of the factory', PR, { ...INFO, headRef: 'factory/3' }, 'factory-pr'],
] as const) {
  test(`reviewStart refuses ${name}`, async () => {
    const ctx = fakeCtx({ files: CFG, replies: startReplies })
    await expect(reviewStart(ctx, tracker(t as Ticket, info), 7)).rejects.toMatchObject({ code })
    expect(ctx.calls.filter(c => c[0] === 'git')).toEqual([])
  })
}

const JOB_MD = `# Job #7\n\n## Job\n- Issue: 7\n- Worktree: ${WT}\n\n## Route\n- code: sonnet\n- security: opus\n\n## Mode\n- Mode: pr-review\n`
const postFiles = (security?: string) => ({
  ...CFG,
  [`${DIR}/job.md`]: JOB_MD,
  [`${DIR}/round-1/review-code.md`]: 'VERDICT: PASS\n\n## Findings\n1. [nit] Rename x.\n',
  ...(security === undefined ? {} : { [`${DIR}/round-1/review-security.md`]: security }),
})
const removeReplies: Reply[] = [{ argv: ['git', '-C', WT, 'status'] }, { argv: ['git', 'worktree', 'remove'] }, { argv: ['rm', '-rf'] }]

test('reviewPost posts one review comment on the PR and removes the review folder', async () => {
  const ctx = fakeCtx({ files: postFiles('VERDICT: CHANGES\n\n## Findings\n1. [blocker] SQL injection, closes #3.\n'), replies: removeReplies })
  const t = tracker()
  const r = await reviewPost(ctx, t, 7)
  expect(t.upserts.length).toBe(1)
  const [n, name, body] = t.upserts[0]!
  expect(n).toBe(7)
  expect(name).toBe('review')
  expect(body).toContain('- code: PASS\n  - [nit] Rename x.\n- security: CHANGES\n  - [blocker] SQL injection, c​loses #3.\n')
  expect(r).toMatchObject({ pr: 7, verdict: 'CHANGES' })
  expect(ctx.calls).toContainEqual(['git', 'worktree', 'remove', WT])
  expect(ctx.calls).toContainEqual(['rm', '-rf', DIR])
  expect(ctx.calls.some(c => c.includes('push'))).toBe(false)
})

test('reviewPost waits for all routed reviews', async () => {
  const ctx = fakeCtx({ files: postFiles(), replies: removeReplies })
  const t = tracker()
  await expect(reviewPost(ctx, t, 7)).rejects.toMatchObject({ code: 'reviews-missing' })
  expect(t.upserts).toEqual([])
  expect(ctx.calls).toEqual([])
})

test('reviewPost refuses a folder without a PR review job', async () => {
  const ctx = fakeCtx({ files: CFG })
  await expect(reviewPost(ctx, tracker(), 7)).rejects.toMatchObject({ code: 'no-review' })
})
