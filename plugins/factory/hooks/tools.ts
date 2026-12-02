import type { EngineInterface, HookFailure, Register, RenderElement, UiPressArgument } from 'claude-code'
import { FactoryError } from '../lib/exec.ts'
import { issueCreate, issueSearch } from '../lib/add.ts'
import { appCreate } from '../lib/app.ts'
import { securityMd } from '../lib/asvs.ts'
import { uploadAssets } from '../lib/assets.ts'
import { cleanupJob, sweep } from '../lib/cleanup.ts'
import { issueComment } from '../lib/comment.ts'
import { configDescribe, configPath, configSet, loadConfig, migrate } from '../lib/config.ts'
import { doctor } from '../lib/doctor.ts'
import { replayPending } from '../lib/ghreplay.ts'
import { runGate } from '../lib/gate.ts'
import { gateJob } from '../lib/gatejob.ts'
import { jobAdvance, jobCreate, jobSync } from '../lib/job.ts'
import { withWaitNotify } from '../lib/notify.ts'
import { STATUS, stateOf } from '../lib/labels.ts'
import { githubTracker, PRIORITIES, repoFromUrl } from '../lib/github.ts'
import { approve, merge } from '../lib/merge.ts'
import { planCreate, planFeedback } from '../lib/plan.ts'
import { addToBacklog, switchProject, withBoard } from '../lib/project.ts'
import { guardBash, guardMain } from '../lib/guard.ts'
import { queue } from '../lib/queue.ts'
import { reviewPost, reviewStart } from '../lib/prreview.ts'
import { release } from '../lib/release.ts'
import { setup } from '../lib/setup.ts'
import { renderStatus, statusData } from '../lib/status.ts'
import { PANE, paneRows, paneTitle, parseSnapshot, widgetRows } from '../lib/pane.ts'
import type { PaneRow } from '../lib/pane.ts'
import { logRefresh, refreshSnapshot, statusPath, writeSnapshot } from '../lib/view.ts'
import type { Snapshot } from '../lib/view.ts'
import type { Tracker } from '../lib/tracker.ts'
import { appSource, fallbackSource, loginSource, withToken } from '../lib/token.ts'
import type { Ctx, State } from '../lib/types.ts'

export type ToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  // any: the engine checks the input against inputSchema before the handler runs.
  handler: (ctx: Ctx, input: any) => Promise<unknown>
}

function issueOf(input: { issue?: unknown }): number {
  const n = input.issue
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
    throw new FactoryError('bad-input', `issue must be a positive integer, got ${JSON.stringify(n)}`)
  }
  return n
}

// Runs a tool with a tracker that also updates the project board. Board problems come back as warnings.
export async function boarded(ctx: Ctx, run: (t: Tracker) => Promise<unknown>): Promise<unknown> {
  const cfg = await loadConfig(ctx)
  const waits = withWaitNotify(ctx, githubTracker(ctx, repoFromUrl(cfg.tracker.url)), cfg)
  const { tracker, warnings, save } = withBoard(ctx, waits.tracker, cfg)
  // The tool can write job.md after a label change: save the looked up board ids after it ends.
  // A tool can set a waiting state and then throw: notify also then.
  const out = await run(tracker).finally(save).finally(waits.flush)
  if (warnings.length === 0) return out
  // The tool can have its own warnings: keep them.
  const own = (out as { warnings?: unknown }).warnings
  return { ...(out as object), warnings: [...(Array.isArray(own) ? own as string[] : []), ...warnings] }
}

const numberTool = (name: string, description: string, run: (ctx: Ctx, t: Tracker, n: number) => Promise<unknown>): ToolDef => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { number: { type: 'integer', minimum: 1 } }, required: ['number'], additionalProperties: false },
  handler: async (ctx, input) => {
    const n = input.number
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      throw new FactoryError('bad-input', `number must be a positive integer, got ${JSON.stringify(n)}`)
    }
    return boarded(ctx, t => run(ctx, t, n))
  },
})

const issueTool = (name: string, description: string, run: (ctx: Ctx, t: Tracker, n: number) => Promise<unknown>): ToolDef => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { issue: { type: 'integer', minimum: 1 } }, required: ['issue'], additionalProperties: false },
  handler: async (ctx, input) => {
    const n = issueOf(input)
    return boarded(ctx, t => run(ctx, t, n))
  },
})

