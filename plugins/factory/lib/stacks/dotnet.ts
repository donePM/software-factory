import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)
const dir = (f: string): string => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')
const under = (p: string, d: string): boolean => d === '.' || p === d || p.startsWith(`${d}/`)
const skip = (f: string): boolean => f.split('/').some(s => s === 'bin' || s === 'obj')

// The strict tool set: analyzers at latest-all, nullable on, and every warning as an error.
const STRICT = ['-warnaserror', '-p:TreatWarningsAsErrors=true', '-p:Nullable=enable', '-p:AnalysisLevel=latest-all', '-p:EnforceCodeStyleInBuild=true']

// shortcut: regex match on global.json and the project XML, not a JSON or MSBuild parser; upgrade when a repo needs more
const sdk = (globalJson: string): string | undefined => /"sdk"\s*:\s*\{[^}]*"version"\s*:\s*"([^"]+)"/.exec(globalJson)?.[1]
const framework = (csproj: string): string | undefined => /<TargetFrameworks?>\s*([^<;\s]+)/.exec(csproj)?.[1]
const isWeb = (csproj: string): boolean => /Sdk="Microsoft\.NET\.Sdk\.Web"/.test(csproj)
const isExe = (csproj: string): boolean => /<OutputType>\s*Exe\s*<\/OutputType>/i.test(csproj)

// The nearest global.json at the path or above it: dotnet looks upward the same way.
const globalJsonOf = (files: string[], path: string): string | undefined => {
  for (let p = path; ; p = dir(p)) {
    if (files.includes(rel(p, 'global.json'))) return rel(p, 'global.json')
    if (p === '.') return undefined
  }
}

export const dotnet: Stack = {
  id: 'dotnet',

  async detect(ctx, repo, files) {
    const kept = files.filter(f => !skip(f))
    const slns = kept.filter(f => f.endsWith('.sln')).sort()
    const projects = kept.filter(f => f.endsWith('.csproj')).sort()
    // A solution covers the project files below it: dotnet builds them all from the solution.
    const targets = [
      ...slns.filter(s => !slns.some(o => o !== s && dir(o) !== dir(s) && under(dir(s), dir(o)))),
      ...projects.filter(p => !slns.some(s => under(dir(p), dir(s)))),
    ]
    const out: Detection[] = []
    const seen = new Set<string>()
    for (const target of targets) {
      const path = dir(target)
      if (seen.has(path)) continue
      seen.add(path)
      const own = target.endsWith('.sln') ? projects.filter(p => under(dir(p), path)) : [target]
      const texts = await Promise.all(own.map(async p => [p, await ctx.fs.read(`${repo}/${p}`)] as const))
      const web = texts.find(([, t]) => isWeb(t))?.[0]
      const variant = web !== undefined ? 'web' : texts.some(([, t]) => isExe(t)) ? 'console' : 'library'
      const versions: Record<string, string> = {}
      const gj = globalJsonOf(files, path)
      const sdkVersion = gj === undefined ? undefined : sdk(await ctx.fs.read(`${repo}/${gj}`))
      const tfm = texts.map(([, t]) => framework(t)).find(v => v !== undefined)
      if (sdkVersion !== undefined) versions.sdk = sdkVersion
      if (tfm !== undefined) versions['target-framework'] = tfm
      const local = (f: string): string => (path === '.' ? f : f.slice(path.length + 1))
      out.push({
        stack: 'dotnet', path, variant, versions, tools: ['dotnet'],
        entry: local(target),
        ...(web === undefined ? {} : { project: local(web) }),
      })
    }
    return out
  },

  requires() {
    return [{ cmd: 'dotnet', versionArgs: ['--version'], fix: 'brew install --cask dotnet-sdk' }]
  },

  async steps(_ctx: Ctx, _read: ReadFile, d: Detection): Promise<Step[]> {
    const mk = (name: Step['name'], argv: string[]): Step => ({ name, argv, cwd: d.path, source: 'default', stack: d.stack })
    const t = d.entry ?? ''
    return [
      mk('install', ['dotnet', 'restore', t]),
      mk('format', ['dotnet', 'format', t, '--verify-no-changes', '--no-restore']),
      // The compiler is the linter and the type checker: the analyzers and nullable checks run in the build.
      mk('build', ['dotnet', 'build', t, '--no-restore', ...STRICT]),
      mk('test', ['dotnet', 'test', t, '--no-build']),
      // `dotnet list package --vulnerable` exits 0 on findings; a NuGet audit restore with warnings as errors fails.
      mk('audit', ['dotnet', 'restore', t, '--force', '-p:NuGetAudit=true', '-p:NuGetAuditMode=all', '-p:NuGetAuditLevel=low', '-warnaserror']),
      ...(d.variant === 'web' && d.project !== undefined ? [mk('start', ['dotnet', 'run', '--project', d.project, '--no-build'])] : []),
    ]
  },
}
