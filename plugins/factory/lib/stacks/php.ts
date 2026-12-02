import { FactoryError } from '../exec.ts'
import type { Ctx } from '../types.ts'
import type { Detection, ReadFile, Stack, Step } from './types.ts'

const rel = (p: string, name: string): string => (p === '.' ? name : `${p}/${name}`)

function parse(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const field = (o: Record<string, unknown>, key: string): Record<string, unknown> => {
  const v = o[key]
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

async function phpVersion(ctx: Ctx, repo: string, files: string[], path: string): Promise<string | undefined> {
  if (files.includes(rel(path, '.php-version'))) {
    const v = (await ctx.fs.read(`${repo}/${rel(path, '.php-version')}`)).trim()
    if (v !== '') return v
  }
  const composer = parse(await ctx.fs.read(`${repo}/${rel(path, 'composer.json')}`))
  const v = composer === null ? undefined : field(composer, 'require').php
  return typeof v === 'string' && v !== '' ? v : undefined
}

// The detection keeps the config files that steps needs, so steps needs no second file listing.
const CONFIGS = ['phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon', 'psalm.xml', 'psalm.xml.dist', '.php-cs-fixer.php', '.php-cs-fixer.dist.php', 'pint.json']

export const php: Stack = {
  id: 'php',

  async detect(ctx, repo, files) {
    const out: Detection[] = []
    for (const f of files) {
      if (f !== 'composer.json' && !f.endsWith('/composer.json')) continue
      if (f.split('/').includes('vendor')) continue
      const path = f === 'composer.json' ? '.' : f.slice(0, -'/composer.json'.length)
      const variant = files.includes(rel(path, 'artisan')) ? 'laravel' : files.includes(rel(path, 'bin/console')) ? 'symfony' : 'library'
      const tools = ['php', 'composer', ...CONFIGS.filter(c => files.includes(rel(path, c)))]
      const versions: Record<string, string> = {}
      const v = await phpVersion(ctx, repo, files, path)
      if (v !== undefined) versions.php = v
      // Laravel tests render views with the Vite manifest, so they run after the node build.
      out.push({ stack: 'php', path, variant, versions, tools, ...(variant === 'laravel' ? { after: ['build'] } : {}) })
    }
    return out
  },

  requires() {
    return [
      { cmd: 'php', versionArgs: ['--version'], fix: 'brew install php' },
      { cmd: 'composer', versionArgs: ['--version'], fix: 'brew install composer' },
    ]
  },

  async steps(_ctx: Ctx, read: ReadFile, d: Detection): Promise<Step[]> {
    const text = await read(rel(d.path, 'composer.json'))
    const composer = text === null ? {} : parse(text)
    if (composer === null) {
      throw new FactoryError(
        'bad-composer-json',
        `${rel(d.path, 'composer.json')} is not valid JSON.`,
        'Fix the JSON syntax in composer.json.',
      )
    }
    const scripts = field(composer, 'scripts')
    const dev = { ...field(composer, 'require'), ...field(composer, 'require-dev') }
    const has = (c: string): boolean => d.tools.includes(c)
    const mk = (name: Step['name'], argv: string[], source: Step['source'] = 'default'): Step => ({
      name, argv, cwd: d.path, source, stack: d.stack,
    })
    // A composer script with the step name beats the default. 'install' is excluded: composer install is the install.
    const pick = (name: Step['name'], argv: string[] | null): Step[] =>
      name !== 'install' && name in scripts ? [mk(name, ['composer', 'run-script', name], 'script')] : argv === null ? [] : [mk(name, argv)]
    // A tool the project uses stays; else the strict tool of the repo standard: Pint, Rector, PHPStan at level max, Pest.
    const fixer = (has('.php-cs-fixer.php') || has('.php-cs-fixer.dist.php')) && !has('pint.json')
    const phpstan = has('phpstan.neon') || has('phpstan.neon.dist') || has('phpstan.dist.neon')
    const psalm = (has('psalm.xml') || has('psalm.xml.dist')) && !phpstan
    const test =
      d.variant === 'laravel' ? ['php', 'artisan', 'test']
      : 'phpunit/phpunit' in dev && !('pestphp/pest' in dev) ? ['vendor/bin/phpunit']
      : ['vendor/bin/pest']
    const start =
      d.variant === 'laravel' ? ['sh', '-c', 'php artisan serve --host=127.0.0.1 --port="${PORT:-8000}"']
      : d.variant === 'symfony' ? ['sh', '-c', 'php -S 127.0.0.1:"${PORT:-8000}" -t public']
      : null
    return [
      ...pick('install', ['composer', 'install', '--no-interaction', '--no-progress']),
      ...pick('format', fixer ? ['vendor/bin/php-cs-fixer', 'fix', '--dry-run', '--diff'] : ['vendor/bin/pint', '--test']),
      ...pick('lint', ['vendor/bin/rector', 'process', '--dry-run']),
      ...pick('typecheck', psalm ? ['vendor/bin/psalm', '--no-progress'] : ['vendor/bin/phpstan', 'analyse', '--no-progress', ...(phpstan ? [] : ['--level=max'])]),
      ...pick('build', null),
      ...pick('test', test),
      ...pick('audit', ['composer', 'audit']),
      ...pick('start', start),
    ]
  },
}
