// The one source for the keys of .factory/config.json: type, default, description, options, and checks.
// defaultConfig and validateConfig in config.ts read it. /factory:config shows it.

export const CONFIG_VERSION = 1

export type ConfigType = 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array'

export type ConfigEntry = {
  // Dotted path, e.g. "merge.auto". A nested key is checked only when its parent passed.
  key: string
  type: ConfigType
  description: string
  // Absent: setup sets the value, or the key is optional with no default.
  default?: unknown
  options?: readonly string[]
  // true: a change of the value moves data (a transform), not only the config.
  transform: boolean
  optional: boolean
  // Gives the errors of a present value (or of an absent required one).
  check?: (v: unknown) => string[]
}

export const TRUSTED_BOTS: readonly string[] = ['dependabot[bot]', 'renovate[bot]']
const MODELS: readonly string[] = ['haiku', 'sonnet', 'opus', 'fable']
const REVIEWERS: readonly string[] = ['code', 'security', 'ux', 'ui', 'probe']
const STEPS: readonly string[] = ['install', 'format', 'lint', 'typecheck', 'build', 'test', 'audit', 'start']
// The language reaches prompts, so it stays a short name with no newline.
const LANGUAGE = /^\p{L}[\p{L}\p{M} ()-]{0,39}$/u
export const LANGUAGE_ERROR = 'language must be a short single-line name'

export function validLanguage(x: unknown): boolean {
  return typeof x === 'string' && LANGUAGE.test(x)
}

export function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function posInt(x: unknown): boolean {
  return typeof x === 'number' && Number.isInteger(x) && x >= 1
}

function isStrings(x: unknown): x is string[] {
  return Array.isArray(x) && x.every(s => typeof s === 'string')
}

function fail(bad: boolean, msg: string): string[] {
  return bad ? [msg] : []
}

function models(path: string): (v: unknown) => string[] {
  return v => {
    if (!isObj(v)) return [`${path} must be an object`]
    const errs: string[] = []
    for (const [k, m] of Object.entries(v)) {
      if (!REVIEWERS.includes(k)) errs.push(`${path}.${k} is not a reviewer`)
      else if (typeof m !== 'string' || !MODELS.includes(m)) errs.push(`${path}.${k} must be one of ${MODELS.join(', ')}`)
    }
    return errs
  }
}

function stacks(v: unknown): string[] {
  if (!Array.isArray(v)) return ['stacks must be an array']
  const errs: string[] = []
  v.forEach((s: unknown, i) => {
    if (!isObj(s) || typeof s.id !== 'string' || typeof s.path !== 'string') {
      errs.push(`stacks[${i}] needs id and path`)
      return
    }
    if (s.steps === undefined) return
    if (!isObj(s.steps)) {
      errs.push(`stacks[${i}].steps must be an object`)
      return
    }
    for (const [k, c] of Object.entries(s.steps)) {
      if (!STEPS.includes(k)) errs.push(`stacks[${i}].steps.${k} is not a step`)
      else if (typeof c !== 'string') errs.push(`stacks[${i}].steps.${k} must be a string`)
    }
  })
  return errs
}

function surfaces(v: unknown): string[] {
  if (!isObj(v)) return ['surfaces must be an object']
  return Object.entries(v).flatMap(([k, m]) => models(`surfaces.${k}`)(m))
}

function relPath(p: unknown): boolean {
  return typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.split('/').includes('..')
}

const OBJECT = (key: string) => (v: unknown) => fail(!isObj(v), `${key} must be an object`)
const BOOLEAN = (key: string) => (v: unknown) => fail(typeof v !== 'boolean', `${key} must be a boolean`)

