import { expect, test } from 'claude-code/testing'
import { dependabotFastlane, renderIssue, updateOf } from '../lib/issue-file.ts'
import type { PrInfo, Ticket } from '../lib/types.ts'

const pr = (title: string, author = 'dependabot[bot]'): Ticket => ({
  kind: 'pr', number: 9, title, body: 'Bumps x.', author, labels: [], state: 'open',
  createdAt: '2026-01-01T00:00:00Z', url: 'https://x/9', comments: [],
})
const info = (author: string, ci: PrInfo['ci'] = 'success'): PrInfo =>
  ({ author, fork: true, headRef: 'dependabot/npm/x', headSha: 'a'.repeat(40), ci, diff: '+x' })

test('updateOf reads the semver step from a Dependabot title', () => {
  expect(updateOf('Bump lodash from 4.17.20 to 4.17.21')).toBe('patch')
  expect(updateOf('chore(deps): bump lodash from 4.17.21 to 4.18.0')).toBe('minor')
  expect(updateOf('build(deps-dev): bump vite from v5.4.1 to v6.0.0')).toBe('major')
  expect(updateOf('chore(deps): bump actions/checkout from 4 to 5')).toBe('major')
  // Below 1.0.0 a minor step can break: it counts as major.
  expect(updateOf('Bump tiny from 0.3.1 to 0.4.0')).toBe('major')
  expect(updateOf('Bump tiny from 0.3.1 to 0.3.2')).toBe('patch')
  expect(updateOf('Bump the npm group with 3 updates')).toBe('unknown')
  expect(updateOf('Bump x from 1.2.3 to 1.2.3')).toBe('unknown')
})

test('renderIssue writes the update line only for a Dependabot PR', () => {
  const bot = renderIssue(pr('Bump lodash from 4.17.21 to 4.18.0'), 'op', { info: info('dependabot[bot]'), run: 'yes (trusted bot)' })
  expect(bot).toContain('- CI: success\n- Update: minor (dependabot)\n')
  const person = renderIssue(pr('Bump lodash from 4.17.21 to 4.18.0', 'eve'), 'op', { info: info('eve'), run: 'yes' })
  expect(person).not.toContain('- Update:')
})

test('dependabotFastlane is true only for a patch or minor update with green CI', () => {
  const issue = (title: string, ci: PrInfo['ci'] = 'success', author = 'dependabot[bot]'): string =>
    renderIssue(pr(title, author), 'op', { info: info(author, ci), run: 'yes (trusted bot)' })
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 1.0.1'))).toBe(true)
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 1.1.0'))).toBe(true)
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 2.0.0'))).toBe(false)
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 1.0.1', 'failure'))).toBe(false)
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 1.0.1', 'pending'))).toBe(false)
  expect(dependabotFastlane(issue('Bump a from 1.0.0 to 1.0.1', 'success', 'eve'))).toBe(false)
  // A quoted body line cannot fake the PR lines.
  expect(dependabotFastlane('# Issue #9: x\n\n> - Author: dependabot[bot]\n> - CI: success\n> - Update: patch (dependabot)\n')).toBe(false)
})
