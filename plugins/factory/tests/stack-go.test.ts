import { expect, test } from 'claude-code/testing'
import { go } from '../lib/stacks/go.ts'
import { STACKS } from '../lib/stacks/index.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { goLibrary } from './fixtures/go-library.ts'
import { goServer } from './fixtures/go-server.ts'
import { fakeCtx } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>): Promise<Detection[]> =>
  go.detect(fakeCtx({ files: inRepo(files) }), '/repo', Object.keys(files))
const stepsOf = async (files: Record<string, string>) => {
  const [d] = await detect(files)
  return go.steps(fakeCtx(), async r => files[r] ?? null, d!)
}
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)

test('the go stack is registered', () => {
  expect(STACKS.some(s => s.id === 'go')).toBe(true)
})

test('detects a chi server, reads go and toolchain, skips vendor', async () => {
  const ds = await detect(goServer)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({ stack: 'go', path: '.', variant: 'server', versions: { go: '1.23', toolchain: 'go1.23.4' } })
  expect(ds[0]!.tools).toEqual(['go', 'gofumpt', 'golangci-lint', 'govulncheck', '.golangci.yml'])
})

test('detects a CLI from cmd/ and a library otherwise', async () => {
  const [c] = await detect({ 'go.mod': 'module x\n', 'cmd/tool/main.go': '' })
  expect(c!.variant).toBe('cli')
  const [l] = await detect(goLibrary)
  expect(l).toMatchObject({ variant: 'library', versions: { go: '1.22.1' } })
})

test('go.work and go.mod in one folder are one finding, a subfolder is its own', async () => {
  const ds = await detect({ 'go.work': 'go 1.23\n', 'go.mod': 'module x\n', 'api/go.mod': 'module y\n' })
  expect(ds.map(d => d.path).sort()).toEqual(['.', 'api'])
  const [w] = await detect({ 'go.work': 'go 1.23\n' })
  expect(w!.versions.go).toBe('1.23')
})

test('requires go and the strict tools, each with a fix', async () => {
  const [d] = await detect(goLibrary)
  expect(go.requires(d!).map(r => r.cmd)).toEqual(['go', 'gofumpt', 'golangci-lint', 'govulncheck'])
  expect(go.requires(d!).every(r => r.fix !== '' && r.versionArgs.length > 0)).toBe(true)
})

test('a server gets the strict default steps and starts its cmd entry', async () => {
  const steps = await stepsOf(goServer)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'build', 'test', 'audit', 'start'])
  expect(argvOf(steps, 'install')).toEqual([['go', 'mod', 'download']])
  expect(argvOf(steps, 'lint')).toEqual([['golangci-lint', 'run', './...']])
  expect(argvOf(steps, 'typecheck')).toEqual([['go', 'vet', './...']])
  expect(argvOf(steps, 'build')).toEqual([['go', 'build', './...']])
  expect(argvOf(steps, 'test')).toEqual([['go', 'test', '-race', './...']])
  expect(argvOf(steps, 'audit')).toEqual([['govulncheck', './...']])
  expect(argvOf(steps, 'start')).toEqual([['go', 'run', './cmd/api']])
  expect(argvOf(steps, 'format')[0]![0]).toBe('sh')
  expect(argvOf(steps, 'format')[0]!.join(' ')).toContain('gofumpt -l .')
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'go')).toBe(true)
})

test('a library has no start step; a server with main.go in the root runs it', async () => {
  expect((await stepsOf(goLibrary)).some(s => s.name === 'start')).toBe(false)
  const steps = await stepsOf({ 'go.mod': 'module x\nrequire github.com/gin-gonic/gin v1\n', 'main.go': '' })
  expect(argvOf(steps, 'start')).toEqual([['go', 'run', '.']])
})

test('a subfolder detection keeps its path as cwd', async () => {
  const [d] = await detect({ 'api/go.mod': 'module y\n' })
  expect(d!.path).toBe('api')
  const steps = await go.steps(fakeCtx(), async () => null, d!)
  expect(steps.every(s => s.cwd === 'api')).toBe(true)
})
