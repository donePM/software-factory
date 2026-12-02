// Runs the load and abuse probe against the job service on 127.0.0.1 and prints the result as JSON.
// The plan file holds { url, port, concurrency, repeat, requests, abuse }. abuse lists paths that get the abuse requests.
// Run: node plugins/factory/scripts/probe.ts <plan.json>
import { readFileSync } from 'node:fs'
import { abuseRequests, runProbe } from '../lib/probe.ts'

const file = process.argv[2]
if (file === undefined) {
  console.error('Usage: node plugins/factory/scripts/probe.ts <plan.json>')
  process.exit(2)
}
const plan = JSON.parse(readFileSync(file, 'utf8'))
const requests = [...(plan.requests ?? []), ...(plan.abuse ?? []).flatMap((p: string) => abuseRequests(p))]
try {
  console.log(JSON.stringify(await runProbe({ ...plan, requests }, fetch), null, 2))
} catch (e) {
  const err = e as { message: string; fix?: string }
  console.error(err.fix ? `${err.message}\nFix: ${err.fix}` : err.message)
  process.exit(1)
}
