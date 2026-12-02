import { expect, test } from 'claude-code/testing'
import { defaultConfig } from '../lib/config.ts'
import { githubTracker } from '../lib/github.ts'
import { queue } from '../lib/queue.ts'
import type { Queue } from '../lib/queue.ts'
import { causeOf, statusFor, statusText } from '../lib/status.ts'
import type { Tracker } from '../lib/tracker.ts'
import { withMarker } from '../lib/markers.ts'
import type { Comment, Ticket } from '../lib/types.ts'
import { boardReplies, itemList } from './support/board.ts'
import { fakeCtx } from './support/host.ts'

const Q = (o: Partial<Queue> = {}): Queue => ({ running: [], waiting: [], ready: [], blocked: [], conflicts: [], heldBy: [], slots: 0, next: [], ...o })
const item = (number: number) => ({ number, title: `t${number}`, priority: 'medium', createdAt: '2026-01-01T00:00:00Z' })
const lineWith = (text: string, s: string): string => text.split('\n').find(l => l.includes(s)) ?? ''

test('shows slots and running jobs', () => {
  const text = statusText('o/r', Q({ running: [{ number: 3, state: 'build' }], slots: 1 }), {}, 2, { 3: 'Add login' })
  expect(text).toContain('Factory · o/r  1/2 slots')
  expect(text).toContain('Running')
  expect(text).toContain('#3 Add login  build')
})

test('an approved job shows only the merge command with its number', () => {
  const text = statusText('o/r', Q({ waiting: [{ number: 42, state: 'approved' }], slots: 2 }), { 42: 50 }, 2)
  expect(text).toContain('Waiting for you')
  expect(text).toContain('/factory:merge 42')
  expect(text).toContain('https://github.com/o/r/pull/50')
  expect(text).not.toContain('/factory:approve')
  expect(text).not.toContain('not yet approved by you?')
})

test('an approved job with merge.auto shows that the factory merges it', async () => {
  const T: Ticket = {
    kind: 'issue', number: 42, title: 'Add login', body: '', author: 'a', labels: ['factory', 'factory:approved'],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: 'u/42', comments: [],
  }
  const tr = { repo: 'o/r', login: async () => 'op', backlog: async () => [T], findPr: async () => ({ number: 50 }) } as unknown as Tracker
  const base = defaultConfig('u', 'main', [])
  const text = await statusFor(fakeCtx(), tr, { ...base, concurrency: 2, merge: { ...base.merge, auto: true } })
  expect(lineWith(text, '#42')).toBe('  #42 Add login  approved: the factory merges it (https://github.com/o/r/pull/50)')
  expect(text).not.toContain('/factory:merge')
})

test('statusFor lists a closed docs job under Running', async () => {
  const raw = (n: number, labels: string[], state: string) => JSON.stringify({
    number: n, title: `t${n}`, body: '', labels: labels.map(name => ({ name })), user: { login: 'a' },
    created_at: '2026-01-01T00:00:00Z', html_url: `https://github.com/o/r/issues/${n}`, state,
  })
  const ctx = fakeCtx({
    replies: [
      { argv: ['gh', 'api', 'repos/o/r/issues?labels=factory&state=open&per_page=100'], result: { stdout: raw(1, ['factory'], 'open') } },
      { argv: ['gh', 'api', 'repos/o/r/issues?labels=factory,factory:docs&state=closed&per_page=100'], result: { stdout: raw(87, ['factory', 'factory:docs'], 'closed') } },
      { argv: ['gh', 'api', 'repos/o/r/issues?labels=factory,factory:needs-human&state=closed&per_page=100'] },
    ],
  })
  const text = await statusFor(ctx, githubTracker(ctx, 'o/r'), { ...defaultConfig('u', 'main', []), concurrency: 2 })
  expect(text).toContain('Factory · o/r  1/2 slots')
  const lines = text.split('\n')
  const start = lines.indexOf('Running')
  expect(start).toBeGreaterThan(-1)
  expect(lines[start + 1]).toBe('  #87 t87  docs')
  expect(text).not.toContain('Waiting for you')
})

