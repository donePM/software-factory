import { expect, test } from 'claude-code/testing'
import { TOOLS } from '../hooks/tools.ts'
import { uploadAssets } from '../lib/assets.ts'
import { defaultConfig, writeConfig } from '../lib/config.ts'
import { fakeCtx } from './support/host.ts'
import type { Reply } from './support/host.ts'

const DIR = '/repo/.factory/jobs/7/design-1'
const A = `${DIR}/a.png`
const B = `${DIR}/b.png`
const REF = ['gh', 'api', 'repos/o/r/git/ref/heads/factory-assets', '--jq', '.object.sha']

const replies = (parent: string | null, commit = 'c2'): Reply[] => [
  parent === null
    ? { argv: REF, result: { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' } }
    : { argv: REF, result: { stdout: parent } },
  { argv: ['openssl', 'base64', '-A', '-in', A], result: { stdout: 'QUFB' } },
  { argv: ['openssl', 'base64', '-A', '-in', B], result: { stdout: 'QkJC' } },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/blobs', '--input', `${A}.blob.json`], result: { stdout: 'blobA' } },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/blobs', '--input', `${B}.blob.json`], result: { stdout: 'blobB' } },
  { argv: ['gh', 'api', `repos/o/r/git/commits/${parent}`, '--jq', '.tree.sha'], result: { stdout: 'tree1' } },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/trees'], result: { stdout: 'tree2' } },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/commits'], result: { stdout: commit } },
  { argv: ['gh', 'api', '-X', 'PATCH', 'repos/o/r/git/refs/heads/factory-assets'] },
  { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/refs'] },
  { argv: ['rm', '-rf'] },
]

const bodies = (ctx: ReturnType<typeof fakeCtx>) => {
  const out: Record<string, unknown> = {}
  const run = ctx.run
  ctx.run = async (argv, opts) => {
    if (opts?.stdin !== undefined) out[argv[4] ?? ''] = JSON.parse(opts.stdin)
    return run(argv, opts)
  }
  return out
}

test('the first upload creates the orphan branch with a root commit', async () => {
  const ctx = fakeCtx({ replies: replies(null, 'c1') })
  const sent = bodies(ctx)
  const r = await uploadAssets(ctx, 'o/r', { issue: 7, round: 'design-1', files: [A, B] })
  expect(ctx.files[`${A}.blob.json`]).toBe(JSON.stringify({ encoding: 'base64', content: 'QUFB' }))
  expect(sent['repos/o/r/git/trees']).toEqual({
    tree: [
      { path: '7/design-1/a.png', mode: '100644', type: 'blob', sha: 'blobA' },
      { path: '7/design-1/b.png', mode: '100644', type: 'blob', sha: 'blobB' },
    ],
  })
  expect(sent['repos/o/r/git/commits']).toEqual({ message: 'chore(assets): add the images of #7 design-1', tree: 'tree2', parents: [] })
  expect(sent['repos/o/r/git/refs']).toEqual({ ref: 'refs/heads/factory-assets', sha: 'c1' })
  expect(ctx.calls.some(c => c.includes('PATCH'))).toBe(false)
  expect(r).toEqual({
    sha: 'c1',
    folder: 'https://github.com/o/r/tree/c1/7/design-1',
    images: [
      { name: 'a.png', url: 'https://github.com/o/r/blob/c1/7/design-1/a.png?raw=true' },
      { name: 'b.png', url: 'https://github.com/o/r/blob/c1/7/design-1/b.png?raw=true' },
    ],
  })
})

test('a later upload adds a commit on top, so earlier SHA-pinned URLs stay valid', async () => {
  const ctx = fakeCtx({ replies: replies('c1') })
  const sent = bodies(ctx)
  const r = await uploadAssets(ctx, 'o/r', { issue: 7, round: 'design-1', files: [A] })
  expect(sent['repos/o/r/git/trees']).toEqual({ base_tree: 'tree1', tree: [{ path: '7/design-1/a.png', mode: '100644', type: 'blob', sha: 'blobA' }] })
  expect((sent['repos/o/r/git/commits'] as { parents: string[] }).parents).toEqual(['c1'])
  // No force: a ref that moved meanwhile fails the update instead of dropping the other commit.
  expect(sent['repos/o/r/git/refs/heads/factory-assets']).toEqual({ sha: 'c2', force: false })
  expect(r.images[0]!.url).toBe('https://github.com/o/r/blob/c2/7/design-1/a.png?raw=true')
})

test('the temp blob files are removed after the upload', async () => {
  const ctx = fakeCtx({ replies: replies('c1') })
  await uploadAssets(ctx, 'o/r', { issue: 7, round: 'design-1', files: [A] })
  expect(ctx.calls).toContainEqual(['rm', '-rf', `${A}.blob.json`])
})

test('only images below the job folders go up', async () => {
  const ctx = fakeCtx({ replies: replies('c1') })
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: '1', files: ['/home/u/.ssh/id_rsa.png'] })).rejects.toThrow('below /repo/.factory/jobs/')
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: '1', files: ['/repo/.factory/jobs/7/../../../secret.png'] })).rejects.toThrow('below /repo/.factory/jobs/')
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: '1', files: [`${DIR}/notes.md`] })).rejects.toThrow('image')
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: '1', files: [A, `/repo/.factory/jobs/7/x/a.png`] })).rejects.toThrow('a.png')
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: '../x', files: [A] })).rejects.toThrow('round')
  expect(ctx.calls.length).toBe(0)
})

test('the HTML drafts go up only with html: true and come back as pages', async () => {
  const page = `${DIR}/draft-a.html`
  const ctx = fakeCtx({ replies: [...replies('c1'), { argv: ['openssl', 'base64', '-A', '-in', page], result: { stdout: 'PHA+' } },
    { argv: ['gh', 'api', '-X', 'POST', 'repos/o/r/git/blobs', '--input', `${page}.blob.json`], result: { stdout: 'blobP' } }] })
  await expect(uploadAssets(ctx, 'o/r', { issue: 7, round: 'design-1', files: [page] })).rejects.toThrow('image')
  const r = await uploadAssets(ctx, 'o/r', { issue: 7, round: 'design-1', files: [A, page], html: true })
  expect(r.images).toEqual([{ name: 'a.png', url: 'https://github.com/o/r/blob/c2/7/design-1/a.png?raw=true' }])
  expect(r.pages).toEqual([{ name: 'draft-a.html', url: 'https://github.com/o/r/blob/c2/7/design-1/draft-a.html' }])
})

test('the assets_upload tool reads the repo from the config', async () => {
  const ctx = fakeCtx({ replies: replies('c1') })
  await writeConfig(ctx, defaultConfig('https://github.com/o/r', 'main', []))
  const r = await TOOLS.find(t => t.name === 'assets_upload')!.handler(ctx, { issue: 7, round: 'design-1', files: [A] })
  expect((r as { sha: string }).sha).toBe('c2')
})
