import { expect, test } from 'claude-code/testing'
import { FactoryError } from '../lib/exec.ts'
import { CC_ERE, CC_PATTERN } from '../lib/conventional.ts'
import { planRepoFiles, writeRepoFiles } from '../lib/repofiles.ts'
import type { Step } from '../lib/stacks/types.ts'
import { fakeCtx, type Reply } from './support/host.ts'

const replies: Reply[] = [
  { argv: ['gh', 'api', 'repos/a/b'], result: { stdout: '{"description":"Tiny tool."}' } },
  { argv: ['gh', 'api', 'gitignore/templates/Node'], result: { stdout: '{"source":"node_modules/\\n"}' } },
  { argv: ['gh', 'api', 'licenses/mit'], result: { stdout: '{"body":"Copyright (c) [year] [fullname]\\n"}' } },
]
const NODE = [{ id: 'node', path: '.' }]

test('plan lists only the missing common files', async () => {
  const ctx = fakeCtx({ replies, files: { '/repo/README.md': 'mine\n', '/repo/.editorconfig': 'x\n' } })
  const r = await planRepoFiles(ctx, 'a/b', NODE)
  expect(r.files.map(f => f.path)).toEqual(['CHANGELOG.md', '.gitignore', 'SECURITY.md', '.github/pull_request_template.md', '.github/release.yml', '.github/dependabot.yml', '.github/workflows/conventional.yml', '.github/workflows/update-changelog.yml'])
  expect(r.askLicense).toBe(true)
  expect(ctx.files['/repo/README.md']).toBe('mine\n')
})

test('plan fills the templates from repo and stacks', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', NODE, 'mit')
  const text = (p: string) => r.files.find(f => f.path === p)!.content
  expect(r.files.map(f => f.path)).toEqual(['README.md', 'CHANGELOG.md', '.gitignore', '.editorconfig', 'SECURITY.md', 'LICENSE', '.github/pull_request_template.md', '.github/release.yml', '.github/dependabot.yml', '.github/workflows/conventional.yml', '.github/workflows/update-changelog.yml'])
  expect(text('README.md')).toContain('# b\n')
  expect(text('README.md')).toContain('Tiny tool.')
  expect(text('README.md')).toContain('actions/workflows/tests.yml/badge.svg')
  expect(text('README.md')).toContain('img.shields.io/github/license/a/b')
  expect(text('CHANGELOG.md')).toContain('## [Unreleased]')
  expect(text('.gitignore')).toContain('node_modules/')
  expect(text('.gitignore')).toContain('.DS_Store')
  expect(text('.gitignore')).toContain('!.env.example')
  expect(text('.editorconfig')).toContain('end_of_line = lf')
  expect(text('SECURITY.md')).toContain('https://github.com/a/b/security/advisories/new')
  expect(text('LICENSE')).toBe('Copyright (c) 2026 a\n')
  expect(r.askLicense).toBe(false)
})

test('license none creates no LICENSE and the README says so', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', [], 'none')
  expect(r.files.some(f => f.path === 'LICENSE')).toBe(false)
  expect(r.askLicense).toBe(false)
  const readme = r.files.find(f => f.path === 'README.md')!.content
  expect(readme).toContain('No license yet.')
  expect(readme).not.toContain('github/license')
})

test('an existing LICENSE asks nothing', async () => {
  const r = await planRepoFiles(fakeCtx({ replies, files: { '/repo/LICENSE': 'x' } }), 'a/b', [])
  expect(r.askLicense).toBe(false)
})

test('an unknown license key fails with a fix', async () => {
  const err = await planRepoFiles(fakeCtx({ replies }), 'a/b', [], 'nope').catch(e => e)
  expect(err).toBeInstanceOf(FactoryError)
  expect((err as FactoryError).code).toBe('bad-input')
})

