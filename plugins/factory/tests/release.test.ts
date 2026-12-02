import { expect, test } from 'claude-code/testing'
import { nextVersion, release } from '../lib/release.ts'
import { fakeCtx } from './support/host.ts'

const pr = (title: string, labels: string[] = []) => ({ title, labels })

test('a fix gives a patch, a feat a minor, a breaking change a major', () => {
  expect(nextVersion('v1.2.3', [pr('fix: a', ['type:fix'])])).toBe('v1.2.4')
  expect(nextVersion('v1.2.3', [pr('fix: a', ['type:fix']), pr('feat: b', ['type:feat'])])).toBe('v1.3.0')
  expect(nextVersion('v1.2.3', [pr('feat!: b', ['type:feat', 'type:breaking'])])).toBe('v2.0.0')
})

test('before 1.0.0 a breaking change gives a minor', () => {
  expect(nextVersion('v0.4.2', [pr('feat!: b', ['type:feat', 'type:breaking'])])).toBe('v0.5.0')
  expect(nextVersion('v0.4.2', [pr('feat: b', ['type:feat'])])).toBe('v0.5.0')
  expect(nextVersion('v0.4.2', [pr('fix: b', ['type:fix'])])).toBe('v0.4.3')
})

test('without a type label the title gives the type', () => {
  expect(nextVersion('v1.0.0', [pr('feat(x): b')])).toBe('v1.1.0')
  expect(nextVersion('v1.0.0', [pr('fix!: b')])).toBe('v2.0.0')
})

test('no tag starts from 0.0.0, and only other types give no version', () => {
  expect(nextVersion(null, [pr('feat: b', ['type:feat'])])).toBe('v0.1.0')
  expect(nextVersion('v1.0.0', [pr('docs: b', ['type:docs']), pr('chore: c')])).toBeNull()
  expect(nextVersion('v1.0.0', [])).toBeNull()
})

const TAGS = ['gh', 'api', 'repos/o/r/tags?per_page=100', '--paginate', '--jq', '.[]']
const tags = JSON.stringify({ name: 'v0.9.0', commit: { sha: 'a' } }) + '\n' + JSON.stringify({ name: 'v0.10.0', commit: { sha: 'b' } }) + '\n' + JSON.stringify({ name: 'nightly', commit: { sha: 'c' } })
const replies = [
  { argv: TAGS, result: { stdout: tags } },
  { argv: ['gh', 'api', 'repos/o/r/commits/b', '--jq', '.commit.committer.date'], result: { stdout: '2026-11-01T10:00:00Z' } },
  {
    argv: ['gh', 'api', '-X', 'GET', 'search/issues', '-f', 'q=repo:o/r is:pr is:merged base:main merged:>2026-11-01T10:00:00Z', '-f', 'per_page=100', '--paginate', '--jq', '.items[]'],
    result: { stdout: JSON.stringify({ number: 5, title: 'feat: x', labels: [{ name: 'type:feat' }] }) + '\n' + JSON.stringify({ number: 6, title: 'fix: y', labels: [] }) },
  },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/releases'], result: { stdout: 'https://github.com/o/r/releases/tag/untagged-1' } },
]

test('a preview proposes the version from the highest SemVer tag and creates nothing', async () => {
  const ctx = fakeCtx({ replies })
  const r = await release(ctx, 'o/r', 'main', false)
  expect(r).toEqual({ last: 'v0.10.0', version: 'v0.11.0', prs: [{ number: 5, title: 'feat: x', type: 'feat' }, { number: 6, title: 'fix: y', type: 'fix' }] })
  expect(ctx.calls.some(c => c.includes('POST'))).toBe(false)
})

test('apply creates a draft release with generated notes and returns its link', async () => {
  const ctx = fakeCtx({ replies })
  const r = await release(ctx, 'o/r', 'main', true)
  expect(r.url).toBe('https://github.com/o/r/releases/tag/untagged-1')
  const post = ctx.calls.find(c => c.includes('POST'))!
  expect(post).toEqual(['gh', 'api', '-X', 'POST', 'repos/o/r/releases', '--input', '-', '--jq', '.html_url'])
})

test('apply sends draft true, never a published release', async () => {
  const ctx = fakeCtx({ replies })
  let body = ''
  const run = ctx.run
  ctx.run = async (argv, opts) => {
    if (argv.includes('POST')) body = opts?.stdin ?? ''
    return run(argv, opts)
  }
  await release(ctx, 'o/r', 'main', true)
  expect(JSON.parse(body)).toEqual({ tag_name: 'v0.11.0', target_commitish: 'main', name: 'v0.11.0', draft: true, generate_release_notes: true })
})

test('nothing to release gives an error', async () => {
  const ctx = fakeCtx({ replies: [{ argv: TAGS }, { argv: ['gh', 'api', '-X', 'GET', 'search/issues'], result: { stdout: JSON.stringify({ number: 7, title: 'docs: z', labels: [] }) } }] })
  await expect(release(ctx, 'o/r', 'main', true)).rejects.toThrow('no feat, fix or breaking PR')
})
