import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)
const dir = (f: string): string => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')
// Build and dependency folders, and the workspace that Xcode keeps inside each project.
const skip = (f: string): boolean => f.split('/').some(s => ['.build', 'Pods', 'Carthage'].includes(s)) || /\.xcodeproj\/.+\.xcworkspace\//.test(f)

// The Xcode container of a file: 'App.xcworkspace' from 'App.xcworkspace/contents.xcworkspacedata'.
const CONTAINER = /(?:^|\/)([^/]+\.(?:xcworkspace|xcodeproj))\/(?:contents\.xcworkspacedata|project\.pbxproj)$/

// shortcut: line match for swift-tools-version, not a manifest parser; upgrade when a repo needs more
const versions = (manifest: string, pinned: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const tools = /^\/\/\s*swift-tools-version:\s*(\S+)/m.exec(manifest)?.[1]
  if (pinned.trim() !== '') out.swift = pinned.trim()
  if (tools !== undefined) out['swift-tools-version'] = tools
  return out
}

// The first scheme from `xcodebuild -list -json`, else the container name. Without Xcode the list fails.
async function scheme(ctx: Ctx, cwd: string, container: string): Promise<string> {
  const flag = container.endsWith('.xcworkspace') ? '-workspace' : '-project'
  const r = await ctx.run(['xcodebuild', '-list', '-json', flag, container], { cwd })
  try {
    const v = JSON.parse(r.stdout) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } }
    const first = (v.workspace ?? v.project)?.schemes?.[0]
    if (r.exitCode === 0 && first !== undefined) return first
  } catch {
    // An empty or broken list falls back to the container name.
  }
  return container.slice(0, container.lastIndexOf('.'))
}

const box = (d: Detection): string[] => {
  const c = d.entry ?? ''
  return [c.endsWith('.xcworkspace') ? '-workspace' : '-project', c, '-scheme', d.scheme ?? '']
}

export const swift: Stack = {
  id: 'swift',

  async detect(ctx, repo, files) {
    // One detection per folder: an app wins over a package, a workspace over a project.
    const apps = new Map<string, string>()
    const packages = new Set<string>()
    for (const f of files) {
      if (skip(f)) continue
      const c = CONTAINER.exec(f)?.[1]
      if (c !== undefined) {
        const path = dir(dir(f))
        const had = apps.get(path)
        if (had === undefined || (had.endsWith('.xcodeproj') && c.endsWith('.xcworkspace'))) apps.set(path, c)
      } else if (f === 'Package.swift' || f.endsWith('/Package.swift')) {
        packages.add(dir(f))
      }
    }
    const out: Detection[] = []
    for (const path of [...new Set([...apps.keys(), ...packages])].sort()) {
      const manifest = packages.has(path) ? await ctx.fs.read(`${repo}/${rel(path, 'Package.swift')}`) : ''
      const pin = files.includes(rel(path, '.swift-version')) ? await ctx.fs.read(`${repo}/${rel(path, '.swift-version')}`) : ''
      const container = apps.get(path)
      if (container === undefined) {
        out.push({ stack: 'swift', path, variant: 'package', versions: versions(manifest, pin), tools: ['swift', 'swift-format', 'swiftlint'] })
        continue
      }
      const cwd = path === '.' ? repo : `${repo}/${path}`
      out.push({
        stack: 'swift', path, variant: 'app', versions: versions(manifest, pin), tools: ['xcodebuild', 'swift-format', 'swiftlint'],
        entry: container, scheme: await scheme(ctx, cwd, container),
      })
    }
    return out
  },

  requires(d) {
    return [
      d.variant === 'app'
        ? { cmd: 'xcodebuild', versionArgs: ['-version'], fix: 'Install Xcode from the App Store, then run `sudo xcode-select -s /Applications/Xcode.app`.' }
        : { cmd: 'swift', versionArgs: ['--version'], fix: 'xcode-select --install' },
      { cmd: 'swift-format', versionArgs: ['--version'], fix: 'brew install swift-format' },
      { cmd: 'swiftlint', versionArgs: ['version'], fix: 'brew install swiftlint' },
    ]
  },

  // An app needs macOS with full Xcode; the Command Line Tools build only packages.
  async runnable(ctx, d) {
    if (d.variant !== 'app') return null
    const r = await ctx.run(['xcodebuild', '-version'])
    return r.exitCode === 0 ? null : 'the app needs macOS with full Xcode (the Command Line Tools build only packages)'
  },

  async steps(_ctx: Ctx, _read: ReadFile, d: Detection): Promise<Step[]> {
    const mk = (name: Step['name'], argv: string[]): Step => ({ name, argv, cwd: d.path, source: 'default', stack: d.stack })
    const style = [mk('format', ['swift-format', 'lint', '--strict', '--recursive', '.']), mk('lint', ['swiftlint', 'lint', '--strict'])]
    if (d.variant === 'app') {
      const mac = [...box(d), '-destination', 'platform=macOS', 'CODE_SIGNING_ALLOWED=NO']
      return [
        mk('install', ['xcodebuild', '-resolvePackageDependencies', ...box(d)]),
        ...style,
        mk('typecheck', ['xcodebuild', 'build', ...mac, 'SWIFT_VERSION=6', 'SWIFT_STRICT_CONCURRENCY=complete', 'SWIFT_TREAT_WARNINGS_AS_ERRORS=YES']),
        mk('test', ['xcodebuild', 'test', ...mac]),
      ]
    }
    const strict = ['-swift-version', '6', '-strict-concurrency=complete', '-warnings-as-errors'].flatMap(f => ['-Xswiftc', f])
    return [
      mk('install', ['swift', 'package', 'resolve']),
      ...style,
      mk('typecheck', ['swift', 'build', ...strict]),
      mk('build', ['swift', 'build']),
      mk('test', ['swift', 'test']),
    ]
  },
}