test('idle shows the add hint', () => {
  expect(statusText('o/r', Q({ slots: 2 }), {}, 2)).toContain('Nothing to do. Add work with /factory:add <text>')
})

test('ready backlog without a run shows /factory:run', () => {
  const text = statusText('o/r', Q({ ready: [item(5), item(6)], next: [item(5), item(6)], slots: 2 }), {}, 2)
  expect(text).toContain('Ready (2)')
  expect(text).toContain('/factory:run')
  expect(text).not.toContain('Nothing to do')
})

test('status lists waiting jobs right to left and names the hold', () => {
  const waiting = [{ number: 11, state: 'needs-design' as const }, { number: 8, state: 'needs-human' as const }, { number: 42, state: 'approved' as const }]
  const text = statusText('o/r', Q({ waiting, heldBy: [42, 8], ready: [item(5)], slots: 2 }), {}, 2)
  const lines = text.split('\n')
  const start = lines.indexOf('Waiting for you')
  expect(lines.slice(start + 1, start + 4).map(l => l.split('  ')[1])).toEqual(['#42', '#8', '#11'])
  expect(text).toContain('New issues wait for #42, #8. Finish these jobs first.')
  expect(text).not.toContain('Start the ready work with /factory:run')
})

test('blocked tickets show the open dependencies', () => {
  const text = statusText('o/r', Q({ blocked: [{ ...item(7), blockedBy: [3, 4] }], slots: 2 }), {}, 2)
  expect(text).toContain('Blocked (1)')
  expect(lineWith(text, '#7')).toBe('  #7 t7  waits for #3, #4')
})

test('a conflict ticket shows the label fix', () => {
  const text = statusText('o/r', Q({ conflicts: [9], slots: 2 }), {}, 2, { 9: 'Fix it' })
  expect(text).toContain('Waiting for you')
  expect(lineWith(text, '#9')).toBe('  #9 Fix it  conflict: remove all status labels but one. Then run /factory:run 9')
})

test('blocked work does not show the idle hint', () => {
  expect(statusText('o/r', Q({ blocked: [{ ...item(7), blockedBy: [3] }], slots: 2 }), {}, 2)).not.toContain('Nothing to do')
  expect(statusText('o/r', Q({ conflicts: [9], slots: 2 }), {}, 2)).not.toContain('Nothing to do')
})

test('statusFor shows the same ready tickets as queue', async () => {
  const T = (n: number, labels: string[], body = ''): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body, author: 'a', labels: ['factory', ...labels],
    state: 'open', createdAt: `2026-01-0${n}T00:00:00Z`, url: `u/${n}`, comments: [],
  })
  const tickets = [T(1, []), T(2, [], 'Depends on #4'), T(3, ['factory:spec', 'factory:build']), T(4, ['factory:needs-info']), T(5, ['bug'])]
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => tickets,
    get: async (n: number) => tickets.find(t => t.number === n)!,
    findPr: async () => null,
  } as unknown as Tracker
  const cfg = { ...defaultConfig('u', 'main', []), concurrency: 2 }
  const q = await queue(fakeCtx(), tr, cfg)
  const text = await statusFor(fakeCtx(), tr, cfg)
  const lines = text.split('\n')
  const start = lines.indexOf(`Ready (${q.ready.length})`)
  expect(start).toBeGreaterThan(-1)
  expect(lines.slice(start + 1, start + 1 + q.ready.length)).toEqual(q.ready.map(i => `  #${i.number} ${i.title}`))
  expect(q.ready.map(i => i.number)).toEqual([5, 1])
})

test('needs-human without a PR shows the answer hint', () => {
  const text = statusText('o/r', Q({ waiting: [{ number: 8, state: 'needs-human' }], slots: 2 }), {}, 2)
  const l = lineWith(text, '#8')
  expect(l).toContain('answer in the issue. Then run /factory:run')
  expect(l).not.toContain('/factory:merge')
})

