import type { Detection } from './stacks/types.ts'
import type { Tracker } from './tracker.ts'
import type { Ctx } from './types.ts'

export const ANALYSIS_TITLE = 'chore: introduce static analysis'

type Marker = { file: string; has?: RegExp }

// The files that show the strict static analysis of a stack. One of them is enough.
// A stack without an entry (claude-plugin) has its checks in the gate steps and never gets the ticket.
// shortcut: file and line match, not a config parser; upgrade when a repo keeps its settings in another file.
const MARKERS: Record<string, Marker[]> = {
  node: [{ file: 'tsconfig.json', has: /"strict"\s*:\s*true/ }],
  php: ['phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon', 'psalm.xml', 'psalm.xml.dist'].map(file => ({ file })),
  go: ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'].map(file => ({ file })),
  rust: [{ file: 'clippy.toml' }, { file: '.clippy.toml' }, { file: 'Cargo.toml', has: /^\[(workspace\.)?lints\.clippy\]/m }],
  python: [{ file: 'mypy.ini' }, { file: '.mypy.ini' }, { file: 'pyrightconfig.json' }, { file: 'pyproject.toml', has: /^\[tool\.(mypy|pyright|basedpyright)\]/m }],
  swift: [{ file: '.swiftlint.yml' }, { file: '.swiftlint.yaml' }],
  dotnet: [{ file: 'Directory.Build.props', has: /<TreatWarningsAsErrors>\s*true/i }],
}

const at = (path: string, name: string): string => (path === '.' ? name : `${path}/${name}`)

async function hasAnalysis(ctx: Ctx, d: Detection, markers: Marker[]): Promise<boolean> {
  for (const m of markers) {
    const p = `${ctx.root}/${at(d.path, m.file)}`
    if (!(await ctx.fs.exists(p))) continue
    if (m.has === undefined || m.has.test(await ctx.fs.read(p))) return true
  }
  return false
}

// The detections of an existing project that lack the strict static analysis of their stack.
export async function missingAnalysis(ctx: Ctx, ds: Detection[]): Promise<Detection[]> {
  const out: Detection[] = []
  for (const d of ds) {
    const markers = MARKERS[d.stack]
    if (markers !== undefined && !(await hasAnalysis(ctx, d, markers))) out.push(d)
  }
  return out
}

function body(ds: Detection[]): string {
  return [
    '## Wanted behavior',
    'Add the strict static analysis of the repo standard on the highest level for these stacks:',
    ...ds.map(d => `- \`${d.stack}\` in \`${d.path}\``),
    '',
    '## Acceptance',
    '- One commit applies the automatic fixes (formatter, Rector, Pint, `--fix` of the linters).',
    '- A baseline freezes the remaining findings where the tool supports one (PHPStan `phpstan-baseline.neon`, SwiftLint `--baseline`, golangci-lint `new-from-rev`). New findings fail the gate.',
    '- Without a baseline function, the ticket fixes all findings. When this is too large, the spec splits it folder by folder.',
    '- The gate runs the analysis steps and passes.',
  ].join('\n')
}

// Opens one ticket for all missing stacks. An issue with the same title in any state blocks a second ticket.
export async function ensureAnalysisTicket(t: Tracker, missing: Detection[]): Promise<{ number: number; created: boolean } | undefined> {
  if (missing.length === 0) return undefined
  const hit = (await t.searchIssues(`in:title "${ANALYSIS_TITLE}"`)).find(i => i.title === ANALYSIS_TITLE)
  if (hit !== undefined) return { number: hit.number, created: false }
  return { number: await t.createIssue(ANALYSIS_TITLE, body(missing), ['factory']), created: true }
}