test('write creates the missing files and keeps the existing ones', async () => {
  const ctx = fakeCtx({ replies, files: { '/repo/README.md': 'mine\n' } })
  const plan = await planRepoFiles(ctx, 'a/b', NODE)
  const written = await writeRepoFiles(ctx, plan.files)
  expect(written.every(f => f.created)).toBe(true)
  expect(ctx.files['/repo/README.md']).toBe('mine\n')
  expect(ctx.files['/repo/CHANGELOG.md']).toContain('Keep a Changelog')
  expect(ctx.files['/repo/LICENSE']).toBeUndefined()
})

test('plan adds the PR template, release.yml and dependabot.yml', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', [{ id: 'node', path: 'web' }, { id: 'claude-plugin', path: '.' }], 'none')
  const text = (p: string) => r.files.find(f => f.path === p)!.content
  expect(text('.github/pull_request_template.md')).toContain('Closes #')
  const release = text('.github/release.yml')
  for (const label of ['type:breaking', 'type:feat', 'type:fix', 'type:docs', 'dependencies', 'skip-changelog', '"*"']) expect(release).toContain(label)
  const dependabot = text('.github/dependabot.yml')
  expect(dependabot).toContain('package-ecosystem: github-actions')
  expect(dependabot).toContain('package-ecosystem: npm\n    directory: /web')
  expect(dependabot).toContain('interval: weekly')
  expect(dependabot).toContain('prefix: chore(deps)')
  expect(dependabot).toContain('groups:')
})

test('an existing PR template, release.yml or dependabot.yml stays unchanged', async () => {
  const files = { '/repo/.github/pull_request_template.md': 'a', '/repo/.github/release.yml': 'b', '/repo/.github/dependabot.yml': 'c' }
  const r = await planRepoFiles(fakeCtx({ replies, files }), 'a/b', NODE, 'none')
  expect(r.files.some(f => f.path.startsWith('.github/') && !f.path.startsWith('.github/workflows/'))).toBe(false)
})

test('plan adds conventional.yml with the gate pattern, the base branch and a label job without checkout', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', NODE, 'none', 'trunk')
  const yml = r.files.find(f => f.path === '.github/workflows/conventional.yml')!.content
  expect(yml).toContain(`re='${CC_ERE}'`)
  expect(yml).toContain('branches: [trunk]')
  expect(yml).toContain('pull_request_target:')
  expect(yml).toContain('types: [opened, edited, synchronize, reopened]')
  expect(yml).toContain('GITHUB_STEP_SUMMARY')
  expect(yml).toContain('type:breaking')
  expect(yml).toContain('pull-requests: write')
  expect(yml).not.toContain('actions/checkout')
  expect(yml).not.toContain('uses:')
  // Untrusted text reaches the shell only through env, never through an expression in run.
  const runs = [...yml.matchAll(/run: \|\n((?: {10}.*\n|\n)*)/g)].map(m => m[1]!)
  expect(runs.length).toBe(2)
  for (const run of runs) expect(run).not.toContain('${{')
})

test('the workflow pattern accepts and rejects the same titles as the gate', () => {
  const ere = new RegExp(CC_ERE.replace('[^[:space:]]', '\\S'))
  for (const t of ['feat: x', 'fix(api)!: y', 'chore(deps): bump', 'Feat: x', 'feat:x', 'feat(API): x', 'update readme']) expect(ere.test(t)).toBe(CC_PATTERN.test(t))
})

test('an existing conventional.yml stays unchanged', async () => {
  const r = await planRepoFiles(fakeCtx({ replies, files: { '/repo/.github/workflows/conventional.yml': 'x' } }), 'a/b', NODE, 'none')
  expect(r.files.some(f => f.path === '.github/workflows/conventional.yml')).toBe(false)
})

