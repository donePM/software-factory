import { expect, test } from 'claude-code/testing'
import { invoke, TOOLS } from '../hooks/tools.ts'
import { securityMd } from '../lib/asvs.ts'
import { fakeCtx } from './support/host.ts'

const CHECKLIST = `STATUS: DONE

## Checklist
| ID | Level | Status | Evidence |
|---|---|---|---|
| V1.2 | L1 | pass | lib/exec.ts:10 |
| V2.1 | L1 | open | no input rules |

## Open
1. V2.1 L1: README.md:1: no input rules. Fix: write them.
`
const AUDIT = '/repo/.factory/audit/security.md'
const SEC = '/repo/SECURITY.md'
const BLOCK = `<!-- factory:asvs:start -->
## ASVS checklist

| ID | Level | Status | Evidence |
|---|---|---|---|
| V1.2 | L1 | pass | lib/exec.ts:10 |
| V2.1 | L1 | open | no input rules |
<!-- factory:asvs:end -->`

test('security_md changes only the text between the markers', async () => {
  const before = '# Security policy\n\nReport here.\n\n<!-- factory:asvs:start -->\nold\n<!-- factory:asvs:end -->\n\n## Footer\nkeep\n'
  const ctx = fakeCtx({ files: { [AUDIT]: CHECKLIST, [SEC]: before } })
  const r = await securityMd(ctx)
  expect(ctx.files[SEC]).toBe(`# Security policy\n\nReport here.\n\n${BLOCK}\n\n## Footer\nkeep\n`)
  expect(r).toEqual({ path: SEC, created: false, rows: 2 })
})

test('security_md appends the markers when SECURITY.md has none', async () => {
  const ctx = fakeCtx({ files: { [AUDIT]: CHECKLIST, [SEC]: '# Security policy\n\nReport here.\n' } })
  await securityMd(ctx)
  expect(ctx.files[SEC]).toBe(`# Security policy\n\nReport here.\n\n${BLOCK}\n`)
})

test('security_md creates SECURITY.md when it is missing', async () => {
  const ctx = fakeCtx({ files: { [AUDIT]: CHECKLIST } })
  const r = await securityMd(ctx)
  expect(ctx.files[SEC]).toBe(`# Security policy\n\n${BLOCK}\n`)
  expect(r).toMatchObject({ created: true })
})

test('security_md refuses an unfinished checklist and broken markers', async () => {
  const notDone = fakeCtx({ files: { [AUDIT]: CHECKLIST.replace('STATUS: DONE', 'STATUS: FAILED') } })
  await expect(securityMd(notDone)).rejects.toMatchObject({ code: 'bad-input' })
  const missing = fakeCtx({ files: {} })
  await expect(securityMd(missing)).rejects.toMatchObject({ code: 'no-checklist' })
  const noTable = fakeCtx({ files: { [AUDIT]: 'STATUS: DONE\n\n## Open\n- none.\n' } })
  await expect(securityMd(noTable)).rejects.toMatchObject({ code: 'bad-input' })
  const broken = fakeCtx({ files: { [AUDIT]: CHECKLIST, [SEC]: 'x\n<!-- factory:asvs:end -->\n<!-- factory:asvs:start -->\n' } })
  await expect(securityMd(broken)).rejects.toMatchObject({ code: 'bad-markers' })
  expect(broken.files[SEC]).toBe('x\n<!-- factory:asvs:end -->\n<!-- factory:asvs:start -->\n')
})

test('the security_md tool takes no input and writes SECURITY.md', async () => {
  const def = TOOLS.find(t => t.name === 'security_md')!
  expect(def.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false })
  const ctx = fakeCtx({ files: { [AUDIT]: CHECKLIST } })
  const r = await invoke(def, ctx, {})
  expect('isError' in r).toBe(false)
  expect(ctx.files[SEC]).toContain('<!-- factory:asvs:start -->')
})
