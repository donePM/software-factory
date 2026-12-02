import { expect, test } from 'claude-code/testing'
import { conflictLines, parseConflict, union } from '../lib/integrate.ts'

const ADDED = 'a\n<<<<<<< HEAD\nours\n||||||| base\n=======\ntheirs\n>>>>>>> origin/main\nz\n'
const CHANGED = 'a\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> origin/main\nz\n'

test('union keeps both sides of a conflict where both sides only add lines', () => {
  const parts = parseConflict(ADDED)
  expect(parts).not.toBeNull()
  expect(union(parts!)).toBe('a\nours\ntheirs\nz\n')
})

test('union refuses a conflict that changes base lines', () => {
  expect(union(parseConflict(CHANGED)!)).toBeNull()
})

test('conflictLines counts the lines of all sides', () => {
  expect(conflictLines(parseConflict(CHANGED)!)).toBe(3)
})

test('parseConflict refuses broken markers and a conflict without the base side', () => {
  expect(parseConflict('a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> x\n')).toBeNull()
  expect(parseConflict('a\n<<<<<<< HEAD\nours\n||||||| base\n')).toBeNull()
  expect(parseConflict('a\n>>>>>>> x\n')).toBeNull()
})

test('union refuses a file with no conflict hunk', () => {
  expect(union(parseConflict('a\nb\n')!)).toBeNull()
})
