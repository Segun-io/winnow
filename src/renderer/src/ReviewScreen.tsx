import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Counts, Decision, Library, Place, ProjectInfo, Review, ReviewItem, Undone } from '../../shared/api'
import { FolderTree } from './FolderTree'
import { isSelected, PhotoGrid, type Selection, selectionOf } from './PhotoGrid'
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
  const [selection, setSelection] = useState<Selection>(() => selectionOf([]))
  const [previewed, setPreviewed] = useState<ReviewItem>()
  const [message, setMessage] = useState('')
  /** Goes up to ask again for what is shown, wherever the user is by then. */
  const [version, setVersion] = useState(0)
  /** Goes up with every decision: an answer from before one is out of date. */
  const decisions = useRef(0)
  const lastRefresh = useRef(0)
  /** The last decision or undo, as long as it isn't done. Resolves to whether it worked. */
  const pending = useRef<Promise<boolean>>(null)
  /** What an undo was about, by hash, to be selected once it is shown again. Null if the user went on since. */
  const undone = useRef<Set<string>>(null)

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
        if (undone.current?.size) {
          const items = review.items.filter(({ hash }) => undone.current!.has(hash))
          undone.current = null
          setSelection(selectionOf(items, items[0]?.hash))
        }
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
  }, [refresh, scanning, version])

  const review = loaded?.place === place ? loaded.review : undefined
  const items = useMemo(
    () => review?.items.filter(({ decision }) => filter === 'all' || decision === filter) ?? [],
    [review, filter],
  )
  // Only what is shown is ever decided about, and only as it was when it was selected.
  const selected = useMemo(() => items.filter((item) => isSelected(item, selection)), [items, selection])
  // What is gone must not be selected when it comes back, for a reason that the user may not know.
  if (review && selected.length < selection.members.size) {
    setSelection(selectionOf(selected, selection.cursor, selection.anchor))
  }
  const counts = useMemo(() => countItems(review?.items ?? []), [review])

  const select = (selection: Selection) => {
    undone.current = null
    setSelection(selection)
  }

  const show = (changes: Partial<ReviewState>) => {
    select(selectionOf([]))
    setMessage('')
    onChange({ ...state, ...changes })
  }

  /**
   * Carries out a decision or an undo after those before it. With `afterFailure` false, it is dropped if the one that
   * was pending when the user asked for this one fails.
   */
  const act = async (action: () => Promise<void>, { afterFailure }: { afterFailure: boolean }) => {
    const previous = pending.current
    const run = async () => {
      if ((await previous) === false && !afterFailure) return false
      decisions.current += 1
      onError(undefined)
      try {
        await action()
        return true
      } catch (reason) {
        onError(reason)
        // Most likely, what is shown is out of date.
        setVersion((version) => version + 1)
        return false
      }
    }
    const current = (pending.current = run())
    await current
    if (pending.current === current) pending.current = null
  }

  const decide = async (decision: Decision) => {
    if (selected.length === 0) return
    undone.current = null
    const seen = selected.map(({ hash, members, decision }) => ({ hash, members, decision }))
    const hashes = new Set(selected.map(({ hash }) => hash))
    await act(
      async () => {
        await window.winnow.decide(seen, decision)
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
          return selectionOf(next && selected.length === 1 ? [next] : [], next?.hash)
        })
      },
      { afterFailure: true },
    )
  }

  const undo = async () => {
    const hashes = (undone.current = new Set<string>())
    // It is meant for the decision just made. If nothing was decided, it would take back an earlier one.
    await act(
      async () => {
        const result = await window.winnow.undo()
        if (!result) {
          setMessage('There is nothing to undo.')
          return
        }
        for (const hash of result.hashes) hashes.add(hash)
        const { undone: name } = ACTIONS.find(({ decision }) => decision === result.decision)!
        setMessage(`Undid ${name} ${numberOf(hashes.size)}${hiddenOf(result)}.`)
        setVersion((version) => version + 1)
      },
      { afterFailure: false },
    )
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
        else select(selectionOf(items, selection.cursor, selection.anchor))
      } else if (key === 'escape') {
        select(selectionOf([]))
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
        {review && <Progress review={review} scanning={scanning} />}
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
            onSelect={select}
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

function Progress({ review: { counts, hidden }, scanning }: { review: Review; scanning: boolean }) {
  return (
    <p className="hint">
      Whole project: {(counts.staged + counts.discarded).toLocaleString()} of {total(counts).toLocaleString()} reviewed,{' '}
      {counts.staged.toLocaleString()} staged, {counts.discarded.toLocaleString()} discarded
      {total(hidden) > 0 && (
        <>
          {' · '}
          <span title="Their sources exclude them, so they won’t be exported. You can include them under Sources.">
            {total(hidden).toLocaleString()} hidden by source
            {hidden.staged > 0 && `, ${hidden.staged.toLocaleString()} of them staged`}
          </span>
        </>
      )}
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
  return { ...review, items, counts }
}

/** An undo takes back all of an action, so also what it did to items that aren't shown any more. */
function hiddenOf({ hashes, hidden }: Undone): string {
  if (hidden === 0) return ''
  return `, ${hidden === hashes.length ? '' : `${hidden.toLocaleString()} of them `}hidden by source`
}

function numberOf(items: number): string {
  return `${items.toLocaleString()} ${items === 1 ? 'item' : 'items'}`
}
