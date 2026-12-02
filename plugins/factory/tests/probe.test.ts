import { expect, test } from 'claude-code/testing'
import { abuseRequests, checkTarget, runProbe, type ProbeFetch } from '../lib/probe.ts'

const okFetch = (calls: string[]): ProbeFetch => async (url, init) => {
  calls.push(`${init.method} ${url}`)
  return { status: 200 }
}

test('checkTarget accepts http://127.0.0.1 with the job port', () => {
  expect(checkTarget('http://127.0.0.1:20196', 20196).origin).toBe('http://127.0.0.1:20196')
})

test('checkTarget refuses another host', () => {
  for (const url of ['http://localhost:20196', 'http://example.com:20196', 'http://10.0.0.1:20196', 'http://[::1]:20196']) {
    let code = ''
    try { checkTarget(url, 20196) } catch (e) { code = (e as { code: string }).code }
    expect(code).toBe('probe-host')
  }
})

test('checkTarget refuses another port', () => {
  let code = ''
  try { checkTarget('http://127.0.0.1:8080', 20196) } catch (e) { code = (e as { code: string }).code }
  expect(code).toBe('probe-port')
})

test('runProbe refuses another host and sends nothing', async () => {
  const calls: string[] = []
  let code = ''
  try {
    await runProbe({ url: 'http://example.com:20196', port: 20196, concurrency: 2, repeat: 1, requests: [{ path: '/' }] }, okFetch(calls))
  } catch (e) { code = (e as { code: string }).code }
  expect(code).toBe('probe-host')
  expect(calls).toEqual([])
})

test('runProbe refuses a path that leaves the origin', async () => {
  const calls: string[] = []
  let code = ''
  try {
    await runProbe({ url: 'http://127.0.0.1:20196', port: 20196, concurrency: 2, repeat: 1, requests: [{ path: '//example.com/x' }] }, okFetch(calls))
  } catch (e) { code = (e as { code: string }).code }
  expect(code).toBe('probe-host')
  expect(calls).toEqual([])
})

test('runProbe sends each request repeat times and counts statuses', async () => {
  const calls: string[] = []
  let n = 0
  const fetch: ProbeFetch = async (url, init) => {
    calls.push(`${init.method} ${url}`)
    expect(init.redirect).toBe('manual')
    n++
    if (n === 3) throw new Error('reset')
    return { status: n % 2 === 0 ? 500 : 200 }
  }
  const r = await runProbe({ url: 'http://127.0.0.1:20196', port: 20196, concurrency: 2, repeat: 2, requests: [{ path: '/a' }, { method: 'POST', path: '/b', body: '{}' }] }, fetch)
  expect(calls.length).toBe(4)
  expect(calls).toContain('POST http://127.0.0.1:20196/b')
  expect(r.sent).toBe(4)
  expect(r.failed).toBe(1)
  expect(r.statuses['200']).toBe(1)
  expect(r.statuses['500']).toBe(2)
})

test('runProbe keeps at most concurrency requests in flight', async () => {
  let open = 0
  let peak = 0
  const fetch: ProbeFetch = async () => {
    open++
    peak = Math.max(peak, open)
    await Promise.resolve()
    open--
    return { status: 200 }
  }
  await runProbe({ url: 'http://127.0.0.1:20196', port: 20196, concurrency: 3, repeat: 10, requests: [{ path: '/' }] }, fetch)
  expect(peak).toBe(3)
})

test('abuseRequests holds a large body, a wrong type, and injection patterns', () => {
  const reqs = abuseRequests('/items')
  expect(reqs.every(r => r.path.startsWith('/items'))).toBe(true)
  expect(reqs.some(r => (r.body?.length ?? 0) >= 1_000_000)).toBe(true)
  expect(reqs.some(r => r.body === '[]')).toBe(true)
  expect(reqs.some(r => (r.body ?? r.path).includes("' OR '1'='1"))).toBe(true)
})
