import { expect, test } from 'vitest'
import type { Decision, ReviewItem } from '../../shared/api'
import { type Filter, NO_PROGRESS, type Progress, queueOf } from './queue'

const item = (hash: string, decision: Decision = 'unreviewed'): ReviewItem => ({
  hash,
  decision,
  name: hash,
  type: 'photo',
  capturedAt: 0,
  groupSize: 1,
  members: hash,
})
const names = (items: ReviewItem[], filter: Filter, progress: Partial<Progress>) => {
  const { done, waiting } = queueOf(items, filter, { ...NO_PROGRESS, ...progress })
  return { done: done.map(({ hash }) => hash).join(''), waiting: waiting.map(({ hash }) => hash).join('') }
}

test('has what matches the filter in the given order, and what was skipped at the end', () => {
  const items = [item('a'), item('b', 'staged'), item('c'), item('d'), item('e', 'discarded')]
  expect(names(items, 'unreviewed', {})).toEqual({ done: '', waiting: 'acd' })
  expect(names(items, 'all', {})).toEqual({ done: '', waiting: 'abcde' })
  expect(names(items, 'staged', {})).toEqual({ done: '', waiting: 'b' })
  expect(names(items, 'unreviewed', { skipped: ['c', 'a'] })).toEqual({ done: '', waiting: 'dca' })
})

test('what was decided is done, whether or not it still matches the filter', () => {
  const items = [item('a', 'staged'), item('b', 'discarded'), item('c')]
  const decided = new Map<string, Decision>([['a', 'staged'], ['b', 'discarded']])
  for (const filter of ['unreviewed', 'all'] as const) {
    expect(names(items, filter, { decided, skipped: ['a'] })).toEqual({ done: 'ab', waiting: 'c' })
  }
})

test('goes by what there is now: found, gone, and no longer decided like that', () => {
  const decided = new Map<string, Decision>([['a', 'staged'], ['b', 'staged']])
  // A scan put `a` in a group with one that was discarded, and `b` in a group that goes by another.
  const items = [item('new'), item('a'), item('c')]
  expect(names(items, 'unreviewed', { decided, skipped: ['gone', 'c'] })).toEqual({ done: '', waiting: 'newac' })
})
