import { KEYCHAIN_SERVICE } from './app.ts'
import type { Run, RunOpts } from './types.ts'

// The one place where gh and git get their GitHub token.
// login: the gh login of the operator. app: the GitHub App of /factory:setup bot. hosted: a later source (a hosted service).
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

const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

// Reads one DER TLV at i: returns the start and the end of its body.
function tlv(der: Uint8Array, i: number): { start: number; end: number } {
  let n = der[i + 1] ?? 0
  let start = i + 2
  if (n & 0x80) {
    const k = n & 0x7f
    n = 0
    for (let j = 0; j < k; j++) n = n * 256 + (der[start + j] ?? 0)
    start += k
  }
  return { start, end: start + n }
}

const big = (b: Uint8Array): bigint => b.length === 0 ? 0n : BigInt(`0x${Array.from(b, x => x.toString(16).padStart(2, '0')).join('')}`)

function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n
  for (b %= m; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m
  return r
}

// The integers of an RSA private key: PKCS#1 (BEGIN RSA PRIVATE KEY, as GitHub gives it) or PKCS#8 (BEGIN PRIVATE KEY).
function rsaKey(pem: string): { n: bigint; p: bigint; q: bigint; dp: bigint; dq: bigint; qinv: bigint } {
  let der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0))
  if (pem.includes('BEGIN PRIVATE KEY')) {
    // PrivateKeyInfo: version, algorithm, then the PKCS#1 key in an OCTET STRING.
    const seq = tlv(der, 0)
    const alg = tlv(der, tlv(der, seq.start).end)
    const oct = tlv(der, alg.end)
    der = der.slice(oct.start, oct.end)
  }
  const ints: bigint[] = []
  for (let i = tlv(der, 0).start; ints.length < 9;) {
    const t = tlv(der, i)
    ints.push(big(der.slice(t.start, t.end)))
    i = t.end
  }
  const [, n, , , p, q, dp, dq, qinv] = ints as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint]
  return { n, p, q, dp, dq, qinv }
}

// DigestInfo head of SHA-256 for EMSA-PKCS1-v1_5.
const SHA256_INFO = [0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20]

// RS256 (RSASSA-PKCS1-v1_5 with SHA-256). The mod runtime has only crypto.subtle.digest, no importKey or sign: the RSA step uses BigInt with CRT.
async function rs256(pem: string, data: Uint8Array): Promise<Uint8Array> {
  const key = rsaKey(pem)
  const k = Math.ceil(key.n.toString(16).length / 2)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  const info = [...SHA256_INFO, ...hash]
  const m = big(new Uint8Array([0x00, 0x01, ...new Array<number>(k - 3 - info.length).fill(0xff), 0x00, ...info]))
  const m1 = modPow(m, key.dp, key.p)
  const m2 = modPow(m, key.dq, key.q)
  const h = (key.qinv * (((m1 - m2) % key.p) + key.p)) % key.p
  const s = (m2 + h * key.q).toString(16).padStart(k * 2, '0')
  return Uint8Array.from(s.match(/../g) ?? [], x => parseInt(x, 16))
}

// The JWT of the app (RS256): good for 9 minutes, iat 60 s back against clock drift.
export async function appJwt(key: { id: number; pem: string }, nowSec: number): Promise<string> {
  const input = `${b64url(utf8(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${b64url(utf8(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(key.id) })))}`
  return `${input}.${b64url(await rs256(key.pem, utf8(input)))}`
}

// curl reads the headers from stdin, so the JWT is not in the process list.
async function api(run: Run, jwt: string, method: 'GET' | 'POST', path: string): Promise<Record<string, unknown> | undefined> {
  const r = await run(['curl', '-sS', '--fail-with-body', '-X', method, '-H', '@-', `https://api.github.com${path}`], {
    stdin: `Authorization: Bearer ${jwt}\nAccept: application/vnd.github+json\nX-GitHub-Api-Version: 2022-11-28\n`,
  })
  if (r.exitCode !== 0) return undefined
  try { return JSON.parse(r.stdout) as Record<string, unknown> } catch { return undefined }
}

// The GitHub App of /factory:setup bot: a short-lived installation token (1 h) for the repo.
// run must be the raw run. now gives milliseconds.
// Without a key, an installation, or a network, the source gives no token.
// login: the bot of the app (<slug>[bot]) when the source gives a token, so the writer and its name agree.
export function appSource(run: Run, repo: string, now: () => number): TokenSource & { login(): Promise<string | undefined> } {
  let cached: { token: string; until: number } | undefined
  let slug: string | undefined
  const token = async (): Promise<string | undefined> => {
    if (cached !== undefined && now() < cached.until) return cached.token
    const owner = repo.split('/')[0] ?? ''
    const k = await run(['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', owner, '-w'])
    if (k.exitCode !== 0) return undefined
    const key = JSON.parse(atob(k.stdout.trim())) as { id: number; slug: string; pem: string }
    slug = key.slug
    const jwt = await appJwt(key, Math.floor(now() / 1000))
    const inst = await api(run, jwt, 'GET', `/repos/${repo}/installation`)
    if (typeof inst?.id !== 'number') return undefined
    const t = await api(run, jwt, 'POST', `/app/installations/${inst.id}/access_tokens`)
    if (typeof t?.token !== 'string' || typeof t.expires_at !== 'string') return undefined
    // A new token 5 minutes before the old one expires.
    cached = { token: t.token, until: Date.parse(t.expires_at) - 5 * 60_000 }
    return cached.token
  }
  return {
    kind: 'app',
    token,
    login: async () => (await token()) === undefined || slug === undefined ? undefined : `${slug}[bot]`,
  }
}

// The token of first, else the token of second: the app when it is installed, else the gh login.
export function fallbackSource(first: TokenSource, second: TokenSource): TokenSource {
  return { kind: first.kind, token: async () => await first.token() ?? await second.token() }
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
