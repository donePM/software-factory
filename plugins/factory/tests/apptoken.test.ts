import { expect, test } from 'claude-code/testing'
import { KEYCHAIN_SERVICE } from '../lib/app.ts'
import { appJwt, appSource } from '../lib/token.ts'
import type { RunOpts, RunResult } from '../lib/types.ts'

// A 1024-bit test key, only for these tests: GitHub gives PKCS#1 (BEGIN RSA PRIVATE KEY), so the test builds one from p and q.
const P = 0xe3e7008af9452c909a239a9152f7de34f0aa5f379192270584b8e7f8057e34bad84ee7233d2365e14d6d9ee7f02b5e19e4a455bcae65286a30caad9b6954a58bn
const Q = 0xd08bde3774ca78208885a3fcc985ea8ecdcaa195ff7b94d04b2a4bfa26ccc84ec8584b864be38ea924be8238fb7fd3c7793d53690bdba966d3e0a24890a86e9fn
const E = 65537n
const N = P * Q

function modInv(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [a % m, m, 1n, 0n]
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1] }
  return ((s0 % m) + m) % m
}
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n
  for (b %= m; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m
  return r
}
const bytesOf = (n: bigint): number[] => { const h = n.toString(16); return [...(h.length % 2 ? `0${h}` : h).match(/../g)!].map(x => parseInt(x, 16)) }
const len = (n: number): number[] => n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]
const int = (n: bigint): number[] => { const b = bytesOf(n); const v = b[0]! & 0x80 ? [0, ...b] : b; return [0x02, ...len(v.length), ...v] }

function testPem(): string {
  const d = modInv(E, (P - 1n) * (Q - 1n))
  const body = [0n, N, E, d, P, Q, d % (P - 1n), d % (Q - 1n), modInv(Q, P)].flatMap(int)
  const der = [0x30, ...len(body.length), ...body]
  return `-----BEGIN RSA PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, '$1\n')}\n-----END RSA PRIVATE KEY-----\n`
}
const unb64url = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
const decode = (s: string): unknown => JSON.parse(new TextDecoder().decode(unb64url(s)))

test('appJwt signs an RS256 JWT for the app that the public key verifies', async () => {
  const jwt = await appJwt({ id: 42, pem: testPem() }, 1_000_000)
  const [head, body, sig] = jwt.split('.') as [string, string, string]
  expect(decode(head)).toEqual({ alg: 'RS256', typ: 'JWT' })
  expect(decode(body)).toEqual({ iat: 999_940, exp: 1_000_540, iss: '42' })
  // Verify: sig^e mod n is the EMSA-PKCS1-v1_5 block of the SHA-256 of head.body.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${head}.${body}`)))
  const info = [0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20, ...hash]
  const block = [0x01, ...new Array<number>(128 - 3 - info.length).fill(0xff), 0x00, ...info]
  const s = BigInt(`0x${[...unb64url(sig)].map(b => b.toString(16).padStart(2, '0')).join('')}`)
  expect(bytesOf(modPow(s, E, N))).toEqual(block)
  // The same signature as openssl dgst -sha256 -sign with this key.
  expect(sig).toBe('M8frkxZvm06suPq8GFTrYGFKLsfQbfD_iZGKEpKphklwiML5ShOss3yIYUcG301Qfx9duc3NDrMP0JTqB-XekkfVxxa5Kh8owDFiOzRI0IvcEIROY2Rb9JS8VsPNOwR-BXzZel8Ba6-A6_UZBIyVwN0iflm3y-YEST1wfzsGJ9Y')
})

function recorder(pem: string, opts: { keychain?: boolean; expires?: string } = {}) {
  const calls: { argv: readonly string[]; opts: RunOpts | undefined }[] = []
  const secret = btoa(JSON.stringify({ id: 42, slug: 'factory-a', clientId: 'Iv1', pem }))
  const run = async (argv: readonly string[], o?: RunOpts): Promise<RunResult> => {
    calls.push({ argv, opts: o })
    const line = argv.join(' ')
    if (argv[0] === 'security') return opts.keychain === false ? { exitCode: 44, stdout: '', stderr: 'not found' } : { exitCode: 0, stdout: `${secret}\n`, stderr: '' }
    if (line.endsWith('/repos/a/b/installation')) return { exitCode: 0, stdout: '{"id":7}', stderr: '' }
    if (line.endsWith('/app/installations/7/access_tokens')) return { exitCode: 0, stdout: JSON.stringify({ token: 'ghs_inst', expires_at: opts.expires ?? '2026-12-02T13:00:00Z' }), stderr: '' }
    return { exitCode: 1, stdout: '', stderr: 'unexpected' }
  }
  return { calls, run }
}

test('the app source reads the key from the keychain and gets an installation token with the JWT', async () => {
  const r = recorder(testPem())
  let now = Date.parse('2026-12-02T12:00:00Z')
  const source = appSource(r.run, 'a/b', () => now)
  expect(source.kind).toBe('app')
  expect(await source.token()).toBe('ghs_inst')
  expect(r.calls[0]?.argv).toEqual(['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', 'a', '-w'])
  // The JWT goes to curl on stdin, never into an argument.
  for (const c of r.calls.slice(1)) {
    expect(c.argv[0]).toBe('curl')
    expect(c.argv.join(' ')).not.toContain('Bearer')
    expect(c.opts?.stdin).toMatch(/^Authorization: Bearer [\w-]+\.[\w-]+\.[\w-]+\n/)
  }
  expect(r.calls[2]?.argv).toContain('POST')
  // Cached until 5 minutes before it expires.
  now = Date.parse('2026-12-02T12:54:00Z')
  expect(await source.token()).toBe('ghs_inst')
  expect(r.calls).toHaveLength(3)
  now = Date.parse('2026-12-02T12:56:00Z')
  expect(await source.token()).toBe('ghs_inst')
  expect(r.calls).toHaveLength(6)
})

test('the app source gives no token without a key in the keychain', async () => {
  const r = recorder('', { keychain: false })
  expect(await appSource(r.run, 'a/b', () => 0).token()).toBeUndefined()
})

test('the app source names the bot of the app only when it gives a token', async () => {
  expect(await appSource(recorder(testPem()).run, 'a/b', () => 0).login()).toBe('factory-a[bot]')
  expect(await appSource(recorder('', { keychain: false }).run, 'a/b', () => 0).login()).toBeUndefined()
})
