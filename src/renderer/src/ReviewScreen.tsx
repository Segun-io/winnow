import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Counts, Decision, Library, Place, ProjectInfo, Review, ReviewItem } from '../../shared/api'
import { FolderTree } from './FolderTree'
import { NOTHING_SELECTED, PhotoGrid, type Selection } from './PhotoGrid'
import { Preview } from './Preview'
import { isScanning } from './SourcesScreen'

export type Filter = 'all' | Decision

/** What the review screen shows. Kept while the user is on another screen. */
export interface ReviewState {
  place: Place
  filter: Filter
}

const FILTERS: Record<Filter, string> = {
  all: 'All',
  unreviewed: 'Unreviewed',
  staged: 'Staged',
  discarded: 'Discarded',
}
const ACTIONS: { decision: Decision; name: string; key: string; done: string; undone: string }[] = [
  { decision: 'staged', name: 'Stage', key: 's', done: 'staged', undone: 'staging' },
  { decision: 'discarded', name: 'Discard', key: 'd', done: 'discarded', undone: 'discarding' },
  { decision: 'unreviewed', name: 'Reset', key: 'r', done: 'reset', undone: 'resetting' },
]
/** While a scan runs, what it found is asked for this long after the previous answer. */
const REFRESH_INTERVAL_MS = 2000
/** But reading a large library keeps the main process busy, so no more than this part of the time. */
const REFRESH_SHARE = 0.1

interface Props {
  project: ProjectInfo
  state: ReviewState
  onChange: (state: ReviewState) => void
  /** Shows it, until this is called with undefined. */
  onError: (reason: unknown) => void
  onShowSources: () => void
}