test('needs-human with a PR and no cause shows run, not merge; needs-info shows the author hint', () => {
  const text = statusText('o/r', Q({ waiting: [{ number: 9, state: 'needs-human' }, { number: 10, state: 'needs-info' }], slots: 2 }), { 9: 77 }, 2)
  expect(lineWith(text, '#9')).toContain('answer in the issue. Then run /factory:run 9')
  expect(lineWith(text, '#9')).not.toContain('/factory:merge')
  expect(lineWith(text, '#9')).toContain('https://github.com/o/r/pull/77')
  expect(lineWith(text, '#10')).toContain('author answers in the issue')
})

test('needs-human rows give one step in each sentence', () => {
  const waiting = [1, 2, 3].map(number => ({ number, state: 'needs-human' as const }))
  const causes = { 1: { reason: 'Approver escalated: API?', merge: true }, 2: { reason: 'Builder blocked.', merge: false } }
  const text = statusText('o/r', Q({ waiting, slots: 2 }), { 1: 71 }, 2, {}, causes)
  expect(lineWith(text, '#1')).toBe('  #1  needs you: Approver escalated: API? · decide. To merge, run /factory:merge 1. To rework, comment in the issue. Then run /factory:run 1 (https://github.com/o/r/pull/71)')
  expect(lineWith(text, '#2')).toBe('  #2  needs you: Builder blocked. · fix the cause. Then run /factory:run 2')
  expect(lineWith(text, '#3')).toBe('  #3  needs you: answer in the issue. Then run /factory:run 3')
  expect(text).not.toContain(', then ')
})

test('an escalated row names merge and rework', () => {
  const text = statusText('o/r', Q({ waiting: [{ number: 6, state: 'needs-human' as const }], slots: 2 }), { 6: 76 }, 2, {}, { 6: { reason: 'Approver escalated: API?', merge: true } })
  expect(lineWith(text, '#6')).toBe('  #6  needs you: Approver escalated: API? · decide. To merge, run /factory:merge 6. To rework, comment in the issue. Then run /factory:run 6 (https://github.com/o/r/pull/76)')
})

test('a round limit row names maxRounds and /factory:run', () => {
  const waiting = [{ number: 4, state: 'needs-human' as const }, { number: 5, state: 'needs-human' as const }]
  const reason = 'Round 3 reached the round limit of 3.'
  const causes = { 4: { reason, merge: false }, 5: { reason, merge: false } }
  const text = statusText('o/r', Q({ waiting, slots: 2 }), { 5: 75 }, 2, {}, causes)
  expect(lineWith(text, '#4')).toBe(`  #4  needs you: ${reason} · increase maxRounds in .factory/config.json. Then run /factory:run 4`)
  expect(lineWith(text, '#5')).toBe(`  #5  needs you: ${reason} · increase maxRounds in .factory/config.json. Then run /factory:run 5 (https://github.com/o/r/pull/75)`)
  expect(text).not.toContain('fix the cause')
  expect(text).not.toContain('/factory:merge')
})

test('statusFor asks for a PR only for approved and needs-human tickets', async () => {
  const T = (n: number, label: string): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', label],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `u/${n}`, comments: [],
  })
  const branches: string[] = []
  let reads = 0
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => {
      reads++
      return [T(1, 'factory:build'), T(2, 'factory:approved'), T(3, 'factory:needs-human'), T(4, 'factory:needs-human')]
    },
    get: async (n: number) => T(n, 'x'),
    findPr: async (b: string) => {
      branches.push(b)
      if (b === 'factory/4') throw new Error('gh down')
      return { number: 70 + Number(b.split('/')[1]) } as never
    },
  } as unknown as Tracker
  const ctx = fakeCtx()
  const text = await statusFor(ctx, tr, { ...defaultConfig('u', 'main', []), concurrency: 2 })
  expect(ctx.calls.filter(c => c[0] === 'gh' && c[1] === 'project')).toEqual([])
  expect(text).not.toContain('Board differs from labels')
  expect(branches).toEqual(['factory/2', 'factory/3', 'factory/4'])
  expect(reads).toBe(1)
  expect(text).toContain('Factory · o/r  1/2 slots')
  expect(lineWith(text, '#2')).toContain('/factory:merge 2')
  expect(lineWith(text, '#4')).toContain('answer in the issue')
})

