import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)

const MARKERS = ['go.mod', 'go.work']
const SERVERS = ['github.com/go-chi/chi', 'github.com/gin-gonic/gin', 'github.com/labstack/echo']
const CONFIGS = ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json']
const TOOLS = ['go', 'gofumpt', 'golangci-lint', 'govulncheck']

// shortcut: line match for the go and toolchain lines, not a go.mod parser; upgrade when a repo needs more
const versions = (text: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const go = /^go\s+(\S+)/m.exec(text)?.[1]
  const toolchain = /^toolchain\s+(\S+)/m.exec(text)?.[1]
  if (go !== undefined) out.go = go
  if (toolchain !== undefined) out.toolchain = toolchain
  return out
}

// The first cmd/<name>/main.go, else a main.go in the folder; null when there is none.
const entry = (files: string[], path: string): string | null => {
  const main = files
    .map(f => (path === '.' ? f : f.startsWith(`${path}/`) ? f.slice(path.length + 1) : ''))
    .filter(f => /^cmd\/[^/]+\/main\.go$/.test(f))
    .sort()[0]
  if (main !== undefined) return `./${main.slice(0, -'/main.go'.length)}`
  return files.includes(rel(path, 'main.go')) ? '.' : null
}

export const go: Stack = {
  id: 'go',

  async detect(ctx, repo, files) {
    const paths = new Set<string>()
    for (const f of files) {
      const m = MARKERS.find(n => f === n || f.endsWith(`/${n}`))
      if (m === undefined || f.split('/').includes('vendor')) continue
      paths.add(f === m ? '.' : f.slice(0, -(m.length + 1)))
    }
    const out: Detection[] = []
    for (const path of [...paths].sort()) {
      const marker = MARKERS.find(n => files.includes(rel(path, n)))
      const text = marker === undefined ? '' : await ctx.fs.read(`${repo}/${rel(path, marker)}`)
      const server = SERVERS.some(s => text.includes(s))
      const variant = server ? 'server' : files.some(f => f.startsWith(rel(path, 'cmd/'))) ? 'cli' : 'library'
      // The detection keeps the golangci-lint config, so steps needs no second file listing.
      const e = server ? entry(files, path) : null
      out.push({
        stack: 'go', path, variant, versions: versions(text),
        tools: [...TOOLS, ...CONFIGS.filter(c => files.includes(rel(path, c)))],
        ...(e === null ? {} : { entry: e }),
      })
    }
    return out
  },

  requires() {
    return [
      { cmd: 'go', versionArgs: ['version'], fix: 'brew install go' },
      { cmd: 'gofumpt', versionArgs: ['--version'], fix: 'brew install gofumpt' },
      { cmd: 'golangci-lint', versionArgs: ['--version'], fix: 'brew install golangci-lint' },
      { cmd: 'govulncheck', versionArgs: ['-version'], fix: 'go install golang.org/x/vuln/cmd/govulncheck@latest' },
    ]
  },

  async steps(_ctx: Ctx, _read: ReadFile, d: Detection): Promise<Step[]> {
    const mk = (name: Step['name'], argv: string[]): Step => ({ name, argv, cwd: d.path, source: 'default', stack: d.stack })
    return [
      mk('install', ['go', 'mod', 'download']),
      // gofumpt -l exits 0 even when it lists files, so the step fails on any output.
      mk('format', ['sh', '-c', 'out=$(gofumpt -l .); [ -z "$out" ] || { echo "$out"; exit 1; }']),
      mk('lint', ['golangci-lint', 'run', './...']),
      mk('typecheck', ['go', 'vet', './...']),
      mk('build', ['go', 'build', './...']),
      mk('test', ['go', 'test', '-race', './...']),
      mk('audit', ['govulncheck', './...']),
      ...(d.entry === undefined ? [] : [mk('start', ['go', 'run', d.entry])]),
    ]
  },
}
