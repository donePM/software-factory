import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)
const under = (p: string, dir: string): boolean => dir === '.' || p.startsWith(`${dir}/`)

const SERVERS = /^(axum|actix-web|rocket)\s*=/m

// shortcut: line match for rust-version and channel, not a TOML parser; upgrade when a repo needs more
const versions = (manifest: string, toolchain: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const channel = /^channel\s*=\s*"([^"]+)"/m.exec(toolchain)?.[1]
  const rustVersion = /^rust-version\s*=\s*"([^"]+)"/m.exec(manifest)?.[1]
  if (channel !== undefined) out.toolchain = channel
  if (rustVersion !== undefined) out['rust-version'] = rustVersion
  return out
}

const variant = (text: string, files: string[], path: string): string => {
  if (!/^\[package\]/m.test(text)) return 'workspace'
  if (SERVERS.test(text)) return 'server'
  return files.includes(rel(path, 'src/main.rs')) || /^\[\[bin\]\]/m.test(text) ? 'binary' : 'library'
}

export const rust: Stack = {
  id: 'rust',

  async detect(ctx, repo, files) {
    const manifests = new Map<string, string>()
    for (const f of files) {
      if (f !== 'Cargo.toml' && !f.endsWith('/Cargo.toml')) continue
      if (f.split('/').includes('target')) continue
      const path = f === 'Cargo.toml' ? '.' : f.slice(0, -'/Cargo.toml'.length)
      manifests.set(path, await ctx.fs.read(`${repo}/${f}`))
    }
    // A workspace covers its members: cargo runs them all from the workspace root.
    const roots = [...manifests].filter(([, t]) => /^\[workspace\]/m.test(t)).map(([p]) => p)
    const out: Detection[] = []
    for (const [path, text] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
      if (roots.some(r => r !== path && under(path, r))) continue
      const tc = files.includes(rel(path, 'rust-toolchain.toml')) ? await ctx.fs.read(`${repo}/${rel(path, 'rust-toolchain.toml')}`) : ''
      // The detection keeps the audit tool, so steps needs no second file listing.
      const audit = files.includes(rel(path, 'deny.toml')) ? 'cargo-deny' : 'cargo-audit'
      out.push({ stack: 'rust', path, variant: variant(text, files, path), versions: versions(text, tc), tools: ['cargo', 'rustfmt', 'clippy', audit] })
    }
    return out
  },

  requires(d) {
    return [
      { cmd: 'cargo', versionArgs: ['--version'], fix: 'brew install rustup && rustup default stable' },
      { cmd: 'rustfmt', versionArgs: ['--version'], fix: 'rustup component add rustfmt' },
      { cmd: 'cargo-clippy', versionArgs: ['--version'], fix: 'rustup component add clippy' },
      d.tools.includes('cargo-deny')
        ? { cmd: 'cargo-deny', versionArgs: ['--version'], fix: 'cargo install --locked cargo-deny' }
        : { cmd: 'cargo-audit', versionArgs: ['--version'], fix: 'cargo install --locked cargo-audit' },
    ]
  },

  async steps(_ctx: Ctx, _read: ReadFile, d: Detection): Promise<Step[]> {
    const mk = (name: Step['name'], argv: string[]): Step => ({ name, argv, cwd: d.path, source: 'default', stack: d.stack })
    return [
      mk('install', ['cargo', 'fetch']),
      mk('format', ['cargo', 'fmt', '--all', '--check']),
      mk('lint', ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings', '-D', 'clippy::pedantic']),
      mk('typecheck', ['cargo', 'check', '--all-targets']),
      mk('build', ['cargo', 'build']),
      mk('test', ['cargo', 'test']),
      mk('audit', d.tools.includes('cargo-deny') ? ['cargo', 'deny', 'check'] : ['cargo', 'audit']),
      // A workspace needs a package name to run, so only a single server package gets a start step.
      ...(d.variant === 'server' ? [mk('start', ['cargo', 'run'])] : []),
    ]
  },
}
