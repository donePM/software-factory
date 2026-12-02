import { expect, test } from 'claude-code/testing'
import { STACKS } from '../lib/stacks/index.ts'
import { python } from '../lib/stacks/python.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { pythonDjango } from './fixtures/python-django.ts'
import { pythonFastapi } from './fixtures/python-fastapi.ts'
import { pythonLibrary } from './fixtures/python-library.ts'
import { fakeCtx } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>): Promise<Detection[]> =>
  python.detect(fakeCtx({ files: inRepo(files) }), '/repo', Object.keys(files))
const stepsOf = async (files: Record<string, string>) => {
  const [d] = await detect(files)
  return python.steps(fakeCtx(), async r => files[r] ?? null, d!)
}
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)

test('the python stack is registered', () => {
  expect(STACKS.some(s => s.id === 'python')).toBe(true)
})

test('detects a FastAPI server, reads versions, skips the virtualenv', async () => {
  const ds = await detect(pythonFastapi)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({ stack: 'python', path: '.', variant: 'fastapi', entry: 'app.main:app', versions: { python: '3.12.4', 'requires-python': '>=3.12' } })
  expect(ds[0]!.tools).toEqual(['uv', 'ruff', 'mypy', 'pytest', 'pip-audit'])
})

test('detects Django from manage.py and a library otherwise', async () => {
  const [d] = await detect(pythonDjango)
  expect(d).toMatchObject({ variant: 'django', versions: {} })
  expect(d!.tools[0]).toBe('poetry')
  const [l] = await detect(pythonLibrary)
  expect(l).toMatchObject({ variant: 'library', path: '.' })
  expect(l!.tools[0]).toBe('pip')
  const [f] = await detect({ 'requirements.txt': 'Flask==3.0\n' })
  expect(f!.variant).toBe('flask')
})

test('requires the package manager, ruff, mypy, pytest and pip-audit, each with a fix', async () => {
  const [s] = await detect(pythonFastapi)
  expect(python.requires(s!).map(r => r.cmd)).toEqual(['python3', 'uv', 'ruff', 'mypy', 'pytest', 'pip-audit'])
  const [p] = await detect(pythonLibrary)
  expect(python.requires(p!).map(r => r.cmd)).toEqual(['python3', 'ruff', 'mypy', 'pytest', 'pip-audit'])
  expect(python.requires(s!).every(r => r.fix !== '' && r.versionArgs.length > 0)).toBe(true)
})

test('a uv server gets the strict default steps and starts with uvicorn', async () => {
  const steps = await stepsOf(pythonFastapi)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'test', 'audit', 'start'])
  expect(argvOf(steps, 'install')).toEqual([['uv', 'sync', '--frozen']])
  expect(argvOf(steps, 'format')).toEqual([['uv', 'run', 'ruff', 'format', '--check']])
  expect(argvOf(steps, 'lint')).toEqual([['uv', 'run', 'ruff', 'check']])
  expect(argvOf(steps, 'typecheck')).toEqual([['uv', 'run', 'mypy', '--strict', '.']])
  expect(argvOf(steps, 'test')).toEqual([['uv', 'run', 'pytest']])
  expect(argvOf(steps, 'audit')).toEqual([['uv', 'run', 'pip-audit']])
  expect(argvOf(steps, 'start')).toEqual([['uv', 'run', 'uvicorn', 'app.main:app']])
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'python')).toBe(true)
})

test('Django uses poetry, manage.py test and runserver', async () => {
  const steps = await stepsOf(pythonDjango)
  expect(argvOf(steps, 'install')).toEqual([['poetry', 'install']])
  expect(argvOf(steps, 'lint')).toEqual([['poetry', 'run', 'ruff', 'check']])
  expect(argvOf(steps, 'test')).toEqual([['poetry', 'run', 'python', 'manage.py', 'test']])
  expect(argvOf(steps, 'start')).toEqual([['poetry', 'run', 'python', 'manage.py', 'runserver']])
})

test('a pip library runs the tools directly and has no start step', async () => {
  const steps = await stepsOf(pythonLibrary)
  expect(argvOf(steps, 'install')).toEqual([['pip', 'install', '-r', 'requirements.txt']])
  expect(argvOf(steps, 'test')).toEqual([['pytest']])
  expect(steps.some(s => s.name === 'start')).toBe(false)
})

test('a subfolder detection keeps its path as cwd', async () => {
  const [d] = await detect({ 'svc/pyproject.toml': '[project]\nname = "svc"\n' })
  expect(d!.path).toBe('svc')
  const steps = await python.steps(fakeCtx(), async () => null, d!)
  expect(steps.every(s => s.cwd === 'svc')).toBe(true)
})
