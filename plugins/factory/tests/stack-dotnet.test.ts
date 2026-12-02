import { expect, test } from 'claude-code/testing'
import { dotnet } from '../lib/stacks/dotnet.ts'
import { STACKS } from '../lib/stacks/index.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { dotnetConsole } from './fixtures/dotnet-console.ts'
import { dotnetLibrary } from './fixtures/dotnet-library.ts'
import { dotnetWeb } from './fixtures/dotnet-web.ts'
import { fakeCtx } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>): Promise<Detection[]> =>
  dotnet.detect(fakeCtx({ files: inRepo(files) }), '/repo', Object.keys(files))
const stepsOf = async (files: Record<string, string>) => {
  const [d] = await detect(files)
  return dotnet.steps(fakeCtx(), async r => files[r] ?? null, d!)
}
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)

test('the dotnet stack is registered', () => {
  expect(STACKS.some(s => s.id === 'dotnet')).toBe(true)
})

test('detects an ASP.NET solution once, reads the SDK and the target framework, skips bin and obj', async () => {
  const ds = await detect(dotnetWeb)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({
    stack: 'dotnet', path: '.', variant: 'web', entry: 'Shop.sln', project: 'src/Shop.Api/Shop.Api.csproj',
    versions: { sdk: '8.0.404', 'target-framework': 'net8.0' },
  })
  expect(ds[0]!.tools).toEqual(['dotnet'])
})

test('detects a library from a lone project file and a console app from OutputType Exe', async () => {
  const [l] = await detect(dotnetLibrary)
  expect(l).toMatchObject({ path: 'lib', variant: 'library', entry: 'Text.csproj', versions: { 'target-framework': 'net8.0' } })
  expect(l!.project).toBeUndefined()
  const [c] = await detect(dotnetConsole)
  expect(c).toMatchObject({ path: '.', variant: 'console', entry: 'Tool.csproj', versions: { 'target-framework': 'net9.0' } })
})

test('reads global.json from a parent folder', async () => {
  const [d] = await detect({ 'global.json': '{ "sdk": { "version": "9.0.100" } }\n', ...dotnetLibrary })
  expect(d!.versions.sdk).toBe('9.0.100')
})

test('requires the dotnet SDK with a fix', async () => {
  const [d] = await detect(dotnetWeb)
  const reqs = dotnet.requires(d!)
  expect(reqs.map(r => r.cmd)).toEqual(['dotnet'])
  expect(reqs.every(r => r.fix !== '' && r.versionArgs.length > 0)).toBe(true)
})

test('a web solution gets the strict default steps and starts its web project', async () => {
  const steps = await stepsOf(dotnetWeb)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'build', 'test', 'audit', 'start'])
  expect(argvOf(steps, 'install')).toEqual([['dotnet', 'restore', 'Shop.sln']])
  expect(argvOf(steps, 'format')).toEqual([['dotnet', 'format', 'Shop.sln', '--verify-no-changes', '--no-restore']])
  expect(argvOf(steps, 'build')).toEqual([[
    'dotnet', 'build', 'Shop.sln', '--no-restore', '-warnaserror',
    '-p:TreatWarningsAsErrors=true', '-p:Nullable=enable', '-p:AnalysisLevel=latest-all', '-p:EnforceCodeStyleInBuild=true',
  ]])
  expect(argvOf(steps, 'test')).toEqual([['dotnet', 'test', 'Shop.sln', '--no-build']])
  expect(argvOf(steps, 'audit')).toEqual([[
    'dotnet', 'restore', 'Shop.sln', '--force', '-p:NuGetAudit=true', '-p:NuGetAuditMode=all', '-p:NuGetAuditLevel=low', '-warnaserror',
  ]])
  expect(argvOf(steps, 'start')).toEqual([['dotnet', 'run', '--project', 'src/Shop.Api/Shop.Api.csproj', '--no-build']])
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'dotnet')).toBe(true)
})

test('a library and a console app have no start step and keep their path as cwd', async () => {
  const lib = await stepsOf(dotnetLibrary)
  expect(lib.some(s => s.name === 'start')).toBe(false)
  expect(lib.every(s => s.cwd === 'lib')).toBe(true)
  expect(argvOf(lib, 'install')).toEqual([['dotnet', 'restore', 'Text.csproj']])
  const con = await stepsOf(dotnetConsole)
  expect(con.some(s => s.name === 'start')).toBe(false)
})

test('a solution covers the project files below it', async () => {
  const ds = await detect({ ...dotnetWeb, 'other/Other.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n' })
  expect(ds.map(d => d.path)).toEqual(['.'])
})