test('plan adds update-changelog.yml that runs only on a published release and opens a PR', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', NODE, 'none', 'trunk')
  const yml = r.files.find(f => f.path === '.github/workflows/update-changelog.yml')!.content
  expect(yml).toContain('on:\n  release:\n    types: [published]\n\npermissions:')
  expect(yml).not.toContain('workflow_dispatch')
  expect(yml).not.toContain('pull_request')
  expect(yml).toContain('BASE: trunk')
  expect(yml).toContain('contents: write')
  expect(yml).toContain('pull-requests: write')
  expect(yml).toContain('changelog/$TAG')
  expect(yml).toContain('gh pr create')
  expect(yml).toContain('--label skip-changelog')
  expect(yml).toContain('docs(changelog): update CHANGELOG for $TAG')
  expect(yml).toContain('## [Unreleased]')
  expect(yml).toContain('GITHUB_STEP_SUMMARY')
  expect(yml).not.toContain('uses:')
  // The tag and the notes reach the shell only through env and files, never through an expression in run.
  const runs = [...yml.matchAll(/run: \|\n((?: {10}.*\n|\n)*)/g)].map(m => m[1]!)
  expect(runs.length).toBe(1)
  for (const run of runs) expect(run).not.toContain('${{')
})

test('an existing update-changelog.yml stays unchanged', async () => {
  const r = await planRepoFiles(fakeCtx({ replies, files: { '/repo/.github/workflows/update-changelog.yml': 'x' } }), 'a/b', NODE, 'none')
  expect(r.files.some(f => f.path === '.github/workflows/update-changelog.yml')).toBe(false)
})

const SHA = (c: string) => c.repeat(40)
const pins: Reply[] = [
  { argv: ['gh', 'api', 'repos/actions/checkout/releases/latest'], result: { stdout: '{"tag_name":"v9.1.0"}' } },
  { argv: ['gh', 'api', 'repos/actions/checkout/commits/v9.1.0'], result: { stdout: `{"sha":"${SHA('a')}"}` } },
  { argv: ['gh', 'api', 'repos/actions/setup-node/releases/latest'], result: { stdout: '{"tag_name":"v8.0.0"}' } },
  { argv: ['gh', 'api', 'repos/actions/setup-node/commits/v8.0.0'], result: { stdout: `{"sha":"${SHA('b')}"}` } },
]
const STEPS: Step[] = [
  { name: 'install', argv: ['pnpm', 'install', '--frozen-lockfile'], cwd: './web', source: 'default', stack: 'node' },
  { name: 'lint', argv: ['vp', 'lint'], cwd: './web', source: 'default', stack: 'node' },
  { name: 'lint', argv: ['claude', 'plugin', 'validate', '.'], cwd: '.', source: 'default', stack: 'claude-plugin' },
  { name: 'test', argv: ['sh', '-c', 'make it: now'], cwd: '.', source: 'config', stack: 'claude-plugin' },
  { name: 'start', argv: ['vp', 'dev'], cwd: './web', source: 'default', stack: 'node' },
]