// The order is the key order of a new config.json and the order of the errors.
export const CONFIG_SCHEMA: readonly ConfigEntry[] = [
  {
    key: 'version',
    type: 'integer',
    description: 'Format version of this file. The migrate tool raises it.',
    default: CONFIG_VERSION,
    transform: false,
    optional: false,
    check: v => fail(!posInt(v), 'version must be a positive integer'),
  },
  {
    key: 'tracker',
    type: 'object',
    description: 'The ticket system that holds the work queue.',
    transform: false,
    optional: false,
    check: v =>
      fail(!isObj(v) || v.type !== 'github' || typeof v.url !== 'string' || v.url === '', 'tracker must be { type: "github", url }'),
  },
  {
    key: 'tracker.type',
    type: 'string',
    description: 'Kind of ticket system. Only GitHub issues are supported.',
    default: 'github',
    options: ['github'],
    transform: false,
    optional: false,
  },
  {
    key: 'tracker.url',
    type: 'string',
    description: 'URL of the GitHub repo whose issues are the queue. Setup reads it from the origin remote.',
    transform: false,
    optional: false,
  },
  {
    key: 'concurrency',
    type: 'integer',
    description: 'Highest number of jobs that run at the same time.',
    default: 4,
    transform: false,
    optional: false,
    check: v => fail(!posInt(v), 'concurrency must be an integer of 1 or more'),
  },
  {
    key: 'maxRounds',
    type: 'integer',
    description: 'Highest number of build and review rounds for each job before it goes to the human.',
    default: 3,
    transform: false,
    optional: false,
    check: v => fail(!posInt(v), 'maxRounds must be an integer of 1 or more'),
  },
  {
    key: 'baseBranch',
    type: 'string',
    description: 'Branch that each job starts from and that each PR goes into.',
    transform: false,
    optional: false,
    check: v => fail(typeof v !== 'string' || v === '', 'baseBranch must be a non-empty string'),
  },
  {
    key: 'merge',
    type: 'object',
    description: 'How the factory merges an approved PR.',
    transform: false,
    optional: false,
    check: v => fail(!isObj(v) || v.method !== 'merge', 'merge.method must be "merge"'),
  },
  {
    key: 'merge.method',
    type: 'string',
    description: 'Merge method of the PR. Only a merge commit is supported.',
    default: 'merge',
    options: ['merge'],
    transform: false,
    optional: false,
  },
  {
    key: 'merge.auto',
    type: 'boolean',
    description: 'true: an APPROVE of the approver merges the PR with no human step. An ESCALATE still waits.',
    transform: false,
    optional: true,
    check: BOOLEAN('merge.auto'),
  },
  {
    key: 'merge.regenerate',
    type: 'object',
    description: 'Generated files and the shell command that writes each one. A sync conflict in such a file resolves with the command.',
    transform: false,
    optional: true,
    check: v => fail(!isObj(v) || !Object.values(v).every(c => typeof c === 'string'), 'merge.regenerate must map paths to commands'),
  },
  {
    key: 'repo',
    type: 'object',
    description: 'State of the repo standard that setup applies.',
    transform: false,
    optional: false,
    check: v => fail(!isObj(v) || typeof v.standard !== 'number', 'repo.standard must be a number'),
  },
  {
    key: 'repo.standard',
    type: 'number',
    description: 'Version of the repo standard (labels, settings) that setup applied last.',
    default: 1,
    transform: false,
    optional: false,
  },
  {
    key: 'stacks',
    type: 'array',
    description: 'Detected stacks, each with an id, a path, and optional step commands that the gate runs.',
    transform: false,
    optional: false,
    check: stacks,
  },
  {
    key: 'routing',
    type: 'object',
    description: 'Reviewers and their models for each risk level of a job.',
    transform: false,
    optional: false,
    check: OBJECT('routing'),
  },
  {
    key: 'routing.low',
    type: 'object',
    description: 'Reviewers and models for a job of low risk.',
    default: { code: 'haiku' },
    transform: false,
    optional: false,
    check: models('routing.low'),
  },
  {
    key: 'routing.medium',
    type: 'object',
    description: 'Reviewers and models for a job of medium risk.',
    default: { code: 'sonnet' },
    transform: false,
    optional: false,
    check: models('routing.medium'),
  },
  {
    key: 'routing.high',
    type: 'object',
    description: 'Reviewers and models for a job of high risk.',
    default: { code: 'sonnet', security: 'opus' },
    transform: false,
    optional: false,
    check: models('routing.high'),
  },
  {
    key: 'surfaces',
    type: 'object',
    description: 'Extra reviewers and their models for each surface that intake names (ui, ui-new, security, api). An api job always gets the prober (probe), default model sonnet.',
    default: {
      ui: { ux: 'sonnet', ui: 'haiku' },
      'ui-new': { ux: 'sonnet', ui: 'sonnet' },
      security: { security: 'opus' },
      api: { security: 'opus' },
    },
    transform: false,
    optional: false,
    check: surfaces,
  },
  {
    key: 'checks',
    type: 'array',
    description: 'Shell commands that the gate runs in the worktree after the stack steps.',
    transform: false,
    optional: true,
    check: v => fail(!isStrings(v) || v.includes(''), 'checks must be an array of non-empty strings'),
  },
  {
    key: 'project',
    type: 'object',
    description: 'The GitHub Project board of the factory.',
    transform: false,
    optional: true,
    check: OBJECT('project'),
  },
  {
    key: 'project.enabled',
    type: 'boolean',
    description: 'true: the factory keeps a GitHub Project board with a card for each ticket.',
    default: false,
    transform: true,
    optional: false,
    check: BOOLEAN('project.enabled'),
  },
  {
    key: 'project.number',
    type: 'integer',
    description: 'Number of the GitHub Project board. Setup sets it when it connects the board.',
    transform: false,
    optional: true,
    check: v => fail(!posInt(v), 'project.number must be an integer of 1 or more'),
  },
  {
    key: 'language',
    type: 'string',
    description: 'Language of the tickets and of the texts that the agents write for people.',
    default: 'English',
    transform: false,
    optional: true,
    check: v => fail(!validLanguage(v), LANGUAGE_ERROR),
  },
  {
    key: 'docs',
    type: 'object',
    description: 'Where the documenter writes the docs after a merge.',
    transform: false,
    optional: true,
    check: OBJECT('docs'),
  },
  {
    key: 'docs.target',
    type: 'string',
    description: 'docs: a folder in the repo. wiki: the GitHub wiki of the repo.',
    options: ['docs', 'wiki'],
    transform: true,
    optional: false,
    check: v => fail(v !== 'docs' && v !== 'wiki', 'docs.target must be "docs" or "wiki"'),
  },
  {
    key: 'docs.path',
    type: 'string',
    description: 'Folder of the docs in the repo, relative to the root. Only for the docs target.',
    transform: false,
    optional: true,
    // The path reaches a later docs step, so it must stay inside the repo.
    check: v => fail(!relPath(v), 'docs.path must be a relative path'),
  },
  {
    key: 'queue',
    type: 'object',
    description: 'Rules of the queue.',
    transform: false,
    optional: true,
    check: OBJECT('queue'),
  },
  {
    key: 'queue.hold',
    type: 'boolean',
    description: 'false: a job in approved or needs-human does not hold new issues.',
    transform: false,
    optional: true,
    check: BOOLEAN('queue.hold'),
  },
  {
    key: 'fastlane',
    type: 'object',
    description: 'Diff limit of a fastlane job. A larger job goes to the regular process.',
    transform: false,
    optional: true,
    check: OBJECT('fastlane'),
  },
  {
    key: 'fastlane.maxFiles',
    type: 'integer',
    description: 'Highest number of files that a fastlane commit may change.',
    default: 3,
    transform: false,
    optional: true,
    check: v => fail(!posInt(v), 'fastlane.maxFiles must be an integer of 1 or more'),
  },
  {
    key: 'fastlane.maxLines',
    type: 'integer',
    description: 'Highest number of added and deleted lines that a fastlane commit may change.',
    default: 30,
    transform: false,
    optional: true,
    check: v => fail(!posInt(v), 'fastlane.maxLines must be an integer of 1 or more'),
  },
  {
    key: 'design',
    type: 'object',
    description: 'Design rounds of a job with a new page, dialog, or flow (surface ui-new).',
    transform: false,
    optional: true,
    check: OBJECT('design'),
  },
  {
    key: 'design.maxRounds',
    type: 'integer',
    description: 'Highest number of design rounds for each job before it goes to the human.',
    default: 2,
    transform: false,
    optional: true,
    check: v => fail(!posInt(v), 'design.maxRounds must be an integer of 1 or more'),
  },
  {
    key: 'trustedBots',
    type: 'array',
    description: 'Logins whose PRs from a fork the factory runs on this machine. It never runs another fork PR.',
    default: TRUSTED_BOTS,
    transform: false,
    optional: true,
    check: v => fail(!isStrings(v) || v.includes(''), 'trustedBots must be an array of non-empty strings'),
  },
  {
    key: 'protectedPaths',
    type: 'array',
    description: 'Paths that no job may change. A diff in one of them fails the gate.',
    default: ['.factory/config.json', '.factory/checks.local.ts'],
    transform: false,
    optional: false,
    check: v => fail(!isStrings(v), 'protectedPaths must be an array of strings'),
  },
]
