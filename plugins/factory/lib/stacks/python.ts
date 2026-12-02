import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)

const MARKERS = ['pyproject.toml', 'setup.py']
const SKIP = new Set(['.venv', 'venv', 'node_modules', 'site-packages', '.tox'])
const isMarker = (f: string): boolean => MARKERS.some(n => f === n || f.endsWith(`/${n}`)) || /(^|\/)requirements[^/]*\.txt$/.test(f)

const pm = (files: string[], path: string): string =>
  files.includes(rel(path, 'uv.lock')) ? 'uv' : files.includes(rel(path, 'poetry.lock')) ? 'poetry' : 'pip'

// shortcut: line match for requires-python, not a TOML parser; upgrade when a repo needs more
const versions = (pin: string, pyproject: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const python = pin.trim().split('\n')[0]?.trim()
  const req = /^requires-python\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1]
  if (python !== undefined && python !== '') out.python = python
  if (req !== undefined) out['requires-python'] = req
  return out
}

// FastAPI starts through uvicorn from app/main.py or main.py; null when there is neither.
const entry = (files: string[], path: string): string | null => {
  if (files.includes(rel(path, 'app/main.py'))) return 'app.main:app'
  return files.includes(rel(path, 'main.py')) ? 'main:app' : null
}

export const python: Stack = {
  id: 'python',

  async detect(ctx, repo, files) {
    const paths = new Set<string>()
    for (const f of files) {
      if (f.split('/').some(s => SKIP.has(s)) || !isMarker(f)) continue
      const i = f.lastIndexOf('/')
      paths.add(i < 0 ? '.' : f.slice(0, i))
    }
    const out: Detection[] = []
    for (const path of [...paths].sort()) {
      const read = async (name: string): Promise<string> => (files.includes(rel(path, name)) ? ctx.fs.read(`${repo}/${rel(path, name)}`) : '')
      const pyproject = await read('pyproject.toml')
      const reqs = files
        .filter(f => new RegExp(`^${path === '.' ? '' : `${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`}requirements[^/]*\\.txt$`).test(f))
        .sort()
      const text = (pyproject + (await Promise.all(reqs.map(r => ctx.fs.read(`${repo}/${r}`)))).join('\n')).toLowerCase()
      const variant = files.includes(rel(path, 'manage.py')) ? 'django' : /\bfastapi\b/.test(text) ? 'fastapi' : /\bflask\b/.test(text) ? 'flask' : 'library'
      const e = variant === 'fastapi' ? entry(files, path) : null
      const manager = pm(files, path)
      out.push({
        stack: 'python', path, variant, versions: versions(await read('.python-version'), pyproject),
        // The detection keeps the package manager first, so steps needs no second file listing.
        tools: [manager, 'ruff', 'mypy', 'pytest', 'pip-audit'],
        ...(e === null ? {} : { entry: e }),
      })
    }
    return out
  },

  requires(d) {
    const manager = d.tools[0]
    return [
      { cmd: 'python3', versionArgs: ['--version'], fix: 'brew install python' },
      ...(manager === 'uv'
        ? [{ cmd: 'uv', versionArgs: ['--version'], fix: 'brew install uv' }]
        : manager === 'poetry' ? [{ cmd: 'poetry', versionArgs: ['--version'], fix: 'brew install poetry' }] : []),
      { cmd: 'ruff', versionArgs: ['--version'], fix: 'brew install ruff' },
      { cmd: 'mypy', versionArgs: ['--version'], fix: 'pipx install mypy' },
      { cmd: 'pytest', versionArgs: ['--version'], fix: 'pipx install pytest' },
      { cmd: 'pip-audit', versionArgs: ['--version'], fix: 'pipx install pip-audit' },
    ]
  },

  async steps(_ctx: Ctx, _read: ReadFile, d: Detection): Promise<Step[]> {
    const mk = (name: Step['name'], argv: string[]): Step => ({ name, argv, cwd: d.path, source: 'default', stack: d.stack })
    const manager = d.tools[0]
    const run = manager === 'uv' ? ['uv', 'run'] : manager === 'poetry' ? ['poetry', 'run'] : []
    const install = manager === 'uv' ? ['uv', 'sync', '--frozen'] : manager === 'poetry' ? ['poetry', 'install'] : ['pip', 'install', '-r', 'requirements.txt']
    const start =
      d.variant === 'django' ? ['python', 'manage.py', 'runserver']
        : d.variant === 'fastapi' && d.entry !== undefined ? ['uvicorn', d.entry]
          : null
    return [
      mk('install', install),
      mk('format', [...run, 'ruff', 'format', '--check']),
      mk('lint', [...run, 'ruff', 'check']),
      mk('typecheck', [...run, 'mypy', '--strict', '.']),
      mk('test', [...run, ...(d.variant === 'django' ? ['python', 'manage.py', 'test'] : ['pytest'])]),
      mk('audit', [...run, 'pip-audit']),
      ...(start === null ? [] : [mk('start', [...run, ...start])]),
    ]
  },
}
