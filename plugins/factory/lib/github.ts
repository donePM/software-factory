import { FactoryError, must } from './exec.ts'
import { isTicket, statusLabel, stateOf } from './labels.ts'
import type { Label } from './labels.ts'
import { findMarked, withMarker } from './markers.ts'
import type { StandardCheck, Tracker } from './tracker.ts'
import { assertTransition } from './transitions.ts'
import type { Comment, Ctx, PrInfo, PrState, State, Ticket } from './types.ts'

export function repoFromUrl(url: string): string {
  const m = /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())
  if (!m) throw new FactoryError('bad-remote', `not a GitHub URL: ${url}`)
  return m[1]!
}

// Issues and PRs go through REST: one `gh issue` or `gh pr` command makes several GraphQL requests, one REST call is one request.
type RawFields = { issue_field_values?: { value?: unknown; single_select_option?: { name?: string } | null }[] | null }
type RawIssue = RawFields & {
  number: number; title: string; body: string | null; labels: { name: string }[]; user: { login: string }
  created_at: string; html_url: string; state: string; pull_request?: unknown; assignees?: { login: string }[] | null; state_reason?: string | null; closed_at?: string | null
}
type RawComment = { id: number; user: { login: string }; body: string; created_at: string; updated_at: string }
type RawPr = {
  number: number; state: string; draft: boolean; title: string; body: string | null; user: { login: string }; node_id: string
  head: { ref: string; sha: string; repo?: { full_name: string } | null }; merged_at: string | null; merge_commit_sha: string | null; html_url: string
}
type RawRun = { status: string; conclusion: string | null }
const PASSED = ['success', 'neutral', 'skipped']
// shortcut: only check runs, no legacy commit statuses, upgrade when a repo reports CI only as a commit status.
const ciOf = (runs: RawRun[]): PrInfo['ci'] =>
  runs.length === 0 ? 'none'
    : runs.some(r => r.status !== 'completed') ? 'pending'
      : runs.every(r => PASSED.includes(r.conclusion ?? '')) ? 'success' : 'failure'
type RawReview = { state: string; commit_id: string }
type Raw = Record<string, unknown>
type RawLabel = { name: string; color: string; description: string | null }

export const PRIORITIES: readonly string[] = ['Urgent', 'High', 'Medium', 'Low']
// shortcut: no field id check, upgrade when another single select field uses the same option names.
const priorityOf = (f: RawFields): string | undefined =>
  (f.issue_field_values ?? [])
    .map(v => v.single_select_option?.name ?? (typeof v.value === 'string' ? v.value : undefined))
    .find((n): n is string => n !== undefined && PRIORITIES.includes(n))

// `--jq '.[]'` makes gh print one compact JSON object per line.
const parseLines = <T>(text: string): T[] =>
  text.split('\n').filter(l => l.trim() !== '').map(l => JSON.parse(l) as T)

const toTicket = (r: RawIssue, comments: Comment[]): Ticket => {
  const t: Ticket = {
    kind: r.pull_request === undefined || r.pull_request === null ? 'issue' : 'pr', number: r.number, title: r.title,
    body: r.body ?? '', author: r.user.login, labels: r.labels.map(l => l.name), state: r.state === 'closed' ? 'closed' : 'open',
    createdAt: r.created_at, url: r.html_url, comments,
  }
  const p = priorityOf(r)
  if (p !== undefined) t.priority = p
  if (typeof r.state_reason === 'string') t.stateReason = r.state_reason
  return t
}
const toComment = (c: RawComment): Comment => ({
  id: c.id, author: c.user.login, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at,
})
// An open PR has a test merge commit in merge_commit_sha: only a merged PR has a merge commit.
const toPr = (r: RawPr): PrState => {
  const merged = r.merged_at !== null
  return {
    number: r.number, state: merged ? 'MERGED' : r.state === 'open' ? 'OPEN' : 'CLOSED', isDraft: r.draft, title: r.title,
    body: r.body ?? '', author: r.user.login, headRefName: r.head.ref, headRefOid: r.head.sha, mergeCommit: merged ? r.merge_commit_sha : null,
  }
}
const READY = 'query=mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }'

