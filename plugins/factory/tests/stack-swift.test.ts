import { expect, test } from 'claude-code/testing'
import { STACKS } from '../lib/stacks/index.ts'
import { swift } from '../lib/stacks/swift.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { swiftApp } from './fixtures/swift-app.ts'
import { swiftPackage } from './fixtures/swift-package.ts'
import { fakeCtx, type Reply } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>, replies: Reply[] = []): Promise<Detection[]> =>
  swift.detect(fakeCtx({ files: inRepo(files), replies }), '/repo', Object.keys(files))
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)
const LIST = ['xcodebuild', '-list', '-json', '-workspace', 'Notes.xcworkspace']
const schemes = { argv: LIST, result: { stdout: JSON.stringify({ workspace: { name: 'Notes', schemes: ['Notes', 'Store'] } }) } }

test('the swift stack is registered', () => {
  expect(STACKS.some(s => s.id === 'swift')).toBe(true)
})

test('detects a package, reads .swift-version and swift-tools-version, skips .build', async () => {
  const ds = await detect(swiftPackage)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({ stack: 'swift', path: '.', variant: 'package', versions: { swift: '6.0.2', 'swift-tools-version': '6.0' } })
  expect(ds[0]!.tools).toEqual(['swift', 'swift-format', 'swiftlint'])
})

test('detects an app from its workspace, reads the scheme, and keeps the local package', async () => {
  const ds = await detect(swiftApp, [schemes])
  expect(ds.map(d => [d.path, d.variant])).toEqual([['.', 'app'], ['Packages/Store', 'package']])
  expect(ds[0]).toMatchObject({ entry: 'Notes.xcworkspace', scheme: 'Notes' })
  expect(ds[0]!.tools).toEqual(['xcodebuild', 'swift-format', 'swiftlint'])
})

test('an app without a readable scheme list takes the project name', async () => {
  const [d] = await detect({ 'Mac/Clock.xcodeproj/project.pbxproj': '' })
  expect(d).toMatchObject({ path: 'Mac', variant: 'app', entry: 'Clock.xcodeproj', scheme: 'Clock' })
})

test('requires swift or xcodebuild, swift-format and swiftlint, each with a fix', async () => {
  const [p] = await detect(swiftPackage)
  expect(swift.requires(p!).map(r => r.cmd)).toEqual(['swift', 'swift-format', 'swiftlint'])
  const [a] = await detect(swiftApp, [schemes])
  expect(swift.requires(a!).map(r => r.cmd)).toEqual(['xcodebuild', 'swift-format', 'swiftlint'])
  expect(swift.requires(a!).every(r => r.fix !== '' && r.versionArgs.length > 0)).toBe(true)
})

test('a package gets the strict default steps', async () => {
  const [d] = await detect(swiftPackage)
  const steps = await swift.steps(fakeCtx(), async () => null, d!)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'build', 'test'])
  expect(argvOf(steps, 'install')).toEqual([['swift', 'package', 'resolve']])
  expect(argvOf(steps, 'format')).toEqual([['swift-format', 'lint', '--strict', '--recursive', '.']])
  expect(argvOf(steps, 'lint')).toEqual([['swiftlint', 'lint', '--strict']])
  expect(argvOf(steps, 'typecheck')).toEqual([
    ['swift', 'build', '-Xswiftc', '-swift-version', '-Xswiftc', '6', '-Xswiftc', '-strict-concurrency=complete', '-Xswiftc', '-warnings-as-errors'],
  ])
  expect(argvOf(steps, 'build')).toEqual([['swift', 'build']])
  expect(argvOf(steps, 'test')).toEqual([['swift', 'test']])
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'swift')).toBe(true)
})

test('an app builds and tests its scheme for macOS without code signing', async () => {
  const [d] = await detect(swiftApp, [schemes])
  const steps = await swift.steps(fakeCtx(), async () => null, d!)
  const box = ['-workspace', 'Notes.xcworkspace', '-scheme', 'Notes', '-destination', 'platform=macOS', 'CODE_SIGNING_ALLOWED=NO']
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'test'])
  expect(argvOf(steps, 'install')).toEqual([['xcodebuild', '-resolvePackageDependencies', '-workspace', 'Notes.xcworkspace', '-scheme', 'Notes']])
  expect(argvOf(steps, 'typecheck')).toEqual([
    ['xcodebuild', 'build', ...box, 'SWIFT_VERSION=6', 'SWIFT_STRICT_CONCURRENCY=complete', 'SWIFT_TREAT_WARNINGS_AS_ERRORS=YES'],
  ])
  expect(argvOf(steps, 'test')).toEqual([['xcodebuild', 'test', ...box]])
})

test('an app is not runnable without full Xcode, a package always is', async () => {
  const [a] = await detect(swiftApp, [schemes])
  const [p] = await detect(swiftPackage)
  const noXcode = fakeCtx({ replies: [{ argv: ['xcodebuild', '-version'], result: { exitCode: 1 } }] })
  expect(await swift.runnable!(noXcode, a!)).toContain('full Xcode')
  expect(await swift.runnable!(noXcode, p!)).toBe(null)
  const xcode = fakeCtx({ replies: [{ argv: ['xcodebuild', '-version'], result: { stdout: 'Xcode 16.2\n' } }] })
  expect(await swift.runnable!(xcode, a!)).toBe(null)
})
