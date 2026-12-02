import { expect, test } from 'claude-code/testing'
import { appCreate, KEYCHAIN_SERVICE } from '../lib/app.ts'
import { defaultConfig } from '../lib/config.ts'
import type { RunOpts } from '../lib/types.ts'
import { fakeCtx, type Reply } from './support/host.ts'

const CFG = '/repo/.factory/config.json'
const PAGE = '/repo/.factory/app/manifest.html'
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----\n'
const conversion = JSON.stringify({ id: 42, slug: 'factory-a', client_id: 'Iv1.x', client_secret: 'cs', webhook_secret: 'ws', pem: PEM, html_url: 'https://github.com/apps/factory-a', owner: { login: 'a' } })

function ctxWith(replies: Reply[]) {
  const ctx = fakeCtx({ files: { [CFG]: JSON.stringify(defaultConfig('https://github.com/a/b', 'main', [])) }, replies })
  const stdins: { argv: string[]; stdin: string | undefined }[] = []
  const inner = ctx.run
  ctx.run = async (argv: readonly string[], opts?: RunOpts) => {
    stdins.push({ argv: [...argv], stdin: opts?.stdin })
    return inner(argv, opts)
  }
  return { ctx, stdins }
}

const base: Reply[] = [
  { argv: ['security', 'list-keychains'] },
  { argv: ['gh', 'api', 'repos/a/b', '--jq', '.owner.type'], result: { stdout: 'Organization\n' } },
  { argv: ['open'] },
]

test('app_create without code writes the manifest page for the org of the repo and opens it', async () => {
  const { ctx } = ctxWith(base)
  const r = await appCreate(ctx, {})
  expect(r.step).toBe('open')
  expect(r.step === 'open' && r.page).toBe(PAGE)
  const html = ctx.files[PAGE]!
  expect(html).toContain('action="https://github.com/organizations/a/settings/apps/new"')
  const value = /name="manifest" value="([^"]*)"/.exec(html)![1]!
  const manifest = JSON.parse(value.replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
  expect(manifest.redirect_url).toBe('https://github.com/a/b')
  expect(manifest.public).toBe(false)
  expect(manifest.default_permissions.contents).toBe('write')
  expect(manifest.default_permissions.pull_requests).toBe('write')
  expect(manifest.default_permissions.issues).toBe('write')
  expect(ctx.calls.some(c => c[0] === 'open' && c[1] === PAGE)).toBe(true)
})

test('app_create uses the personal settings page for a user repo', async () => {
  const { ctx } = ctxWith([base[0]!, { argv: ['gh', 'api', 'repos/a/b', '--jq', '.owner.type'], result: { stdout: 'User\n' } }, base[2]!])
  await appCreate(ctx, {})
  expect(ctx.files[PAGE]).toContain('action="https://github.com/settings/apps/new"')
})

test('app_create with the code keeps the key in the keychain and never in the repo or an argument', async () => {
  const { ctx, stdins } = ctxWith([...base, { argv: ['gh', 'api', '-X', 'POST', 'app-manifests/abc123/conversions'], result: { stdout: conversion } }, { argv: ['security', '-i'] }])
  const r = await appCreate(ctx, { code: 'https://github.com/a/b?code=abc123&state=x' })
  expect(r).toEqual({
    step: 'stored', id: 42, slug: 'factory-a', url: 'https://github.com/apps/factory-a',
    installUrl: 'https://github.com/apps/factory-a/installations/new', keychain: { service: KEYCHAIN_SERVICE, account: 'a' },
  })
  const store = stdins.find(s => s.argv.join(' ') === 'security -i')!
  const b64 = /-w (\S+)\n$/.exec(store.stdin!)![1]!
  expect(JSON.parse(atob(b64))).toEqual({ id: 42, slug: 'factory-a', clientId: 'Iv1.x', pem: PEM })
  expect(store.stdin).toContain(`-s ${KEYCHAIN_SERVICE} -a a`)
  expect(ctx.calls.some(c => c.some(a => a.includes('MIIEsecret')))).toBe(false)
  expect(Object.values(ctx.files).some(t => t.includes('MIIEsecret') || t.includes(b64))).toBe(false)
})

test('app_create refuses before the conversion when there is no keychain', async () => {
  const { ctx } = ctxWith([{ argv: ['gh', 'api', '-X', 'POST'], result: { stdout: conversion } }])
  await expect(appCreate(ctx, { code: 'abc123' })).rejects.toThrow('keychain')
  expect(ctx.calls.some(c => c.includes('POST'))).toBe(false)
})

test('app_create refuses a bad code', async () => {
  const { ctx } = ctxWith(base)
  await expect(appCreate(ctx, { code: 'a b;rm' })).rejects.toThrow('code')
})

test('app_create fails when the keychain refuses the key', async () => {
  const { ctx } = ctxWith([...base, { argv: ['gh', 'api', '-X', 'POST', 'app-manifests/abc123/conversions'], result: { stdout: conversion } }, { argv: ['security', '-i'], result: { exitCode: 2, stderr: 'returned 2' } }])
  await expect(appCreate(ctx, { code: 'abc123' })).rejects.toThrow('keychain')
})
