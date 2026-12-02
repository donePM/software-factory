import { expect, test } from 'claude-code/testing'
import { findMarked } from '../lib/markers.ts'
import { renderIssue } from '../lib/issue-file.ts'
import { causeOf } from '../lib/status.ts'
import type { Comment, Ticket } from '../lib/types.ts'

const who = { bot: 'factory-a[bot]', operator: 'op' }
const C = (id: number, author: string, body: string, at = '2026-01-01T00:00:00Z'): Comment => ({ id, author, body, createdAt: at, updatedAt: at })

test('findMarked reads the marker comments of the bot and the old ones of the operator, the newest first', () => {
  const old = C(1, 'op', '<!-- factory:spec -->\nold')
  const now = C(2, 'factory-a[bot]', '<!-- factory:spec -->\nnew')
  const fake = C(3, 'alice', '<!-- factory:spec -->\nfake')
  expect(findMarked([old, fake], 'spec', who)).toBe(old)
  expect(findMarked([old, now, fake], 'spec', who)).toBe(now)
})

test('a stop comment of the bot is a cause, and only operator comments get the operator mark', () => {
  const stop = C(1, 'factory-a[bot]', 'Factory stopped: the gate failed.')
  expect(causeOf([stop], who)?.reason).toBe('the gate failed.')
  expect(causeOf([stop], 'op')).toBeUndefined()
  const t: Ticket = {
    kind: 'issue', number: 5, title: 'T', body: 'B', author: 'alice', labels: ['factory'], state: 'open',
    createdAt: '2026-01-01T00:00:00Z', url: 'u', comments: [stop, C(2, 'op', 'Take B.'), C(3, 'factory-a[bot]', '<!-- factory:round-1 -->\nsum')],
  }
  const text = renderIssue(t, who)
  expect(text).toContain('## Comment by factory-a[bot] at')
  expect(text).toContain('## Comment by op (operator) at')
  expect(text).toContain('## Round 1 summary at')
})