export function ReviewScreen({ project, state, onChange, onError, onShowSources }: Props) {
  const { place, filter } = state
  const [library, setLibrary] = useState<Library>()
  const [loaded, setLoaded] = useState<{ place: Place; review: Review }>()
  const [selection, setSelection] = useState<Selection>(NOTHING_SELECTED)
  const [previewed, setPreviewed] = useState<ReviewItem>()
  const [message, setMessage] = useState('')
  /** Goes up with every decision: an answer from before one is out of date. */
  const decisions = useRef(0)
  const lastRefresh = useRef(0)

  const refresh = useCallback(async () => {
    const id = ++lastRefresh.current
    try {
      for (;;) {
        const before = decisions.current
        const [library, review] = await Promise.all([window.winnow.getLibrary(), window.winnow.getReview(place)])
        if (id !== lastRefresh.current) return
        if (before !== decisions.current) continue
        setLibrary(library)
        setLoaded({ place, review })
        return
      }
    } catch (reason) {
      onError(reason)
    }
  }, [place, onError])

  const scanning = project.sources.some(isScanning)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let isOver = false
    const keepUp = async () => {
      const startedAt = performance.now()
      await refresh()
      const duration = performance.now() - startedAt
      if (scanning && !isOver) timer = setTimeout(() => void keepUp(), Math.max(REFRESH_INTERVAL_MS, duration / REFRESH_SHARE))
    }
    void keepUp()
    return () => {
      isOver = true
      clearTimeout(timer)
    }
  }, [refresh, scanning])

  const review = loaded?.place === place ? loaded.review : undefined
  const items = useMemo(
    () => review?.items.filter(({ decision }) => filter === 'all' || decision === filter) ?? [],
    [review, filter],
  )
  // Only what is shown is ever decided about.
  const selected = useMemo(() => items.filter(({ hash }) => selection.hashes.has(hash)), [items, selection])
  const counts = useMemo(() => countItems(review?.items ?? []), [review])

  const show = (changes: Partial<ReviewState>) => {
    setSelection(NOTHING_SELECTED)
    setMessage('')
    onChange({ ...state, ...changes })
  }

  const decide = async (decision: Decision) => {
    if (selected.length === 0) return
    const hashes = new Set(selected.map(({ hash }) => hash))
    decisions.current += 1
    onError(undefined)
    try {
      await window.winnow.decide([...hashes], decision)
    } catch (reason) {
      onError(reason)
      return
    }
    decisions.current += 1
    setLoaded((current) => current && { ...current, review: withDecision(current.review, hashes, decision) })
    const { done } = ACTIONS.find((action) => action.decision === decision)!
    setMessage(`${numberOf(selected.length)} ${done}.`)
    if (filter === 'all' || filter === decision) return
    // They are no longer shown. Someone going through them one by one goes on with the next.
    const last = items.lastIndexOf(selected.at(-1)!)
    const isLeft = ({ hash }: ReviewItem) => !hashes.has(hash)
    const next = items.slice(last + 1).find(isLeft) ?? items.slice(0, last).findLast(isLeft)
    setSelection((current) => {
      // The user has selected something else meanwhile.
      if (current !== selection) return current
      if (!next) return NOTHING_SELECTED
      return { hashes: new Set(selected.length === 1 ? [next.hash] : []), cursor: next.hash, anchor: next.hash }
    })
  }

  const undo = async () => {
    decisions.current += 1
    onError(undefined)
    try {
      const undone = await window.winnow.undo()
      if (undone) {
        const { decision, hashes } = undone
        const [first = null] = hashes
        const { undone: name } = ACTIONS.find((action) => action.decision === decision)!
        setMessage(`Undid ${name} ${numberOf(hashes.length)}.`)
        setSelection({ hashes: new Set(hashes), cursor: first, anchor: first })
      } else {
        setMessage('There is nothing to undo.')
      }
    } catch (reason) {
      onError(reason)
    }
    await refresh()
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (previewed || event.altKey) return
      const key = event.key.toLowerCase()
      const action = ACTIONS.find((action) => action.key === key)
      if (event.metaKey || event.ctrlKey) {
        if (event.shiftKey || (key !== 'z' && key !== 'a')) return
        event.preventDefault()
        if (event.repeat) return
        if (key === 'z') void undo()
        else setSelection(({ cursor, anchor }) => ({ hashes: new Set(items.map(({ hash }) => hash)), cursor, anchor }))
      } else if (key === 'escape') {
        setSelection(NOTHING_SELECTED)
      } else if (action && !event.repeat) {
        // Held down, it would go through one item after the other.
        void decide(action.decision)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  return (
    <div className="review">
      <header>
        <h1>{project.name}</h1>
        {review && <Progress counts={review.counts} scanning={scanning} />}
        <button onClick={onShowSources}>Sources</button>
      </header>
      {library && <FolderTree library={library} place={place} onChange={(place) => show({ place })} />}
      <section aria-label="Photos and videos">
        {/* Clicking a button here leaves the focus in the grid, for the keys. */}
        <div className="toolbar" onMouseDown={(event) => event.preventDefault()}>
          <div className="filters" role="group" aria-label="Filter">
            {(Object.keys(FILTERS) as Filter[]).map((name) => (
              <button key={name} aria-pressed={name === filter} onClick={() => show({ filter: name })}>
                {FILTERS[name]} <span className="number">{(name === 'all' ? total(counts) : counts[name]).toLocaleString()}</span>
              </button>
            ))}
          </div>
          <div className="filters" role="group" aria-label="Decide">
            {ACTIONS.map(({ decision, name, key }) => (
              <button
                key={decision}
                disabled={selected.length === 0}
                aria-keyshortcuts={key}
                onClick={() => void decide(decision)}
              >
                {name} <kbd>{key.toUpperCase()}</kbd>
              </button>
            ))}
          </div>
          <button aria-keyshortcuts="Control+Z Meta+Z" onClick={() => void undo()}>
            Undo
          </button>
        </div>
        {items.length > 0 ? (
          <PhotoGrid
            key={JSON.stringify([place, filter])}
            items={items}
            selection={selection}
            onSelect={setSelection}
            onOpen={setPreviewed}
          />
        ) : (
          review && <p className="empty">{emptyText(filter, total(counts), scanning)}</p>
        )}
        <footer className="hint">
          <p>{selected.length > 0 && `${selected.length.toLocaleString()} selected`}</p>
          <p role="status">{message}</p>
        </footer>
      </section>
      {previewed && <Preview item={previewed} onClose={() => setPreviewed(undefined)} />}
    </div>
  )
}

function Progress({ counts, scanning }: { counts: Counts; scanning: boolean }) {
  return (
    <p className="hint">
      Whole project: {(counts.staged + counts.discarded).toLocaleString()} of {total(counts).toLocaleString()} reviewed,{' '}
      {counts.staged.toLocaleString()} staged, {counts.discarded.toLocaleString()} discarded
      {scanning && '. Still scanning…'}
    </p>
  )
}

function emptyText(filter: Filter, all: number, scanning: boolean): string {
  if (all === 0) return scanning ? 'Nothing found here yet. The scan is still running.' : 'There are no photos or videos here.'
  if (filter === 'unreviewed') return 'Everything here is reviewed.'
  return `Nothing here is ${filter}.`
}

function countItems(items: ReviewItem[]): Counts {
  const counts: Counts = { unreviewed: 0, staged: 0, discarded: 0 }
  for (const { decision } of items) counts[decision] += 1
  return counts
}

function total({ unreviewed, staged, discarded }: Counts): number {
  return unreviewed + staged + discarded
}

function withDecision(review: Review, hashes: Set<string>, decision: Decision): Review {
  const counts = { ...review.counts }
  const items = review.items.map((item) => {
    if (!hashes.has(item.hash) || item.decision === decision) return item
    counts[item.decision] -= 1
    counts[decision] += 1
    return { ...item, decision }
  })
  return { items, counts }
}

function numberOf(items: number): string {
  return `${items.toLocaleString()} ${items === 1 ? 'item' : 'items'}`
}
