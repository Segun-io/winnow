import type { Decision, ReviewItem } from '../../shared/api'

export type Filter = 'all' | Decision

export function matches(filter: Filter, { decision }: ReviewItem): boolean {
  return filter === 'all' || decision === filter
}

/** What the user did since they began to go through a queue, by hash. */
export interface Progress {
  decided: ReadonlyMap<string, Decision>
  /** In the order that they come again in. */
  skipped: readonly string[]
}

export const NO_PROGRESS: Progress = { decided: new Map(), skipped: [] }

/**
 * Sorts these items, all that there are in a place by date, into those that are done and those that still come. A scan
 * can change what there is at any time. If it brings an item back that was done, the item comes again.
 */
export function queueOf(
  items: ReviewItem[],
  filter: Filter,
  { decided, skipped }: Progress,
): { done: ReviewItem[]; waiting: ReviewItem[] } {
  const done: ReviewItem[] = []
  const waiting: ReviewItem[] = []
  const again = new Map<string, ReviewItem | null>(skipped.map((hash) => [hash, null]))
  for (const item of items) {
    // With any filter but one, a decision doesn't take the item out of what is shown.
    if (decided.get(item.hash) === item.decision) done.push(item)
    else if (!matches(filter, item)) continue
    else if (again.has(item.hash)) again.set(item.hash, item)
    else waiting.push(item)
  }
  // One by one: a function takes only so many arguments.
  for (const item of again.values()) if (item) waiting.push(item)
  return { done, waiting }
}