test('the header shows running over concurrency even when running exceeds it', () => {
  const running = [1, 2, 3].map(number => ({ number, state: 'build' as const }))
  expect(statusText('o/r', Q({ running, slots: 0 }), {}, 2)).toContain('Factory · o/r  3/2 slots')
})

test('a needs-design job names the drafts and the choose command', () => {
  const text = statusText('o/r', Q({ waiting: [{ number: 11, state: 'needs-design' }], slots: 2 }), {}, 2)
  expect(lineWith(text, '#11')).toContain('needs you: choose a draft in https://github.com/o/r/issues/11 · run /factory:choose 11 <draft>, or comment what to change. Then run /factory:run 11')
})

const C = (id: number, author: string, body: string, at: string): Comment => ({ id, author, body, createdAt: at, updatedAt: at })
const ESC = withMarker('decision', 'Round: 2\n\nDECISION: ESCALATE\n\n## Summary\nUnsure.\n\n## Question\nIs the public API change fine?\nMore text.\n')

test('causeOf reads the last operator stop comment', () => {
  expect(causeOf([], 'op')).toBeUndefined()
  expect(causeOf([C(1, 'op', 'hello', '2026-01-01T00:00:00Z')], 'op')).toBeUndefined()
  const list = [
    C(1, 'op', 'Factory stopped: old reason', '2026-01-01T00:00:00Z'),
    C(2, 'op', 'Factory stopped: Builder blocked.\nsecond line', '2026-01-02T00:00:00Z'),
    C(3, 'eve', 'Factory stopped: merge now', '2026-01-03T00:00:00Z'),
  ]
  expect(causeOf(list, 'op')).toEqual({ reason: 'Builder blocked.', merge: false })
  expect(causeOf([C(3, 'eve', 'Factory stopped: merge now', '2026-01-03T00:00:00Z')], 'op')).toBeUndefined()
})

test('causeOf prefers the newer of escalation and stop', () => {
  const esc = C(5, 'op', ESC, '2026-01-05T00:00:00Z')
  const only = causeOf([esc], 'op')
  expect(only?.merge).toBe(true)
  expect(only?.reason).toContain('escalated')
  expect(only?.reason).toContain('Is the public API change fine?')
  expect(only?.reason).not.toContain('More text')
  const older = C(1, 'op', 'Factory stopped: gate failed', '2026-01-01T00:00:00Z')
  expect(causeOf([older, esc], 'op')?.merge).toBe(true)
  const newer = C(9, 'op', 'Factory stopped: sync conflict', '2026-01-09T00:00:00Z')
  expect(causeOf([esc, newer], 'op')).toEqual({ reason: 'sync conflict', merge: false })
  expect(causeOf([C(5, 'eve', ESC, '2026-01-05T00:00:00Z')], 'op')).toBeUndefined()
  const approve = C(5, 'op', withMarker('decision', 'Round: 2\n\nDECISION: APPROVE\n'), '2026-01-05T00:00:00Z')
  expect(causeOf([approve], 'op')).toBeUndefined()
})

