import { expect, test } from 'claude-code/testing'
import { fallbackSource, loginSource, withToken, type TokenSource } from '../lib/token.ts'
import type { RunOpts, RunResult } from '../lib/types.ts'

function recorder(token = 'gho_abc') {
  const calls: { argv: readonly string[]; opts: RunOpts | undefined }[] = []
  const run = async (argv: readonly string[], opts?: RunOpts): Promise<RunResult> => {
    calls.push({ argv, opts })
    if (argv.join(' ') === 'gh auth token') return { exitCode: token ? 0 : 1, stdout: `${token}\n`, stderr: token ? '' : 'not logged in' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { calls, run }
}

test('the login source reads the token of gh auth token once', async () => {
  const r = recorder()
  const source = loginSource(r.run)
  expect(source.kind).toBe('login')
  expect(await source.token()).toBe('gho_abc')
  expect(await source.token()).toBe('gho_abc')
  expect(r.calls.filter(c => c.argv.join(' ') === 'gh auth token')).toHaveLength(1)
})

test('the login source gives no token without a gh login', async () => {
  const r = recorder('')
  expect(await loginSource(r.run).token()).toBeUndefined()
})

test('withToken gives gh the token of the source as GH_TOKEN', async () => {
  const r = recorder()
  const source: TokenSource = { kind: 'app', token: async () => 'ghs_app' }
  await withToken(r.run, source)(['gh', 'api', 'user'], { cwd: '/x' })
  expect(r.calls[0]?.opts).toEqual({ cwd: '/x', env: { GH_TOKEN: 'ghs_app' } })
})

test('withToken gives git the token through a credential helper for github.com only', async () => {
  const r = recorder()
  const source: TokenSource = { kind: 'app', token: async () => 'ghs_app' }
  await withToken(r.run, source)(['git', 'push', 'origin', 'x'], { env: { GIT_TERMINAL_PROMPT: '0' } })
  const env = r.calls[0]?.opts?.env ?? {}
  expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  expect(env.GH_TOKEN).toBe('ghs_app')
  expect(env.GIT_CONFIG_COUNT).toBe('2')
  expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://github.com.helper')
  expect(env.GIT_CONFIG_VALUE_0).toBe('')
  expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')
  expect(env.GIT_CONFIG_VALUE_1).toContain('password=$GH_TOKEN')
  // The token itself is never in the git config.
  expect(env.GIT_CONFIG_VALUE_1).not.toContain('ghs_app')
})

test('withToken leaves other commands and calls without a token unchanged', async () => {
  const r = recorder()
  const run = withToken(r.run, { kind: 'login', token: async () => undefined })
  await run(['gh', 'api', 'user'])
  await withToken(r.run, { kind: 'app', token: async () => 'ghs_app' })(['npm', 'test'], { cwd: '/x' })
  expect(r.calls[0]?.opts).toBeUndefined()
  expect(r.calls[1]?.opts).toEqual({ cwd: '/x' })
})

test('fallbackSource gives the token of the first source, else the token of the second', async () => {
  const app: TokenSource = { kind: 'app', token: async () => 'ghs_app' }
  const none: TokenSource = { kind: 'app', token: async () => undefined }
  const login: TokenSource = { kind: 'login', token: async () => 'gho_abc' }
  expect(await fallbackSource(app, login).token()).toBe('ghs_app')
  expect(await fallbackSource(none, login).token()).toBe('gho_abc')
})