test('plan adds tests.yml with the gate steps and actions pinned to the commit of their latest release', async () => {
  const ctx = fakeCtx({ replies: [...replies, ...pins], files: { '/repo/web/.nvmrc': '24\n' } })
  const r = await planRepoFiles(ctx, 'a/b', NODE, 'none', 'trunk', STEPS)
  const yml = r.files.find(f => f.path === '.github/workflows/tests.yml')!.content
  expect(yml).toContain('branches: [trunk]')
  expect(yml).toContain('permissions:\n  contents: read')
  expect(yml).toContain('concurrency:')
  expect(yml).toContain('timeout-minutes:')
  expect(yml).toContain(`uses: actions/checkout@${SHA('a')} # v9.1.0`)
  expect(yml).toContain(`uses: actions/setup-node@${SHA('b')} # v8.0.0`)
  expect(yml).toContain('node-version-file: web/.nvmrc')
  expect(yml).toContain('corepack enable')
  expect(yml).toContain('npm install -g vite-plus @anthropic-ai/claude-code')
  expect(yml).toContain('working-directory: ./web\n        run: |\n          pnpm install --frozen-lockfile')
  expect(yml).toContain('run: |\n          make it: now')
  expect(yml).not.toContain('vp dev')
  for (const line of yml.split('\n').filter(l => /^\s*-?\s*uses:/.test(l))) expect(line).toMatch(/@[0-9a-f]{40} # v/)
})

test('without steps there is no tests.yml, and an existing one stays unchanged', async () => {
  const none = await planRepoFiles(fakeCtx({ replies }), 'a/b', [], 'none')
  expect(none.files.some(f => f.path === '.github/workflows/tests.yml')).toBe(false)
  const ctx = fakeCtx({ replies, files: { '/repo/.github/workflows/tests.yml': 'x' } })
  const kept = await planRepoFiles(ctx, 'a/b', NODE, 'none', 'main', STEPS)
  expect(kept.files.some(f => f.path === '.github/workflows/tests.yml')).toBe(false)
  expect(ctx.calls.some(c => c.join(' ').includes('releases/latest'))).toBe(false)
})

test('an action that cannot be pinned skips only tests.yml with a fix', async () => {
  const r = await planRepoFiles(fakeCtx({ replies }), 'a/b', NODE, 'none', 'main', STEPS)
  expect(r.files.some(f => f.path === '.github/workflows/tests.yml')).toBe(false)
  expect(r.files.some(f => f.path === '.github/workflows/conventional.yml')).toBe(true)
  expect(r.skipped).toHaveLength(1)
  expect(r.skipped[0]!.path).toBe('.github/workflows/tests.yml')
  expect(r.skipped[0]!.detail).toContain('actions/checkout')
  expect(r.skipped[0]!.fix).toContain('setup again')
})

test('tests.yml installs a tool that a shell step calls, and bun with its setup action', async () => {
  const steps: Step[] = [
    { name: 'typecheck', argv: ['sh', '-c', 'cp a b && tsc -p p'], cwd: '.', source: 'default', stack: 'claude-plugin' },
    { name: 'install', argv: ['bun', 'install'], cwd: '.', source: 'default', stack: 'node' },
  ]
  const bun: Reply[] = [
    { argv: ['gh', 'api', 'repos/oven-sh/setup-bun/releases/latest'], result: { stdout: '{"tag_name":"v3.0.0"}' } },
    { argv: ['gh', 'api', 'repos/oven-sh/setup-bun/commits/v3.0.0'], result: { stdout: `{"sha":"${SHA('e')}"}` } },
  ]
  const r = await planRepoFiles(fakeCtx({ replies: [...replies, ...pins, ...bun] }), 'a/b', [], 'none', 'main', steps)
  const yml = r.files.find(f => f.path === '.github/workflows/tests.yml')!.content
  expect(yml).toContain('npm install -g typescript')
  expect(yml).toContain(`uses: oven-sh/setup-bun@${SHA('e')} # v3.0.0`)
})

test('tests.yml sets up php with the detected version when the steps use php or composer', async () => {
  const steps: Step[] = [
    { name: 'install', argv: ['composer', 'install', '--no-interaction'], cwd: '.', source: 'default', stack: 'php' },
    { name: 'test', argv: ['php', 'artisan', 'test'], cwd: '.', source: 'default', stack: 'php' },
  ]
  const php: Reply[] = [
    { argv: ['gh', 'api', 'repos/shivammathur/setup-php/releases/latest'], result: { stdout: '{"tag_name":"2.35.0"}' } },
    { argv: ['gh', 'api', 'repos/shivammathur/setup-php/commits/2.35.0'], result: { stdout: `{"sha":"${SHA('f')}"}` } },
  ]
  const ctx = () => fakeCtx({ replies: [...replies, ...pins, ...php] })
  const yml = async (versions?: Record<string, string>) =>
    (await planRepoFiles(ctx(), 'a/b', [{ id: 'php', path: '.' }], 'none', 'main', steps, versions)).files.find(f => f.path === '.github/workflows/tests.yml')!.content
  const pinned = await yml({ php: '^8.2 || ^9.0' })
  expect(pinned).toContain(`uses: shivammathur/setup-php@${SHA('f')} # 2.35.0\n        with:\n          php-version: '8.2'\n`)
  expect(pinned).not.toContain('setup-node')
  expect(await yml()).toContain("php-version: 'latest'")
})
