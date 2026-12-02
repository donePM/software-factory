import { expect, test } from 'claude-code/testing'
import { FactoryError } from '../lib/exec.ts'
import { planGate } from '../lib/gate.ts'
import { resolveSteps, STACKS } from '../lib/stacks/index.ts'
import { node } from '../lib/stacks/node.ts'
import { php } from '../lib/stacks/php.ts'
import type { Detection } from '../lib/stacks/types.ts'
import { phpLaravel } from './fixtures/php-laravel.ts'
import { phpLibrary } from './fixtures/php-library.ts'
import { fakeCtx } from './support/host.ts'

const inRepo = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`/repo/${k}`, v]))
const detect = (files: Record<string, string>): Promise<Detection[]> =>
  php.detect(fakeCtx({ files: inRepo(files) }), '/repo', Object.keys(files))
const reader = (files: Record<string, string>) => async (r: string): Promise<string | null> => files[r] ?? null
const stepsOf = async (files: Record<string, string>) => {
  const [d] = await detect(files)
  return php.steps(fakeCtx(), reader(files), d!)
}
const argvOf = (steps: { name: string; argv: string[] }[], name: string): string[][] =>
  steps.filter(s => s.name === name).map(s => s.argv)

test('the php stack is registered', () => {
  expect(STACKS.some(s => s.id === 'php')).toBe(true)
})

test('detects Laravel from artisan, skips vendor, reads require.php', async () => {
  const ds = await detect(phpLaravel)
  expect(ds).toHaveLength(1)
  expect(ds[0]).toMatchObject({ stack: 'php', path: '.', variant: 'laravel', versions: { php: '^8.3' }, after: ['build'] })
})

test('detects Symfony from bin/console and a library otherwise', async () => {
  const [s] = await detect({ 'composer.json': '{}', 'bin/console': '' })
  expect(s!.variant).toBe('symfony')
  const [l] = await detect(phpLibrary)
  expect(l!.variant).toBe('library')
  expect(l!.after).toBeUndefined()
})

test('reads the php version from .php-version before require.php', async () => {
  const [l] = await detect(phpLibrary)
  expect(l!.versions.php).toBe('8.4')
})

test('finds composer.json in a subfolder', async () => {
  const ds = await detect({ 'api/composer.json': '{}', 'api/artisan': '' })
  expect(ds.map(d => [d.path, d.variant])).toEqual([['api', 'laravel']])
})

test('requires php and composer', async () => {
  const [d] = await detect(phpLaravel)
  expect(php.requires(d!).map(r => r.cmd)).toEqual(['php', 'composer'])
  expect(php.requires(d!).every(r => r.fix !== '')).toBe(true)
})

test('Laravel uses the strict default tool set', async () => {
  const steps = await stepsOf(phpLaravel)
  expect(steps.map(s => s.name)).toEqual(['install', 'format', 'lint', 'typecheck', 'test', 'audit', 'start'])
  expect(argvOf(steps, 'install')).toEqual([['composer', 'install', '--no-interaction', '--no-progress']])
  expect(argvOf(steps, 'format')).toEqual([['vendor/bin/pint', '--test']])
  expect(argvOf(steps, 'lint')).toEqual([['vendor/bin/rector', 'process', '--dry-run']])
  expect(argvOf(steps, 'typecheck')).toEqual([['vendor/bin/phpstan', 'analyse', '--no-progress', '--level=max']])
  expect(argvOf(steps, 'test')).toEqual([['php', 'artisan', 'test']])
  expect(argvOf(steps, 'audit')).toEqual([['composer', 'audit']])
  expect(argvOf(steps, 'start')).toEqual([['sh', '-c', 'php artisan serve --host=127.0.0.1 --port="${PORT:-8000}"']])
  expect(steps.every(s => s.source === 'default' && s.cwd === '.' && s.stack === 'php')).toBe(true)
})

test('a phpstan config sets the level, not the command line', async () => {
  const steps = await stepsOf({ ...phpLaravel, 'phpstan.neon.dist': '' })
  expect(argvOf(steps, 'typecheck')).toEqual([['vendor/bin/phpstan', 'analyse', '--no-progress']])
})

test('a library keeps the tools it uses and runs its composer scripts', async () => {
  const steps = await stepsOf(phpLibrary)
  expect(argvOf(steps, 'format')).toEqual([['vendor/bin/php-cs-fixer', 'fix', '--dry-run', '--diff']])
  expect(argvOf(steps, 'typecheck')).toEqual([['vendor/bin/psalm', '--no-progress']])
  expect(argvOf(steps, 'test')).toEqual([['vendor/bin/phpunit']])
  expect(steps.filter(s => s.name === 'lint')).toMatchObject([{ argv: ['composer', 'run-script', 'lint'], source: 'script' }])
  expect(steps.some(s => s.name === 'start')).toBe(false)
})

test('Pest is the default test runner without Laravel or PHPUnit', async () => {
  expect(argvOf(await stepsOf({ 'composer.json': '{}' }), 'test')).toEqual([['vendor/bin/pest']])
})

test('Symfony starts with the built-in server on the job port', async () => {
  const steps = await stepsOf({ 'composer.json': '{}', 'bin/console': '' })
  expect(argvOf(steps, 'start')).toEqual([['sh', '-c', 'php -S 127.0.0.1:"${PORT:-8000}" -t public']])
})

test('an invalid composer.json fails with bad-composer-json', async () => {
  const files = { 'composer.json': '{oops' }
  const [d] = await detect(files)
  const err = await php.steps(fakeCtx(), reader(files), d!).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(FactoryError)
  expect((err as FactoryError).code).toBe('bad-composer-json')
  expect((err as FactoryError).fix).toBeTruthy()
})

test('Laravel runs php and node in one gate, php tests after the node build', async () => {
  const ctx = fakeCtx({ files: inRepo(phpLaravel) })
  const ds = [...(await php.detect(ctx, '/repo', Object.keys(phpLaravel))), ...(await node.detect(ctx, '/repo', Object.keys(phpLaravel)))]
  const steps = planGate(await resolveSteps(ctx, '/repo', reader(phpLaravel), [], ds), ds)
  const names = steps.map(s => `${s.stack}.${s.name}`)
  expect(names.indexOf('php.test')).toBeGreaterThan(names.indexOf('node.build'))
  expect(names).toContain('php.install')
  expect(names).toContain('node.install')
})