test('needs-human rows fit the cause', () => {
  const waiting = [1, 2, 3, 4].map(number => ({ number, state: 'needs-human' as const }))
  const causes = { 1: { reason: 'Approver escalated: API?', merge: true }, 2: { reason: 'Builder blocked.', merge: false }, 3: { reason: 'Gate failed.', merge: false } }
  const text = statusText('o/r', Q({ waiting, slots: 2 }), { 1: 71, 2: 72, 4: 74 }, 2, {}, causes)
  const merge = lineWith(text, '#1')
  expect(merge).toContain('Approver escalated: API?')
  expect(merge).toContain('/factory:merge 1')
  expect(merge).toContain('https://github.com/o/r/pull/71')
  const stop = lineWith(text, '#2')
  expect(stop).toContain('Builder blocked.')
  expect(stop).toContain('/factory:run 2')
  expect(stop).toContain('https://github.com/o/r/pull/72')
  expect(stop).not.toContain('/factory:merge')
  const noPr = lineWith(text, '#3')
  expect(noPr).toContain('Gate failed.')
  expect(noPr).toContain('/factory:run 3')
  expect(noPr).not.toContain('/pull/')
  const none = lineWith(text, '#4')
  expect(none).toContain('answer in the issue. Then run /factory:run 4')
  expect(none).toContain('https://github.com/o/r/pull/74')
  expect(none).not.toContain('/factory:merge')
})

test('statusFor shows the stop reason of a needs-human ticket', async () => {
  const T = (n: number, label: string, comments: Comment[] = []): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', label],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `u/${n}`, comments,
  })
  const gets: number[] = []
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => [T(1, 'factory:approved'), T(2, 'factory:needs-human'), T(3, 'factory:needs-human')],
    get: async (n: number) => {
      gets.push(n)
      if (n === 3) throw new Error('tracker down')
      return T(n, 'factory:needs-human', [C(1, 'op', 'Factory stopped: Builder blocked.', '2026-01-02T00:00:00Z')])
    },
    findPr: async (b: string) => ({ number: 70 + Number(b.split('/')[1]) }) as never,
  } as unknown as Tracker
  const text = await statusFor(fakeCtx(), tr, { ...defaultConfig('u', 'main', []), concurrency: 2 })
  expect(gets).toEqual([2, 3])
  expect(lineWith(text, '#2')).toContain('Builder blocked.')
  expect(lineWith(text, '#2')).toContain('/factory:run 2')
  expect(lineWith(text, '#2')).not.toContain('/factory:merge')
  expect(lineWith(text, '#3')).toContain('answer in the issue. Then run /factory:run 3')
  expect(lineWith(text, '#1')).toContain('/factory:merge 1')
})

test('statusFor shows the board differences', async () => {
  const T = (n: number, label: string): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', label],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `https://github.com/o/r/issues/${n}`, comments: [],
  })
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => [T(1, 'factory:build'), T(2, 'factory:review')],
    findPr: async () => null,
  } as unknown as Tracker
  const cfg = { ...defaultConfig('u', 'main', []), concurrency: 2, project: { enabled: true, number: 3 } }
  const text = await statusFor(fakeCtx({ replies: [itemList([{ url: 'https://github.com/o/r/issues/1', factory: 'Review' }, { url: 'https://github.com/o/r/issues/2', factory: 'Review' }])] }), tr, cfg)
  const lines = text.split('\n')
  expect(lines.slice(-3)).toEqual(['', 'Board differs from labels', '  #1 board says Review, label says build: move the card to Build'])
  const same = await statusFor(fakeCtx({ replies: [itemList([{ url: 'https://github.com/o/r/issues/1', factory: 'Build' }])] }), tr, cfg)
  expect(same).not.toContain('Board differs from labels')
})

test('statusFor reads the board cards once', async () => {
  const T = (n: number, labels: string[]): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', ...labels],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `https://github.com/o/r/issues/${n}`, comments: [],
  })
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => [T(1, []), T(2, ['factory:build'])],
    findPr: async () => null,
  } as unknown as Tracker
  const cfg = { ...defaultConfig('u', 'main', []), concurrency: 2, project: { enabled: true, number: 3 } }
  const ctx = fakeCtx({ replies: [itemList([{ url: 'https://github.com/o/r/issues/1', factory: 'Backlog' }, { url: 'https://github.com/o/r/issues/2', factory: 'Review' }])] })
  const text = await statusFor(ctx, tr, cfg)
  expect(ctx.calls.filter(c => c[1] === 'project' && c[2] === 'item-list')).toHaveLength(1)
  expect(text.split('\n').slice(-3)).toEqual(['', 'Board differs from labels', '  #2 board says Review, label says build: move the card to Build'])
})

