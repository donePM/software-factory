import { FactoryError, must, normalize, rmrf } from './exec.ts'
import type { Ctx } from './types.ts'

export const ASSETS_BRANCH = 'factory-assets'
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const HTML = /\.html$/i
const ROUND = /^[a-z0-9][a-z0-9-]*$/

// html: true also takes the HTML drafts of a design round. The assets_upload tool takes only images.
export type AssetsInput = { issue: number; round: string; files: string[]; html?: boolean }
export type AssetsResult = { sha: string; folder: string; images: { name: string; url: string }[]; pages?: { name: string; url: string }[] }

// Only images and HTML drafts of the job folders go up: the branch is as public as the repo.
function check(ctx: Ctx, input: AssetsInput): string[] {
  if (!ROUND.test(input.round)) {
    throw new FactoryError('bad-input', `round must match ${ROUND.source}, got ${JSON.stringify(input.round)}`)
  }
  const jobs = normalize(`${ctx.root}/.factory/jobs`)
  const names = new Set<string>()
  return input.files.map(f => {
    const path = normalize(f)
    if (!path.startsWith(`${jobs}/`)) {
      throw new FactoryError('unsafe-path', `refusing to upload ${f}: only files below ${jobs}/ go up`, 'Save the image in the job folder first.')
    }
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!IMAGE.test(name) && !(input.html === true && HTML.test(name))) throw new FactoryError('bad-input', `${name} is not a png, jpg, gif or webp image`)
    if (names.has(name)) throw new FactoryError('bad-input', `two files are named ${name}`, 'Give each image of one call its own name.')
    names.add(name)
    return path
  })
}

async function branchHead(ctx: Ctx, repo: string): Promise<string | null> {
  try {
    return await must(ctx, ['gh', 'api', `repos/${repo}/git/ref/heads/${ASSETS_BRANCH}`, '--jq', '.object.sha'])
  } catch (e) {
    if (e instanceof FactoryError && /\(HTTP 404\)/.test(e.message)) return null
    throw e
  }
}

const post = (ctx: Ctx, repo: string, path: string, body: unknown, method = 'POST'): Promise<string> =>
  must(ctx, ['gh', 'api', '-X', method, `repos/${repo}/${path}`, '--input', '-', '--jq', '.sha'], { stdin: JSON.stringify(body) })

// Commits the images to <issue>/<round>/<name> on the orphan branch factory-assets and returns URLs pinned to the commit SHA.
// A later upload adds a commit on top, so an earlier URL stays valid. The first upload creates the branch with a root commit.
// shortcut: the base64 text goes to a temp file next to the image, so the GitHub log keeps only its path; upgrade when images must stay read-only.
export async function uploadAssets(ctx: Ctx, repo: string, input: AssetsInput): Promise<AssetsResult> {
  const files = check(ctx, input)
  const dir = `${input.issue}/${input.round}`
  const parent = await branchHead(ctx, repo)
  const tree: { path: string; mode: string; type: string; sha: string }[] = []
  for (const file of files) {
    const temp = `${file}.blob.json`
    const content = await must(ctx, ['openssl', 'base64', '-A', '-in', file])
    await ctx.fs.write(temp, JSON.stringify({ encoding: 'base64', content }))
    try {
      const sha = await must(ctx, ['gh', 'api', '-X', 'POST', `repos/${repo}/git/blobs`, '--input', temp, '--jq', '.sha'])
      tree.push({ path: `${dir}/${file.slice(file.lastIndexOf('/') + 1)}`, mode: '100644', type: 'blob', sha })
    } finally {
      await rmrf(ctx, temp)
    }
  }
  const base = parent === null ? {} : { base_tree: await must(ctx, ['gh', 'api', `repos/${repo}/git/commits/${parent}`, '--jq', '.tree.sha']) }
  const treeSha = await post(ctx, repo, 'git/trees', { ...base, tree })
  const message = `chore(assets): add the images of #${input.issue} ${input.round}`
  const sha = await post(ctx, repo, 'git/commits', { message, tree: treeSha, parents: parent === null ? [] : [parent] })
  if (parent === null) await post(ctx, repo, 'git/refs', { ref: `refs/heads/${ASSETS_BRANCH}`, sha })
  else await post(ctx, repo, `git/refs/heads/${ASSETS_BRANCH}`, { sha, force: false }, 'PATCH')
  const blob = (path: string) => ({ name: path.slice(dir.length + 1), url: `https://github.com/${repo}/blob/${sha}/${path}` })
  const pages = tree.filter(t => HTML.test(t.path)).map(t => blob(t.path))
  return {
    sha,
    folder: `https://github.com/${repo}/tree/${sha}/${dir}`,
    images: tree.filter(t => !HTML.test(t.path)).map(t => { const b = blob(t.path); return { ...b, url: `${b.url}?raw=true` } }),
    ...(pages.length === 0 ? {} : { pages }),
  }
}
