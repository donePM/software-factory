import { expect, test } from 'claude-code/testing'
import { defaultConfig, validateConfig } from '../lib/config.ts'
import { CONFIG_SCHEMA } from '../lib/config-schema.ts'

const url = 'https://github.com/o/r'

function at(obj: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((o, k) => (typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[k] : undefined), obj)
}

test('each config key has a description, a type and a unique name', () => {
  const keys = CONFIG_SCHEMA.map(e => e.key)
  expect(new Set(keys).size).toBe(keys.length)
  for (const e of CONFIG_SCHEMA) {
    expect(e.description.length).toBeGreaterThan(10)
    expect(['string', 'integer', 'number', 'boolean', 'object', 'array']).toContain(e.type)
  }
})

test('each nested key has its parent in the schema', () => {
  const keys = new Set(CONFIG_SCHEMA.map(e => e.key))
  for (const e of CONFIG_SCHEMA) {
    const dot = e.key.lastIndexOf('.')
    if (dot > 0) expect(keys.has(e.key.slice(0, dot))).toBe(true)
  }
})

test('defaultConfig takes each default from the schema', () => {
  const c = defaultConfig(url, 'main', [])
  for (const e of CONFIG_SCHEMA) {
    if (e.default !== undefined) expect(at(c, e.key)).toEqual(e.default)
  }
  expect(c.tracker).toEqual({ type: 'github', url })
  expect(c.baseBranch).toBe('main')
  expect(c.stacks).toEqual([])
})

test('each default is valid and in its options', () => {
  for (const e of CONFIG_SCHEMA) {
    if (e.default !== undefined && e.options) expect(e.options).toContain(e.default)
  }
  expect(validateConfig(defaultConfig(url, 'main', []))).toEqual([])
})

test('the schema marks the keys that move data', () => {
  const moving = CONFIG_SCHEMA.filter(e => e.transform).map(e => e.key)
  expect(moving).toEqual(['project.enabled', 'docs.target'])
})

test('validateConfig rejects a value outside the options of the schema', () => {
  const c = defaultConfig(url, 'main', [])
  expect(validateConfig({ ...c, tracker: { type: 'gitlab', url } })).toEqual(['tracker must be { type: "github", url }'])
  expect(validateConfig({ ...c, merge: { method: 'squash' } })).toEqual(['merge.method must be "merge"'])
})

test('the fastlane diff limit defaults to 3 files and 30 lines', () => {
  expect(defaultConfig(url, 'main', []).fastlane).toEqual({ maxFiles: 3, maxLines: 30 })
  const c = defaultConfig(url, 'main', [])
  expect(validateConfig({ ...c, fastlane: { maxFiles: 0, maxLines: 'x' } })).toEqual([
    'fastlane.maxFiles must be an integer of 1 or more',
    'fastlane.maxLines must be an integer of 1 or more',
  ])
  const { fastlane: _, ...without } = c
  expect(validateConfig(without)).toEqual([])
})

test('trustedBots defaults to the known bots and must be a list of names', () => {
  const c = defaultConfig('https://github.com/a/b', 'main', [])
  expect(c.trustedBots).toEqual(['dependabot[bot]', 'renovate[bot]'])
  expect(validateConfig({ ...c, trustedBots: 'x' })).toEqual(['trustedBots must be an array of non-empty strings'])
})