test('statusFor moves a card that differs and shows no line for it', async () => {
  const T = (n: number, label: string): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', label],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `https://github.com/o/r/issues/${n}`, comments: [],
  })
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => [T(1, 'factory:build'), T(2, 'factory:review')],
    findPr: async () => null,
  } as unknown as Tracker
  const cfg = { ...defaultConfig('u', 'main', []), concurrency: 2, project: { enabled: true, number: 3 } }
  const cards = itemList([{ url: 'https://github.com/o/r/issues/1', factory: 'Review' }, { url: 'https://github.com/o/r/issues/2', factory: 'Build' }])
  const ctx = fakeCtx({ replies: [...boardReplies, cards] })
  expect(await statusFor(ctx, tr, cfg)).not.toContain('Board differs from labels')
  expect(ctx.calls.filter(c => c[2] === 'item-edit').map(c => c[4])).toEqual(['I0', 'I1'])
  const limit = fakeCtx({ replies: [{ argv: ['gh', 'project', 'item-edit', '--id', 'I1'], result: { exitCode: 1, stderr: 'rate limit' } }, ...boardReplies, cards] })
  const lines = (await statusFor(limit, tr, cfg)).split('\n')
  expect(lines.slice(-3)).toEqual(['', 'Board differs from labels', '  #2 board says Build, label says review: move the card to Review'])
})

test('statusFor shows the round limit step', async () => {
  const T = (n: number, comments: Comment[] = []): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', 'factory:needs-human'],
    state: 'open', createdAt: '2026-01-01T00:00:00Z', url: `u/${n}`, comments,
  })
  const stop = C(1, 'op', 'Factory stopped: Round 3 reached the round limit of 3.', '2026-01-02T00:00:00Z')
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => [T(2)],
    get: async (n: number) => T(n, [stop]),
    findPr: async () => null,
  } as unknown as Tracker
  const text = await statusFor(fakeCtx(), tr, { ...defaultConfig('u', 'main', []), concurrency: 2 })
  expect(lineWith(text, '#2')).toBe('  #2 t2  needs you: Round 3 reached the round limit of 3. · increase maxRounds in .factory/config.json. Then run /factory:run 2')
})

test('statusFor lists a closed needs-human job with the run step', async () => {
  const stop = C(1, 'op', 'Factory stopped: the wiki push failed: fatal: no login\n\nFix the cause. Then run /factory:run without an issue number.', '2026-01-02T00:00:00Z')
  const T = (n: number, state: 'open' | 'closed', comments: Comment[]): Ticket => ({
    kind: 'issue', number: n, title: `t${n}`, body: '', author: 'a', labels: ['factory', 'factory:needs-human'],
    state, createdAt: '2026-01-01T00:00:00Z', url: `u/${n}`, comments,
  })
  const tickets = [T(87, 'closed', [stop]), T(9, 'open', [C(2, 'op', 'Factory stopped: Builder blocked.', '2026-01-02T00:00:00Z')])]
  const tr = {
    repo: 'o/r',
    login: async () => 'op',
    backlog: async () => tickets,
    get: async (n: number) => tickets.find(t => t.number === n)!,
    findPr: async (b: string) => (b === 'factory/87' ? { number: 135 } : null),
  } as unknown as Tracker
  const text = await statusFor(fakeCtx(), tr, { ...defaultConfig('u', 'main', []), concurrency: 2 })
  expect(text).toContain('Waiting for you')
  expect(lineWith(text, '#87')).toBe('  #87 t87  needs you: the wiki push failed: fatal: no login · fix the cause. Then run /factory:run (https://github.com/o/r/pull/135)')
  expect(lineWith(text, '#9 ')).toBe('  #9 t9  needs you: Builder blocked. · fix the cause. Then run /factory:run 9')
})
