import { FactoryError } from './exec.ts'

// The load and abuse runner of the probe. It sends requests only to 127.0.0.1 on the job port.
// The fetch function comes from the caller (scripts/probe.ts passes the global fetch), so the tests need no network.

export type ProbeRequest = { method?: string; path: string; body?: string; headers?: Record<string, string> }
export type ProbeFetch = (
  url: string,
  init: { method: string; body?: string; headers: Record<string, string>; redirect: 'manual' },
) => Promise<{ status: number }>
export type ProbePlan = { url: string; port: number; concurrency: number; repeat: number; requests: ProbeRequest[] }
export type ProbeResult = { sent: number; failed: number; statuses: Record<string, number>; p50Ms: number; p95Ms: number; maxMs: number }

const HOST = '127.0.0.1'

// Returns the parsed URL. Throws probe-host for another host or protocol, probe-port for another port.
export function checkTarget(raw: string, port: number): URL {
  let url: URL
  try { url = new URL(raw) } catch { throw new FactoryError('probe-host', `${raw} is not a URL`, `Use http://${HOST}:${port}.`) }
  if (url.protocol !== 'http:' || url.hostname !== HOST || url.username !== '' || url.password !== '') {
    throw new FactoryError('probe-host', `${raw} is not http://${HOST}; the probe tests only ${HOST}`, `Use http://${HOST}:${port}.`)
  }
  if (url.port !== String(port)) {
    throw new FactoryError('probe-port', `${raw} does not use the job port ${port}`, `Use http://${HOST}:${port}.`)
  }
  return url
}

const percentile = (sorted: number[], p: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0

// Sends each request repeat times with at most concurrency requests in flight. A thrown fetch counts as failed.
export async function runProbe(plan: ProbePlan, fetch: ProbeFetch, now: () => number = Date.now): Promise<ProbeResult> {
  const base = checkTarget(plan.url, plan.port)
  const jobs = plan.requests.map(r => {
    const url = new URL(r.path, base)
    if (url.origin !== base.origin) throw new FactoryError('probe-host', `${r.path} leaves ${base.origin}`, 'Use a path that starts with one "/".')
    return { url: url.href, init: { method: r.method ?? 'GET', headers: r.headers ?? {}, redirect: 'manual' as const, ...(r.body !== undefined ? { body: r.body } : {}) } }
  })
  const queue = Array.from({ length: Math.max(0, plan.repeat) }, () => jobs).flat()
  const result: ProbeResult = { sent: 0, failed: 0, statuses: {}, p50Ms: 0, p95Ms: 0, maxMs: 0 }
  const times: number[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < queue.length) {
      const job = queue[next++]!
      const start = now()
      result.sent++
      try {
        const res = await fetch(job.url, job.init)
        result.statuses[String(res.status)] = (result.statuses[String(res.status)] ?? 0) + 1
      } catch {
        result.failed++
      }
      times.push(now() - start)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(plan.concurrency, queue.length)) }, worker))
  times.sort((a, b) => a - b)
  result.p50Ms = percentile(times, 0.5)
  result.p95Ms = percentile(times, 0.95)
  result.maxMs = times[times.length - 1] ?? 0
  return result
}

const INJECTIONS = ["' OR '1'='1", '<script>alert(1)</script>', '../../etc/passwd', '{{7*7}}', '$(id)']

// Inputs at the limit for one endpoint: a 1 MB body, wrong JSON types, and injection patterns in the body and the query.
export function abuseRequests(path: string): ProbeRequest[] {
  const json = { 'content-type': 'application/json' }
  return [
    { method: 'POST', path, headers: json, body: JSON.stringify({ x: 'a'.repeat(1_000_000) }) },
    { method: 'POST', path, headers: json, body: '[]' },
    { method: 'POST', path, headers: json, body: 'null' },
    { method: 'POST', path, headers: json, body: '{"x":' },
    ...INJECTIONS.map(s => ({ method: 'POST', path, headers: json, body: JSON.stringify({ x: s }) })),
    ...INJECTIONS.map(s => ({ path: `${path}?q=${encodeURIComponent(s)}` })),
  ]
}
