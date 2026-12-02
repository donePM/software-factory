import { expect, test } from 'claude-code/testing'
import { STACKS } from '../lib/stacks/index.ts'
import { rust } from '../lib/stacks/rust.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { rustServer } from './fixtures/rust-server.ts'
import { rustWorkspace } from './fixtures/rust-workspace.ts'
import { fakeCtx } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>): Promise<Detection[]> =>
  rust.detect(fakeCtx({ files: inRepo(files) }), '/repo', Object.keys(files))
const stepsOf = async (files: Record<string, string>) => {
  const [d] = await detect(files)
  return rust.steps(fakeCtx(), async r => files[r] ?? null, d!)
}
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)

test('the rust stack is registered', () => {
  expect(STACKS.some(s => s.id === 'rust')).toBe(true)
})

test('detects an axum server, reads toolchain and rust-version, skips target', async () => {
  const ds = await detect(rustServer)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({ stack: 'rust', path: '.', variant: 'server', versions: { toolchain: '1.82.0', 'rust-version': '1.80' } })
  expect(ds[0]!.tools).toEqual(['cargo', 'rustfmt', 'clippy', 'cargo-deny'])
})

test('a workspace is one finding at its root, its members are not', async () => {
  const ds = await detect(rustWorkspace)
  expect(ds.map(d => d.path)).toEqual(['.'])
  expect(ds[0]!.variant).toBe('workspace')
})

test('detects a binary from src/main.rs and a library otherwise', async () => {
  const [b] = await detect({ 'Cargo.toml': '[package]\nname = "b"\n', 'src/main.rs': '' })
  expect(b!.variant).toBe('binary')
  const [l] = await detect({ 'Cargo.toml': '[package]\nname = "l"\n', 'src/lib.rs': '' })
  expect(l!.variant).toBe('library')
  const [a] = await detect({ 'Cargo.toml': '[package]\nname = "a"\n[dependencies]\nactix-web = "4"\n' })
  expect(a!.variant).toBe('server')
})

test('requires cargo, rustfmt, clippy and the audit tool, each with a fix', async () => {
  const [s] = await detect(rustServer)
  expect(rust.requires(s!).map(r => r.cmd)).toEqual(['cargo', 'rustfmt', 'cargo-clippy', 'cargo-deny'])
  const [w] = await detect(rustWorkspace)
  expect(rust.requires(w!).map(r => r.cmd)).toEqual(['cargo', 'rustfmt', 'cargo-clippy', 'cargo-audit'])
  expect(rust.requires(s!).every(r => r.fix !== '' && r.versionArgs.length > 0)).toBe(true)
})

test('a server gets the strict default steps and starts with cargo run', async () => {
  const steps = await stepsOf(rustServer)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'build', 'test', 'audit', 'start'])
  expect(argvOf(steps, 'install')).toEqual([['cargo', 'fetch']])
  expect(argvOf(steps, 'format')).toEqual([['cargo', 'fmt', '--all', '--check']])
  expect(argvOf(steps, 'lint')).toEqual([['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings', '-D', 'clippy::pedantic']])
  expect(argvOf(steps, 'typecheck')).toEqual([['cargo', 'check', '--all-targets']])
  expect(argvOf(steps, 'build')).toEqual([['cargo', 'build']])
  expect(argvOf(steps, 'test')).toEqual([['cargo', 'test']])
  expect(argvOf(steps, 'audit')).toEqual([['cargo', 'deny', 'check']])
  expect(argvOf(steps, 'start')).toEqual([['cargo', 'run']])
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'rust')).toBe(true)
})

test('a workspace has no start step and audits with cargo audit', async () => {
  const steps = await stepsOf(rustWorkspace)
  expect(steps.some(s => s.name === 'start')).toBe(false)
  expect(argvOf(steps, 'audit')).toEqual([['cargo', 'audit']])
})

test('a subfolder detection keeps its path as cwd', async () => {
  const [d] = await detect({ 'svc/Cargo.toml': '[package]\nname = "svc"\n' })
  expect(d!.path).toBe('svc')
  const steps = await rust.steps(fakeCtx(), async () => null, d!)
  expect(steps.every(s => s.cwd === 'svc')).toBe(true)
})