const prTool = (name: string, description: string, run: (ctx: Ctx, t: Tracker, pr: number) => Promise<unknown>): ToolDef => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { pr: { type: 'integer', minimum: 1 } }, required: ['pr'], additionalProperties: false },
  handler: async (ctx, input) => {
    const n = input.pr
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      throw new FactoryError('bad-input', `pr must be a positive integer, got ${JSON.stringify(n)}`)
    }
    return run(ctx, githubTracker(ctx, repoFromUrl((await loadConfig(ctx)).tracker.url)), n)
  },
})

export const TOOLS: ToolDef[] = [
  {
    name: 'migrate',
    description: 'Upgrade .factory/config.json to the current version. Backs up the old file first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: ctx => migrate(ctx),
  },
  {
    name: 'config_describe',
    description: 'List the keys of .factory/config.json from the config schema: type, description, default, options, transform, optional, and the current value.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: ctx => configDescribe(ctx),
  },
  {
    name: 'config_set',
    description: 'Set one key of .factory/config.json. key is a dotted path from config_describe, value is its JSON value. Checks the whole config against the schema, writes it, and returns the diff. transform true: the change can need a data move. project.enabled true connects the board and adds each open ticket (result: project); false keeps the board (result: hint). Refuses an unknown key, the version, and an invalid value.',
    inputSchema: { type: 'object', properties: { key: { type: 'string', minLength: 1 }, value: {} }, required: ['key', 'value'], additionalProperties: false },
    handler: async (ctx, input) => {
      const r = await configSet(ctx, { key: input.key, value: input.value })
      if (r.key !== 'project.enabled' || (r.before === true) === (r.after === true)) return r
      const cfg = await loadConfig(ctx)
      return { ...r, ...(await switchProject(ctx, githubTracker(ctx, repoFromUrl(cfg.tracker.url)), cfg)) }
    },
  },
  {
    name: 'doctor',
    description: 'Check that git, gh, the GitHub login and the origin remote are ready. With the project board on, it also checks the project token scope. With the wiki as docs target, it also checks the wiki repo. Returns checks with fixes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    // doctor runs before setup, so a missing or outdated config turns the project and wiki checks off.
    handler: async ctx => {
      const cfg = await loadConfig(ctx).catch(() => undefined)
      return doctor(ctx, [], cfg?.project?.enabled === true, cfg?.docs?.target === 'wiki')
    },
  },
  {
    name: 'setup',
    description: 'Set up the factory in this repo: config, labels, repo standard. project true connects a GitHub Project board, project false stores no. language sets the ticket language. docs sets the docs target. askProject, askLanguage and askDocs true mean: ask the user. With the wiki target, setup turns on the wiki of the repo when it is off. enableWiki true shows this change. A failed wiki check gives the steps to create the wiki. files lists the missing common project files (README.md, CHANGELOG.md, .gitignore, .editorconfig, SECURITY.md, LICENSE, .github/pull_request_template.md, .github/release.yml, .github/dependabot.yml) with their content; setup never changes an existing file. license is an SPDX key such as mit, or none; askLicense true means: ask the user. With apply false it only previews.',
    inputSchema: {
      type: 'object',
      properties: {
        apply: { type: 'boolean' },
        baseBranch: { type: 'string' },
        concurrency: { type: 'integer', minimum: 1 },
        project: { type: 'boolean' },
        language: { type: 'string', maxLength: 40 },
        docs: { type: 'string', enum: ['docs', 'wiki'] },
        license: { type: 'string', maxLength: 40 },
      },
      required: ['apply'],
      additionalProperties: false,
    },
    handler: (ctx, input) => setup(ctx, { apply: input.apply, baseBranch: input.baseBranch, concurrency: input.concurrency, project: input.project, language: input.language, docs: input.docs, license: input.license }),
  },
  {
    name: 'app_create',
    description: 'Create a GitHub App for the factory with the manifest flow (macOS only). Without code: writes .factory/app/manifest.html, opens it in the browser, and returns the next step. With code (the code value, or the whole URL from the address bar after "Create GitHub App"): gets the app from GitHub and keeps its private key in the macOS keychain, never in a file. Returns the app url and the installUrl.',
    inputSchema: { type: 'object', properties: { code: { type: 'string', minLength: 1, maxLength: 2000 } }, additionalProperties: false },
    handler: (ctx, input) => appCreate(ctx, { code: input.code }),
  },
  {
    name: 'gate',
    description:
      'Run the stack steps, the Conventional Commits check and the protected-path check. Writes checks.md. Runs up to 600 s per step: only gate-runner and merge call it.',
    inputSchema: {
      type: 'object',
      properties: { issue: { type: 'integer', minimum: 1 }, round: { type: 'string', pattern: '^(round-[1-9][0-9]*|fastlane|merge|setup)$' } },
      additionalProperties: false,
    },
    handler: (ctx, input) => gateTool(ctx, input),
  },
  {
    name: 'queue',
    description:
      'List the backlog: running, waiting, blocked and ready tickets, free slots and the next tickets to start. Running and waiting jobs come right to left on the board. Without issue, a job in approved or needs-human holds new issues: heldBy names these jobs, and next holds only needs-human jobs with unblocked: true. With queue.hold false in the config, no job holds new issues and heldBy is empty. With merge.auto on, autoMerge names the approved jobs. With issue, next holds only that issue, and an open issue without the factory label gets it. Only /factory:run <n> gives issue.',
    inputSchema: { type: 'object', properties: { issue: { type: 'integer', minimum: 1 } }, additionalProperties: false },
    handler: async (ctx, input) => {
      const n = input.issue === undefined ? undefined : issueOf(input)
      const cfg = await loadConfig(ctx)
      return queue(ctx, githubTracker(ctx, repoFromUrl(cfg.tracker.url)), cfg, n)
    },
  },
  {
    name: 'status',
    description: 'Show the factory status as plain text: slots, ready, running and waiting tickets with the next command. Show the text unchanged.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async ctx => {
      const cfg = await loadConfig(ctx)
      const tr = githubTracker(ctx, repoFromUrl(cfg.tracker.url))
      await logRefresh(ctx)
      const d = await statusData(ctx, tr, cfg)
      // A failed snapshot never fails the tool.
      await writeSnapshot(ctx, tr.repo, cfg, d).catch(() => undefined)
      return renderStatus(tr.repo, cfg, d)
    },
  },
  {
    name: 'release',
    description: 'Read the PRs merged into the base branch since the last vX.Y.Z tag and their type labels, and propose the next version: feat gives minor, fix gives patch, breaking gives major (minor before 1.0.0). With apply false it only returns the proposal. With apply true it creates a draft release with generated notes and returns its url. It never publishes: a person publishes the draft on GitHub.',
    inputSchema: { type: 'object', properties: { apply: { type: 'boolean' } }, required: ['apply'], additionalProperties: false },
    handler: async (ctx, input) => {
      const cfg = await loadConfig(ctx)
      return release(ctx, repoFromUrl(cfg.tracker.url), cfg.baseBranch, input.apply === true)
    },
  },
  {
    name: 'assets_upload',
    description: 'Commit images (png, jpg, gif, webp) below .factory/jobs/ to <issue>/<round>/<name> on the orphan branch factory-assets. The first upload creates the branch. Returns the commit sha, the folder link and one raw URL for each image, pinned to the commit SHA: a later upload keeps them valid.',
    inputSchema: {
      type: 'object',
      properties: {
        issue: { type: 'integer', minimum: 1 },
        round: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
        files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      },
      required: ['issue', 'round', 'files'],
      additionalProperties: false,
    },
    handler: async (ctx, input) => uploadAssets(ctx, repoFromUrl((await loadConfig(ctx)).tracker.url), { issue: issueOf(input), round: input.round, files: input.files }),
  },
  {
    name: 'issue_search',
    description: 'Search the issues of this repo in all states. Returns number, title and labels. Use it to find duplicates.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 } }, required: ['query'], additionalProperties: false },
    handler: async (ctx, input) => issueSearch(githubTracker(ctx, repoFromUrl((await loadConfig(ctx)).tracker.url)), input.query),
  },
  {
    name: 'issue_create',
    description:
      'Create GitHub issues in order, each with the label factory (none when park is true) and the extra labels of the item. dependsOnRefs names the ref of an earlier item and becomes a Depends on line. Returns ref, number and url for each issue. priority sets the issue field Priority by its option name. With the board on, it adds a Backlog card for each issue. Priority and board problems come back as warnings next to created. Creates nothing when the input is bad.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1 },
              body: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'integer', minimum: 1 } },
              ref: { type: 'string', minLength: 1 },
              dependsOnRefs: { type: 'array', items: { type: 'string' } },
              priority: { type: 'string', enum: PRIORITIES },
              labels: { type: 'array', items: { type: 'string', minLength: 1 } },
            },
            required: ['title', 'body'],
            additionalProperties: false,
          },
        },
        park: { type: 'boolean' },
      },
      required: ['items'],
      additionalProperties: false,
    },
    handler: async (ctx, input) => {
      const cfg = await loadConfig(ctx)
      const tracker = githubTracker(ctx, repoFromUrl(cfg.tracker.url))
      return issueCreate(tracker, input, ns => addToBacklog(ctx, tracker, cfg, ns))
    },
  },
  {
    name: 'security_md',
    description: 'Write the ASVS checklist of .factory/audit/security.md into SECURITY.md between <!-- factory:asvs:start --> and <!-- factory:asvs:end -->. Changes no other text. Appends the markers when they are missing and creates SECURITY.md when it is missing. Commits nothing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: ctx => securityMd(ctx),
  },
  {
    name: 'issue_comment',
    description:
      'Post the text as one operator comment on a job in the state needs-human, needs-info or needs-design. Refuses another state, an empty text, and a text that looks like a factory comment. Only the human calls it, through /factory:feedback, /factory:answer or /factory:choose.',
    inputSchema: {
      type: 'object',
      properties: { issue: { type: 'integer', minimum: 1 }, text: { type: 'string' }, state: { type: 'string', enum: ['needs-human', 'needs-info', 'needs-design'] } },
      required: ['issue', 'text', 'state'],
      additionalProperties: false,
    },
    handler: async (ctx, input) =>
      issueComment(githubTracker(ctx, repoFromUrl((await loadConfig(ctx)).tracker.url)), { issue: issueOf(input), text: input.text, state: input.state }),
  },
  {
    name: 'plan_create',
    description: 'Write a product idea to idea.md in the next free plan folder .factory/plans/<n>. Returns planDir for factory:planner.',
    inputSchema: { type: 'object', properties: { idea: { type: 'string', minLength: 1 } }, required: ['idea'], additionalProperties: false },
    handler: (ctx, input) => planCreate(ctx, input),
  },
  {
    name: 'plan_feedback',
    description: 'Add the words of the operator as the next "## Feedback K" section to <planDir>/idea.md. Returns planDir and K.',
    inputSchema: {
      type: 'object',
      properties: { planDir: { type: 'string', minLength: 1 }, feedback: { type: 'string', minLength: 1 } },
      required: ['planDir', 'feedback'],
      additionalProperties: false,
    },
    handler: (ctx, input) => planFeedback(ctx, input),
  },
  issueTool('job_create', 'Start a job: set the intake label, create the worktree from origin/<base>, write job.md and issue.md.', async (ctx, t, n) => {
    const job = await jobCreate(ctx, t, n)
    return { job, jobDir: job.jobDir, worktree: job.worktree, files: ['job.md', 'issue.md'] }
  }),
  issueTool('job_sync', 'Refresh issue.md, rebuild a missing job folder from the marker comments, restore the worktree, take a newer spec comment.', async (ctx, t, n) => {
    const r = await jobSync(ctx, t, n)
    return { ...r, jobDir: r.job.jobDir, worktree: r.job.worktree }
  }),
  prTool(
    'review_start',
    'Start the review of a PR from someone else: check out its head detached in .factory/reviews/<pr>/worktree, write job.md (Mode pr-review, Route of a high-risk job) and issue.md. Returns jobDir, roundDir and the reviewers with their models. Builds, pushes and merges nothing. Only /factory:review calls it.',
    reviewStart,
  ),
  prTool(
    'review_post',
    'Post the routed reviews of /factory:review as one marker comment on the PR, then remove the review worktree and folder. Refuses while a routed review file is missing. Changes nothing on the branch.',
    reviewPost,
  ),
  numberTool('approve', 'Record the human approval of a job in state approved or needs-human. Takes the issue or the PR number. Changes no label. Only the human calls it.', approve),
  numberTool(
    'merge',
    'Merge the PR of an approved job: sync with the base branch, run the gate, approve, merge, set done, clean up. With the wiki as docs target, it sets docs and keeps the job files. Runs up to 600 s per gate step: only factory:merger calls it.',
    merge,
  ),
  {
    name: 'cleanup',
    description:
      'Remove the worktree, the merged branch and the job folder of a finished ticket. Keeps unsaved work and reports it. Without issue it sweeps every finished ticket.',
    inputSchema: { type: 'object', properties: { issue: { type: 'integer', minimum: 1 } }, additionalProperties: false },
    handler: async (ctx, input) => {
      if (input.issue === undefined) return boarded(ctx, t => sweep(ctx, t))
      const n = issueOf(input)
      const t = githubTracker(ctx, repoFromUrl((await loadConfig(ctx)).tracker.url))
      const ticket = await t.get(n)
      const state = stateOf(ticket.labels)
      if (ticket.state !== 'closed' && state !== 'done' && state !== 'rejected') {
        throw new FactoryError('not-finished', `#${n} is not finished`, 'Clean up a ticket only after it is done or rejected.')
      }
      return cleanupJob(ctx, t, n, state === 'rejected' ? 'rejected' : 'done')
    },
  },
  {
    name: 'job_advance',
    description:
      'Move a job to the next state: checks the job files, writes the issue comments, pushes and opens the PR (review), then sets the one status label. For review it reuses a passing gate-runner result at the same HEAD, else it runs the gate. With from, it refuses (state-moved) when the job is in another state.',
    inputSchema: {
      type: 'object',
      properties: { issue: { type: 'integer', minimum: 1 }, to: { type: 'string', enum: STATUS }, reason: { type: 'string' }, from: { type: 'string', enum: STATUS } },
      required: ['issue', 'to'],
      additionalProperties: false,
    },
    handler: async (ctx, input) => {
      const issue = issueOf(input)
      if (typeof input.to !== 'string' || !(STATUS as string[]).includes(input.to)) {
        throw new FactoryError('bad-input', `to must be one of ${STATUS.join(', ')}, got ${JSON.stringify(input.to)}`)
      }
      if (input.reason !== undefined && typeof input.reason !== 'string') {
        throw new FactoryError('bad-input', 'reason must be a string')
      }
      if (input.from !== undefined && (typeof input.from !== 'string' || !(STATUS as string[]).includes(input.from))) {
        throw new FactoryError('bad-input', `from must be one of ${STATUS.join(', ')}, got ${JSON.stringify(input.from)}`)
      }
      return boarded(ctx, t => jobAdvance(ctx, t, { issue, to: input.to as State, ...(input.reason === undefined ? {} : { reason: input.reason }), ...(input.from === undefined ? {} : { from: input.from as State }) }))
    },
  },
]

