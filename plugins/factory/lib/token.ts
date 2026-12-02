import type { Run, RunOpts } from './types.ts'

// The one place where gh and git get their GitHub token.
// login: the gh login of the operator. app and hosted: later sources (a GitHub App, a hosted service).
export type TokenSource = { kind: 'login' | 'app' | 'hosted'; token(): Promise<string | undefined> }

// run must be the raw run, not one from withToken.
// shortcut: the token is kept for the process, and a gh login that changes later needs a restart; upgrade when a source has short-lived tokens.
export function loginSource(run: Run): TokenSource {
  let cached: string | undefined
  return {
    kind: 'login',
    token: async () => {
      if (cached !== undefined) return cached
      const r = await run(['gh', 'auth', 'token'])
      const token = r.stdout.trim()
      // Without a login, gh and git fail with their own message, and doctor gives the fix.
      if (r.exitCode !== 0 || token === '') return undefined
      cached = token
      return token
    },
  }
}

// git reads the password from GH_TOKEN, so the token never goes into the git config.
// The empty helper first removes the helpers of the user config for github.com.
const GIT_HELPER = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f'
const GIT_KEY = 'credential.https://github.com.helper'

function tokenEnv(cmd: string, token: string): Record<string, string> {
  if (cmd === 'gh') return { GH_TOKEN: token }
  return {
    GH_TOKEN: token,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: GIT_KEY,
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: GIT_KEY,
    GIT_CONFIG_VALUE_1: GIT_HELPER,
  }
}

export function withToken(run: Run, source: TokenSource): Run {
  return async (argv, opts) => {
    const cmd = argv[0] ?? ''
    if (cmd !== 'gh' && cmd !== 'git') return run(argv, opts)
    const token = await source.token()
    if (token === undefined) return run(argv, opts)
    const next: RunOpts = { ...opts, env: { ...opts?.env, ...tokenEnv(cmd, token) } }
    return run(argv, next)
  }
}
