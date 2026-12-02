import { expect, test } from 'claude-code/testing'
import { TOOLS } from '../hooks/tools.ts'
import type { FactoryError } from '../lib/exec.ts'
import { configPath, defaultConfig, writeConfig } from '../lib/config.ts'
import { CONFIG_SCHEMA } from '../lib/config-schema.ts'
import { fakeCtx } from './support/host.ts'

const url = 'https://github.com/o/r'
const tool = (name: string) => TOOLS.find(t => t.name === name)!
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error('no refusal') }, (e: FactoryError) => e)

async function ctxWithConfig() {
  const ctx = fakeCtx()
  await writeConfig(ctx, defaultConfig(url, 'main', []))
  return ctx
}

test('config_describe returns each schema key with its current value', async () => {
  const ctx = await ctxWithConfig()
  const r = (await tool('config_describe').handler(ctx, {})) as { keys: Record<string, unknown>[] }
  expect(r.keys.map(k => k.key)).toEqual(CONFIG_SCHEMA.map(e => e.key))
  const conc = r.keys.find(k => k.key === 'concurrency')!
  expect(conc).toMatchObject({ type: 'integer', default: 4, value: 4, transform: false, optional: false })
  expect(conc).not.toHaveProperty('check')
  expect(r.keys.find(k => k.key === 'merge.auto')!.value).toBeUndefined()
  expect(r.keys.find(k => k.key === 'docs.target')!.options).toEqual(['docs', 'wiki'])
})

test('config_set writes a valid value and returns the diff', async () => {
  const ctx = await ctxWithConfig()
  const r = await tool('config_set').handler(ctx, { key: 'concurrency', value: 2 })
  expect(r).toEqual({ key: 'concurrency', before: 4, after: 2, transform: false, diff: '- concurrency: 4\n+ concurrency: 2' })
  expect(JSON.parse(await ctx.fs.read(configPath('/repo'))).concurrency).toBe(2)
})

test('config_set creates a missing parent and shows an absent old value', async () => {
  const ctx = await ctxWithConfig()
  const r = (await tool('config_set').handler(ctx, { key: 'queue.hold', value: false })) as { diff: string }
  expect(r.diff).toBe('+ queue.hold: false')
  expect(JSON.parse(await ctx.fs.read(configPath('/repo'))).queue).toEqual({ hold: false })
})

test('config_set refuses an invalid value and writes nothing', async () => {
  const ctx = await ctxWithConfig()
  const before = await ctx.fs.read(configPath('/repo'))
  const err = await refusal(tool('config_set').handler(ctx, { key: 'concurrency', value: 0 }))
  expect(err.code).toBe('config-invalid')
  expect(err.message).toContain('concurrency must be an integer of 1 or more')
  const bad = await refusal(tool('config_set').handler(ctx, { key: 'routing.low', value: { code: 'gpt' } }))
  expect(bad.code).toBe('config-invalid')
  expect(await ctx.fs.read(configPath('/repo'))).toBe(before)
})

test('config_set refuses an unknown key and the version', async () => {
  const ctx = await ctxWithConfig()
  expect((await refusal(tool('config_set').handler(ctx, { key: 'nope', value: 1 }))).code).toBe('unknown-key')
  expect((await refusal(tool('config_set').handler(ctx, { key: 'version', value: 2 }))).code).toBe('unknown-key')
})

test('config_set project.enabled false keeps the board and returns a hint', async () => {
  const ctx = fakeCtx()
  await writeConfig(ctx, { ...defaultConfig(url, 'main', []), project: { enabled: true, number: 3 } })
  const r = (await tool('config_set').handler(ctx, { key: 'project.enabled', value: false })) as Record<string, unknown>
  expect(r).toMatchObject({ before: true, after: false, transform: true })
  expect(r.hint).toContain('project 3 stays')
  expect(ctx.calls.filter(c => c[1] === 'project')).toEqual([])
})

test('config_set project.enabled true connects the board', async () => {
  const ctx = fakeCtx({ replies: [{ argv: ['gh', 'auth', 'status'], result: { stdout: "- Token scopes: 'repo'" } }] })
  await writeConfig(ctx, defaultConfig(url, 'main', []))
  const r = (await tool('config_set').handler(ctx, { key: 'project.enabled', value: true })) as Record<string, unknown>
  expect(r).toMatchObject({ before: false, after: true, transform: true })
  expect(r.project).toMatchObject({ warnings: ['The gh token has no project scope. Fix: gh auth refresh -s project'] })
})

test('config_set runs no transform when project.enabled keeps its value', async () => {
  const ctx = await ctxWithConfig()
  const r = (await tool('config_set').handler(ctx, { key: 'project.enabled', value: false })) as Record<string, unknown>
  expect(r.hint).toBeUndefined()
  expect(r.project).toBeUndefined()
})