const STANDARD: Record<string, string | boolean> = {
  allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false,
  merge_commit_title: 'PR_TITLE', merge_commit_message: 'PR_BODY', delete_branch_on_merge: true, has_issues: true,
}

const RULESET = 'factory-base-protection'
type RawRuleset = { id: number; name: string; enforcement?: string; conditions?: { ref_name?: { include?: string[] } }; rules?: { type: string }[] }
const rulesetOf = (r: RawRuleset): string =>
  [r.enforcement ?? '(none)', (r.conditions?.ref_name?.include ?? []).join(','), (r.rules ?? []).map(x => x.type).sort().join(',')].join(' ')

// Labels read or written less than this long ago are still the labels of the issue.
const REUSE_MS = 60_000

export function githubTracker(ctx: Ctx, repo: string): Tracker {
  let cachedLogin: string | undefined
  let cachedBot: string | undefined
  // From the last read or write of this tracker. Only the factory login writes its marker comments and its assignment.
  const comments = new Map<number, Comment[]>()
  const assignees = new Map<number, string[]>()
  // The labels of the last read or label write, with its time in ms.
  const labelsSeen = new Map<number, { labels: string[]; at: number }>()
  const seeLabels = (n: number, labels: string[]): void => { labelsSeen.set(n, { labels, at: ctx.now().getTime() }) }
  const gh = (argv: string[], stdin?: string): Promise<string> =>
    must(ctx, ['gh', ...argv], stdin === undefined ? undefined : { stdin })
  const json = async <T>(argv: string[], stdin?: string): Promise<T> => JSON.parse(await gh(argv, stdin)) as T
  const api = (method: string, path: string, body: unknown): Promise<string> =>
    gh(['api', '-X', method, `repos/${repo}/${path}`, '--input', '-'], JSON.stringify(body))
  // The factory writes its comments and labels as the app bot. Without the app key or an installation, the gh login writes them.
  // The gh login keeps the operator comments, the assignment (GitHub refuses a bot as assignee), the board, the approval, and the merge.
  // writer marks its writes in the delivery queue, so a pending write goes out again with the app token.
  const botCtx: Ctx = { ...ctx, run: ctx.appRun?.(repo) ?? ctx.run, writer: 'bot' }
  const botGh = (argv: string[], stdin: string): Promise<string> => must(botCtx, ['gh', ...argv], { stdin })
  const botApi = (method: string, path: string, body: unknown): Promise<string> =>
    botGh(['api', '-X', method, `repos/${repo}/${path}`, '--input', '-'], JSON.stringify(body))
  // The issue without its comments.
  const issue = async (n: number): Promise<RawIssue> => {
    const raw = await json<RawIssue>(['api', `repos/${repo}/issues/${n}`])
    assignees.set(n, (raw.assignees ?? []).map(a => a.login))
    seeLabels(n, raw.labels.map(l => l.name))
    return raw
  }
  // A gate can run for minutes between two transitions: labels older than REUSE_MS are read again.
  const labelsOf = async (n: number): Promise<string[]> => {
    const seen = labelsSeen.get(n)
    const age = seen === undefined ? NaN : ctx.now().getTime() - seen.at
    if (seen !== undefined && age >= 0 && age < REUSE_MS) return seen.labels
    return (await issue(n)).labels.map(l => l.name)
  }

  const bot = async (): Promise<string> => {
    cachedBot ??= await ctx.appLogin?.(repo) ?? await t.login()
    return cachedBot
  }

  const t: Tracker = {
    repo,
    async login() {
      cachedLogin ??= await gh(['api', 'user', '--jq', '.login'])
      return cachedLogin
    },
    bot,
    async backlog() {
      // The list has the Priority field too. It also has PRs: drop the PRs of the factory, keep a PR from someone else.
      // The merge closes the issue while the documenter runs, so closed docs jobs still take a slot.
      // shortcut: no dedupe by number, upgrade when an issue that closes between the calls shows up twice.
      const list = async (q: string): Promise<RawIssue[]> =>
        parseLines<RawIssue>(await gh(['api', `repos/${repo}/issues?${q}&per_page=100`, '--paginate', '--jq', '.[]']))
      // A failed wiki push leaves a closed issue in needs-human: status must show it.
      const rows = [
        ...await list('labels=factory&state=open'),
        ...await list('labels=factory,factory:docs&state=closed'),
        ...await list('labels=factory,factory:needs-human&state=closed'),
      ]
      return rows.map(r => toTicket(r, [])).filter(isTicket)
    },
    async doneSince(since) {
      // since filters on the update time: the close time decides.
      const rows = parseLines<RawIssue>(await gh(['api', `repos/${repo}/issues?labels=factory,factory:done&state=closed&since=${since.toISOString()}&per_page=100`, '--paginate', '--jq', '.[]']))
      return rows
        .filter(r => isTicket(toTicket(r, [])) && typeof r.closed_at === 'string' && Date.parse(r.closed_at) >= since.getTime())
        .map(r => ({ number: r.number, title: r.title }))
    },
    async get(n) {
      const raw = await issue(n)
      const list = parseLines<RawComment>(await gh(['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--jq', '.[]'])).map(toComment)
      comments.set(n, list)
      return toTicket(raw, list)
    },
    async setState(n, to, opts) {
      const labels = await labelsOf(n)
      const from = stateOf(labels)
      if (from === 'conflict') {
        const found = labels.filter(l => l.startsWith('factory:') && l !== 'factory:pr')
        await t.comment(n, `Factory stopped: this issue has more than one status label (${found.join(', ')}). Remove all status labels but one. Then ask the factory to continue.`)
        throw new FactoryError('label-conflict', `#${n} has several status labels: ${found.join(', ')}`, 'Remove all but one status label.')
      }
      assertTransition(from, to, opts)
      if (from === to) return from
      // One write sets the full list, so the issue never shows two status labels or none.
      const next = labels.filter(l => from === null || l !== statusLabel(from)).concat(statusLabel(to))
      await botApi('PUT', `issues/${n}/labels`, { labels: next })
      seeLabels(n, next)
      return from
    },
    async addLabel(n, label) {
      await botApi('POST', `issues/${n}/labels`, { labels: [label] })
      labelsSeen.delete(n)
    },
    async assign(n, on) {
      const me = await t.login()
      const now = assignees.get(n)
      if (now !== undefined && now.includes(me) === on) return
      await api(on ? 'POST' : 'DELETE', `issues/${n}/assignees`, { assignees: [me] })
      if (now !== undefined) assignees.set(n, on ? [...now, me] : now.filter(a => a !== me))
    },
    async upsertComment(n, name, body) {
      const me = await bot()
      const text = JSON.stringify({ body: withMarker(name, body) })
      const list = comments.get(n) ?? (await t.get(n)).comments
      // The bot edits only its own comment. Next to an old one of the operator it posts a new one: the readers take the newest.
      const found = findMarked(list, name, { bot: me, operator: await t.login() })
      const existing = found?.author === me ? found : undefined
      const c = toComment(JSON.parse(existing
        ? await botGh(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${existing.id}`, '--input', '-'], text)
        : await botGh(['api', '-X', 'POST', `repos/${repo}/issues/${n}/comments`, '--input', '-'], text)) as RawComment)
      comments.set(n, existing ? list.map(x => (x.id === c.id ? c : x)) : [...list, c])
      return c
    },
    async comment(n, body, opts) {
      await (opts?.operator ? api : botApi)('POST', `issues/${n}/comments`, { body })
    },
    async close(n, reason) {
      await botApi('PATCH', `issues/${n}`, { state: 'closed', state_reason: reason === 'done' ? 'completed' : 'not_planned' })
    },
    async createIssue(title, body, labels) {
      return Number(await gh(['api', '-X', 'POST', `repos/${repo}/issues`, '--input', '-', '--jq', '.number'], JSON.stringify({ title, body, labels })))
    },
    // The org field takes the option name. The option id gives a 422.
    // shortcut: one field lookup for each setPriority call, upgrade when a long issue list makes the extra calls slow.
    async setPriority(n, name) {
      const owner = repo.split('/')[0]!
      const fields = parseLines<{ id: number; name: string }>(await gh(['api', `orgs/${owner}/issue-fields`, '--paginate', '--jq', '.[]']))
      const field = fields.find(f => f.name === 'Priority')
      if (field === undefined) throw new FactoryError('no-priority-field', `the org ${owner} has no issue field "Priority"`)
      await api('POST', `issues/${n}/issue-field-values`, { issue_field_values: [{ field_id: field.id, value: name }] })
    },
    // shortcut: one search page of 50 hits, upgrade when the search limit hurts.
    async searchIssues(query) {
      const rows = parseLines<{ number: number; title: string; labels: { name: string }[] }>(await gh([
        'api', '-X', 'GET', 'search/issues', '-f', `q=repo:${repo} is:issue ${query}`, '-f', 'per_page=50', '--jq', '.items[]',
      ]))
      return rows.map(r => ({ number: r.number, title: r.title, labels: r.labels.map(l => l.name) }))
    },
    async findPr(branch) {
      const owner = repo.split('/')[0]!
      const rows = parseLines<RawPr>(await gh(['api', `repos/${repo}/pulls?head=${owner}:${branch}&state=all&per_page=100`, '--paginate', '--jq', '.[]']))
      // A reused branch can have old closed PRs: take the open one, else the newest. REST lists the newest first.
      const row = rows.find(r => r.state === 'open') ?? rows[0]
      return row ? toPr(row) : null
    },
    // shortcut: one page of the 100 last updated closed PRs, upgrade when a ticket merges more than 100 PRs before a sweep sees it.
    async mergedPrs() {
      const rows = parseLines<RawPr>(await gh(['api', `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`, '--jq', '.[]']))
      return rows.map(toPr).filter(p => p.state === 'MERGED')
    },
    async openPr(branch, base, title, body, labels) {
      // The app opens the PR, so the PR author is the bot and the operator can approve it.
      const input = JSON.stringify({ title, head: branch, base, body, draft: false })
      const r = JSON.parse(await botGh(['api', '-X', 'POST', `repos/${repo}/pulls`, '--input', '-'], input)) as RawPr
      if (labels.length > 0) await botApi('POST', `issues/${r.number}/labels`, { labels })
      return { number: r.number, url: r.html_url }
    },
    async prInfo(pr) {
      const raw = await json<RawPr>(['api', `repos/${repo}/pulls/${pr}`])
      const diff = await gh(['api', `repos/${repo}/pulls/${pr}`, '-H', 'Accept: application/vnd.github.diff'])
      const runs = parseLines<RawRun>(await gh(['api', `repos/${repo}/commits/${raw.head.sha}/check-runs?per_page=100`, '--jq', '.check_runs[] | {status, conclusion}']))
      // A deleted fork has no head repo.
      const fork = raw.head.repo?.full_name !== repo
      return { author: raw.user.login, fork, headRef: raw.head.ref, headSha: raw.head.sha, ci: ciOf(runs), diff }
    },
    async prState(pr) {
      return toPr(await json<RawPr>(['api', `repos/${repo}/pulls/${pr}`]))
    },
    // shortcut: REST cannot end a draft, so an old draft PR takes one GraphQL mutation; upgrade when REST can.
    async prReady(pr) {
      const r = await json<RawPr>(['api', `repos/${repo}/pulls/${pr}`])
      if (r.draft) await gh(['api', 'graphql', '-f', READY, '-f', `id=${r.node_id}`])
    },
    async prApproved(pr, sha) {
      const reviews = parseLines<RawReview>(await gh(['api', `repos/${repo}/pulls/${pr}/reviews?per_page=100`, '--paginate', '--jq', '.[]']))
      return reviews.some(r => r.state === 'APPROVED' && r.commit_id === sha)
    },
    async prComment(pr, body) {
      await botApi('POST', `issues/${pr}/comments`, { body })
    },
    async closePr(pr) {
      await botApi('PATCH', `pulls/${pr}`, { state: 'closed' })
    },
    async deleteBranch(branch) {
      try {
        await gh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`])
      } catch (e) {
        if (!(e instanceof FactoryError && /\(HTTP (404|422)\)/.test(e.message))) throw e
      }
    },
    async approvePr(pr, body) {
      await api('POST', `pulls/${pr}/reviews`, { event: 'APPROVE', body })
    },
    async merge(pr, subject, sha) {
      await api('PUT', `pulls/${pr}/merge`, { merge_method: 'merge', commit_title: subject, sha })
    },
    async ensureLabels(labels: Label[]) {
      // One read, then a write only for a missing or a changed label.
      const have = new Map(parseLines<RawLabel>(await gh(['api', `repos/${repo}/labels?per_page=100`, '--paginate', '--jq', '.[]'])).map(l => [l.name, l]))
      for (const l of labels) {
        const h = have.get(l.name)
        const want = { color: l.color, description: l.description }
        if (h === undefined) await api('POST', 'labels', { name: l.name, ...want })
        else if (h.color.toLowerCase() !== l.color.toLowerCase() || (h.description ?? '') !== l.description) {
          await api('PATCH', `labels/${encodeURIComponent(l.name)}`, want)
        }
      }
    },
    async applyStandard(apply, base) {
      const page = `https://github.com/${repo}/settings`
      // A read that the API refuses (no admin rights, a plan without the feature) gives (unknown): the check stays a gap with its fix.
      const get = async <T = Raw>(path: string): Promise<T | undefined> => {
        try { return JSON.parse(await gh(['api', `repos/${repo}/${path}`])) as T } catch { return undefined }
      }
      const put = (path: string, body?: unknown): Promise<string> =>
        body === undefined ? gh(['api', '-X', 'PUT', `repos/${repo}/${path}`]) : api('PUT', path, body)
      const read = async (): Promise<{ checks: StandardCheck[]; writes: Map<string, () => Promise<unknown>> }> => {
        const raw = await json<Raw>(['api', `repos/${repo}`])
        const checks: StandardCheck[] = Object.entries(STANDARD).map(([key, want]) => ({
          key, actual: raw[key] === undefined ? '(missing)' : String(raw[key]), expected: String(want), ok: raw[key] === want,
          fix: `Set ${key} to ${String(want)} in the repository settings.`,
        }))
        // A 204 means on, a 404 means off.
        const alerts = await ctx.run(['gh', 'api', `repos/${repo}/vulnerability-alerts`])
        const pvr = await get('private-vulnerability-reporting')
        const flow = await get('actions/permissions/workflow')
        const perms = await get('actions/permissions')
        // The factory finds its ruleset by name: a second setup updates it and creates no second one.
        const sets = await get<RawRuleset[]>('rulesets?includes_parents=false')
        const id = sets?.find(r => r.name === RULESET)?.id
        const own = id === undefined ? undefined : await get<RawRuleset>(`rulesets/${id}`)
        const ruleset = {
          name: RULESET, target: 'branch', enforcement: 'active',
          conditions: { ref_name: { include: [`refs/heads/${base}`], exclude: [] } }, rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }],
        }
        const rulesetActual = sets === undefined ? undefined : own === undefined ? (id === undefined ? '(missing)' : undefined) : rulesetOf(own)
        const security = (raw.security_and_analysis ?? {}) as Record<string, { status?: unknown } | undefined>
        const status = (name: string): unknown => security[name]?.status
        const scan = (name: string) => () =>
          gh(['api', '-X', 'PATCH', `repos/${repo}`, '--input', '-'], JSON.stringify({ security_and_analysis: { [name]: { status: 'enabled' } } }))
        const flowWrite = () => put('actions/permissions/workflow', { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true })
        // The order is the write order: Dependabot security updates need the alerts first.
        const extra: [string, unknown, unknown, string, () => Promise<unknown>][] = [
          ['secret_scanning', status('secret_scanning'), 'enabled', `Turn on secret scanning in ${page}/security_analysis.`, scan('secret_scanning')],
          ['secret_scanning_push_protection', status('secret_scanning_push_protection'), 'enabled', `Turn on push protection for secret scanning in ${page}/security_analysis.`, scan('secret_scanning_push_protection')],
          ['vulnerability_alerts', alerts.exitCode === 0 ? 'enabled' : /HTTP 404/.test(alerts.stderr) ? 'disabled' : undefined, 'enabled', `Turn on Dependabot alerts in ${page}/security_analysis.`, () => put('vulnerability-alerts')],
          ['dependabot_security_updates', status('dependabot_security_updates'), 'enabled', `Turn on Dependabot security updates in ${page}/security_analysis.`, () => put('automated-security-fixes')],
          ['private_vulnerability_reporting', pvr?.enabled, true, `Turn on private vulnerability reporting in ${page}/security_analysis.`, () => put('private-vulnerability-reporting')],
          ['default_workflow_permissions', flow?.default_workflow_permissions, 'read', `Set the workflow permissions to "Read repository contents and packages permissions" in ${page}/actions.`, flowWrite],
          ['can_approve_pull_request_reviews', flow?.can_approve_pull_request_reviews, true, `Turn on "Allow GitHub Actions to create and approve pull requests" in ${page}/actions.`, flowWrite],
          ['sha_pinning_required', perms?.sha_pinning_required, true, `Turn on "Require actions to be pinned to a full-length commit SHA" in ${page}/actions. If the page does not show it, your plan does not offer it yet.`, () => put('actions/permissions', { enabled: perms?.enabled !== false, sha_pinning_required: true })],
          ['base_ruleset', rulesetActual, rulesetOf({ id: 0, ...ruleset }), `Add a branch ruleset "${RULESET}" for ${base} that blocks force pushes and deletions in ${page}/rules.`, () => id === undefined ? api('POST', 'rulesets', ruleset) : api('PUT', `rulesets/${id}`, ruleset)],
        ]
        const writes = new Map<string, () => Promise<unknown>>()
        for (const [key, actual, want, fix, write] of extra) {
          checks.push({ key, actual: actual === undefined || actual === null ? '(unknown)' : String(actual), expected: String(want), ok: actual === want, fix })
          writes.set(key, write)
        }
        return { checks, writes }
      }
      const { checks, writes } = await read()
      const drift = checks.filter(c => !c.ok)
      if (!apply || drift.length === 0) return checks
      // The API rejects one merge commit field without the other.
      const keys = new Set(drift.map(c => c.key).filter(k => k in STANDARD))
      if (keys.has('merge_commit_title') || keys.has('merge_commit_message')) {
        keys.add('merge_commit_title').add('merge_commit_message')
      }
      if (keys.size > 0) {
        const patch = Object.fromEntries([...keys].map(k => [k, STANDARD[k]]))
        await gh(['api', '-X', 'PATCH', `repos/${repo}`, '--input', '-'], JSON.stringify(patch))
      }
      // Two checks can share one write: each write runs once. A refused write leaves its check a gap.
      const done = new Set<() => Promise<unknown>>()
      for (const c of drift) {
        const write = writes.get(c.key)
        if (write === undefined || done.has(write)) continue
        done.add(write)
        try { await write() } catch { /* the read again reports the gap */ }
      }
      return (await read()).checks
    },
  }
  return t
}