async function gateTool(ctx: Ctx, input: { issue?: unknown; round?: string }): Promise<unknown> {
  const round = input.round ?? 'setup'
  if (!/^(round-[1-9][0-9]*|fastlane|merge|setup)$/.test(round)) {
    throw new FactoryError('bad-round', `round "${round}" is not valid`, 'Use round-<n>, fastlane, merge or setup.')
  }
  if (input.issue === undefined) return runGate(ctx, { worktree: ctx.root, round })
  return gateJob(ctx, issueOf(input), round)
}

const DEFAULT_TIMEOUT_MS = 120000
const LOCKED = 75
const MAX_TIMEOUT_MS = 600000

// any: serve passes its untyped $ on. makeCtx uses only session.root, process.run, clock.sleep, fs and ui.
export async function makeCtx($: any): Promise<Ctx> {
  const root: string = await $.session.root()
  const raw: Ctx['run'] = (argv, opts) =>
    $.process.run(argv, {
      ...opts,
      timeoutMs: Math.min(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    })
  // Every gh and git call gets its token from the token source.
  const login = loginSource(raw)
  const run = withToken(raw, login)
  // One app source for each repo, so its installation token is kept for the process.
  const apps = new Map<string, ReturnType<typeof appSource>>()
  const app = (repo: string): ReturnType<typeof appSource> => {
    const s = apps.get(repo) ?? appSource(raw, repo, () => Date.now())
    apps.set(repo, s)
    return s
  }
  // $.fs has no append, no lock and no rename: the shell does them. Exit code 75 means: another process has the lock.
  const sh = async (script: string, args: string[], stdin?: string): Promise<boolean> => {
    const r = await run(['sh', '-c', script, 'sh', ...args], stdin === undefined ? undefined : { stdin })
    if (r.exitCode === LOCKED) return false
    if (r.exitCode !== 0) throw new Error(r.stderr.trim())
    return true
  }
  return {
    root,
    now: () => new Date(),
    sleep: ms => $.clock.sleep(ms),
    status: text => void Promise.resolve($.ui.status(text)).catch(() => undefined),
    // A failed toast does not stop the native notification.
    notify: async text => {
      try {
        $.ui.toast(text)
      } catch {}
      try {
        await $.ui.notify(text)
      } catch {}
    },
    run,
    // The factory writes (PR, comments, labels) use the app token. Without the app key or an installation, the gh login writes them.
    appRun: repo => withToken(raw, fallbackSource(app(repo), login)),
    appLogin: repo => app(repo).login(),
    fs: {
      read: p => $.fs.read(p),
      write: async (p, text) => {
        await $.fs.write(p, text)
        if (p === statusPath(root)) $.ui.invalidate('ui.render')
      },
      // shortcut: cat writes stdin in one call only up to its buffer size (64 KiB and more); upgrade when $.fs gets an append.
      // mkdir is atomic, so the lock folder has one owner. The trap frees it also when cat fails.
      append: (p, text, lock) => lock === undefined
        ? sh('mkdir -p "$(dirname "$1")" && cat >> "$1"', [p], text)
        : sh(`mkdir -p "$(dirname "$1")" || exit 1; mkdir "$2" 2>/dev/null || exit ${LOCKED}; trap 'rm -rf "$2"' EXIT; printf '%s %s\\n' "$PPID" "$3" > "$2/owner"; cat >> "$1"`, [p, lock.dir, lock.owner], text),
      lock: (dir, owner) => sh(`mkdir "$1" 2>/dev/null || exit ${LOCKED}; printf '%s %s\\n' "$PPID" "$2" > "$1/owner"`, [dir, owner]),
      unlock: async dir => void await sh('rm -rf "$1"', [dir]),
      rename: async (from, to) => void await sh('mv -f "$1" "$2"', [from, to]),
      exists: p => $.fs.exists(p),
      list: async p => (await $.fs.list(p)).map((e: { name: string }) => e.name),
    },
  }
}

// status writes its snapshot itself, from the data of its text. The others refresh it at most once in REFRESH_MS.
export const SNAPSHOT_TOOLS = ['job_create', 'job_advance', 'job_sync', 'merge', 'cleanup']

export type ToolOutcome = { result: string } | { isError: true; result: string }

export async function invoke(def: ToolDef, ctx: Ctx, input: unknown): Promise<ToolOutcome> {
  try {
    // Writes that a rate limit left pending go first, in their order. A failed replay never fails the tool.
    await replayPending(ctx).catch(() => undefined)
    const out = await def.handler(ctx, input)
    // Text results (status) go out as they are, not as a quoted JSON string.
    const result = typeof out === 'string' ? out : JSON.stringify(out, null, 2)
    // shortcut: no snapshot after a failed tool, upgrade when the view shows stale state after an error
    // A failed snapshot never fails the tool.
    if (SNAPSHOT_TOOLS.includes(def.name)) await refreshSnapshot(ctx).catch(() => undefined)
    return { result }
  } catch (err) {
    if (err instanceof FactoryError) {
      return { isError: true, result: `${err.code}: ${err.message}${err.fix === undefined ? '' : `\nFix: ${err.fix}`}` }
    }
    // A rethrown error skips the hook, so the engine returns an empty result.
    const message = err instanceof Error ? err.message : String(err)
    return { isError: true, result: `internal: ${def.name}: ${message}\nFix: Read the error. Fix the cause. Then call the tool again.` }
  }
}

// any: the tool.run event carries a different input type per tool, and tests call serve with a small fake $.
export const serve = async ($: any, e: any, next: any): Promise<any> => {
  const def = TOOLS.find(d => `mcp__factory__${d.name}` === e.tool)
  if (!def) return next(e)
  const { tool: _tool, ...input } = e
  return invoke(def, await makeCtx($), input)
}

// The answer when the engine drops a tool hook (budget overrun, worker end). The tool may have done its writes.
export function lateAnswer(name: string, failure: HookFailure): { isError: true; result: string } {
  const what = failure.kind === 'timeout' ? 'did not answer in time' : `failed (${failure.message ?? 'no message'})`
  return { isError: true, result: `tool-timeout: ${name} ${what}. It may still have run.\nFix: Call job_sync for the issue and read its state before you call ${name} again.` }
}

// A missing or unreadable status.json gives null.
async function readSnapshot($: EngineInterface): Promise<Snapshot | null> {
  const text = await $.fs.read(statusPath(await $.session.root())).catch(() => null)
  return typeof text === 'string' ? parseSnapshot(text) : null
}

export const register: Register = on => {
  // shortcut: the flag stays until the session ends, upgrade when an end event of the run exists.
  let running = false
  let pinned = false
  for (const command of ['factory:run', 'factory:feedback', 'factory:answer', 'factory:choose', 'factory:review']) {
    on('command.run', { command }, async (_$, e, next) => {
      running = true
      return next(e)
    })
  }
  on('session.start', async ($, e, next) => {
    for (const t of TOOLS) {
      await $.tool.register({ name: t.name, description: t.description, inputSchema: t.inputSchema, isDeferred: false })
    }
    await $.command.register({ name: 'factory-pane', description: 'Open the factory pane: slots, ready count, running jobs and the next step for you' })
    const snap = e.isInteractive ? await readSnapshot($) : null
    if (snap !== null) {
      // A pane that another plugin holds rejects the open. The session start must not fail on it.
      const opened = await $.ui.open({ id: PANE, title: paneTitle(snap), placement: 'widget' }).catch(() => ({ isPlaced: true as const }))
      if (!opened.isPlaced) {
        $.ui.status('Factory pane: run /factory-pane to open it.')
        pinned = true
      }
    }
    return next(e)
  })
  on('command.run', { command: 'factory-pane' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: paneTitle(await readSnapshot($)), placement: 'widget' })
    return opened.isPlaced ? {} : { text: opened.reason }
  })
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    if (pinned) {
      $.ui.status(undefined)
      pinned = false
    }
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const cell = (r: PaneRow) => {
      const copy = r.copy
      if (copy !== undefined) return h(Button, { key: 'copy', label: r.text, onPress: (press: UiPressArgument) => $.ui.copy({ text: copy, surface: press.surface }) })
      return r.href === undefined ? h(Text, { bold: r.bold }, r.text) : h(Link, { href: r.href, label: r.text })
    }
    const hasConfig = await $.fs.exists(configPath(await $.session.root()))
    // A Text drops its key, so a keyed Box holds each row.
    const rows = (e.props.placement === 'widget' ? widgetRows : paneRows)(await readSnapshot($), hasConfig).map(r => h(Box, { key: r.key }, cell(r)))
    return h(Box, { flexDirection: 'column' }, ...rows) as RenderElement
  })
  // Serve only at tool.run: it fires after the permission check, so tools like merge stay gated.
  // One hook per tool name: the engine counts such a hook as the tool body and gives it no budget.
  for (const t of TOOLS) {
    on('tool.run', { tool: `mcp__factory__${t.name}` }, ($, e, next) => serve($, e, next))
      .catch((_$, _e, next) => lateAnswer(t.name, next.error))
  }
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const deny = guardMain(e.agentId, running) ?? (await guardBash(e.agentId, e.command, () => $.agent.list()))
    return deny === null ? next(e) : { deny }
  })
}
