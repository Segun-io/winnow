import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Decision, ReviewItem } from '../../shared/api'
import { ItemView } from './ItemView'
import { type Filter, NO_PROGRESS, queueOf } from './queue'

/** How many of the next items get ready while the user looks at one. */
const PRELOADED = 5
/**
 * Nobody sees a picture and decides about it in less. A key pressed sooner was meant for the item before, or is one that
 * bounces.
 */
const SEEN_AFTER_MS = 100

/** One thing that the user did, to be taken back. */
type Step =
  /** `wasAt` is where the item was among the skipped ones, or -1. */
  | { kind: 'skipped'; hash: string; wasAt: number }
  /** It had been decided like this before, so the project's history has nothing about it. */
  | { kind: 'confirmed'; hash: string }
  | { kind: 'decided' }

interface Props {
  /** All that there are in the place, by date. */
  items: ReviewItem[]
  filter: Filter
  placeName: string
  /** Resolves to whether it changed anything, or to null if it was refused or failed. */
  onDecide: (item: ReviewItem, decision: Decision) => Promise<boolean | null>
  /** Takes back the last action in the project. Resolves to the hashes of its items, or to null if that failed. */
  onUndo: () => Promise<string[] | null>
  /** Resolves to `items` as they are now. */
  onReload: () => Promise<ReviewItem[] | null>
  onMessage: (message: string) => void
  onError: (reason: unknown) => void
  /** Instead of an item, once there is none left. Given what was decided here. */
  summary: (done: ReviewItem[]) => ReactNode
  /** The part of the toolbar that both views have. */
  toolbar: ReactNode
}

/**
 * Goes through the items one by one.
 *
 * What is on the screen changes only when the user does something. Whatever a scan finds meanwhile, a key pressed in that
 * moment can't hit another item than the one it was meant for. If the item itself has changed, the main process refuses
 * the decision, and only then the item is shown as it is now.
 */
export function SwipeView(props: Props) {
  const { items, filter, placeName, onDecide, onUndo, onReload, onMessage, onError, summary, toolbar } = props
  const [progress, setProgress] = useState(NO_PROGRESS)
  /** As it is on the screen. Undefined to go on with the next. */
  const [current, setCurrent] = useState<ReviewItem>()
  const [seen, setSeen] = useState<ReviewItem>()
  const steps = useRef<Step[]>([])
  /** What is being done, unless it is over. Resolves to whether it worked. */
  const pending = useRef<Promise<boolean>>(null)

  const { done, waiting } = useMemo(() => queueOf(items, filter, progress), [items, filter, progress])
  if (!current && waiting[0]) setCurrent(waiting[0])
  const rest = current ? waiting.filter(({ hash }) => hash !== current.hash) : waiting
  const mounted = [...(current ? [current] : []), ...rest.slice(0, PRELOADED)]
  const position = done.filter(({ hash }) => hash !== current?.hash).length + 1
  const isSeen = current !== undefined && seen === current

  const hashes = mounted.map(({ hash }) => hash).join()
  useEffect(() => {
    // Only makes thumbnails appear sooner, so there is nothing to tell the user if it fails.
    if (hashes) void window.winnow.setVisibleItems(hashes.split(',')).catch(console.error)
  }, [hashes])

  const seenTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const onReady = useCallback((item: ReviewItem) => {
    clearTimeout(seenTimer.current)
    seenTimer.current = setTimeout(() => setSeen(item), SEEN_AFTER_MS)
  }, [])

  const act = async (action: () => Promise<boolean>) => {
    const previous = pending.current
    const run = async () => (await previous) !== false && (await action())
    const latest = (pending.current = run())
    await latest
    if (pending.current === latest) pending.current = null
  }

  /** Shows the item as it is now, or goes on if it no longer is one of these. */
  const showAgain = async ({ hash }: ReviewItem) => {
    const items = await onReload()
    if (items) setCurrent(queueOf(items, filter, progress).waiting.find((item) => item.hash === hash))
  }
  const onOutdated = (item: ReviewItem) => {
    if (pending.current) return
    void act(async () => {
      await showAgain(item)
      return true
    })
  }

  const decide = async (decision: Decision) => {
    // Not kept for later: by then, another item is shown.
    if (pending.current || !current || !isSeen) return
    await act(async () => {
      const hasChanged = await onDecide(current, decision)
      if (hasChanged === null) {
        await showAgain(current)
        return false
      }
      const { hash } = current
      steps.current.push(hasChanged ? { kind: 'decided' } : { kind: 'confirmed', hash })
      setProgress((progress) => ({ ...progress, decided: new Map(progress.decided).set(hash, decision) }))
      setCurrent(undefined)
      return true
    })
  }

  const skip = () => {
    if (pending.current || !current) return
    const { hash, name } = current
    steps.current.push({ kind: 'skipped', hash, wasAt: progress.skipped.indexOf(hash) })
    setProgress({ ...progress, skipped: [...progress.skipped.filter((other) => other !== hash), hash] })
    setCurrent(undefined)
    onMessage(`Skipped ${name}. It comes again at the end.`)
  }

  const undo = () =>
    act(async () => {
      const step = steps.current.at(-1)
      if (step?.kind === 'skipped' || step?.kind === 'confirmed') {
        steps.current.pop()
        const { hash } = step
        setProgress((progress) => {
          if (step.kind === 'confirmed') return { ...progress, decided: without(progress.decided, [hash]) }
          const skipped = progress.skipped.filter((other) => other !== hash)
          if (step.wasAt >= 0) skipped.splice(step.wasAt, 0, hash)
          return { ...progress, skipped }
        })
        const item = items.find((item) => item.hash === hash)
        setCurrent(item)
        onMessage(item ? `Went back to ${item.name}.` : '')
        return true
      }
      const undone = await onUndo()
      if (!undone) return false
      steps.current.pop()
      const now = undone.length > 0 ? await onReload() : null
      if (!now) return true
      const decided = without(progress.decided, undone)
      setProgress((progress) => ({ ...progress, decided: without(progress.decided, undone) }))
      // It can also be about another folder, or be from before.
      const [first] = queueOf(now, filter, { ...progress, decided }).waiting.filter(({ hash }) => undone.includes(hash))
      if (first) setCurrent(first)
      return true
    })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      const isUndo = key === 'z' && !event.shiftKey && !event.altKey
      const isPlain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      const action = isUndo ? undo : isPlain ? { arrowright: stage, arrowleft: discard, arrowdown: skip }[key] : undefined
      if (!action) return
      // A video that has the focus would go forward or back too.
      event.preventDefault()
      event.stopPropagation()
      // Held down, it would go through one item after the other.
      if (!event.repeat) void action()
    }
    const stage = () => decide('staged')
    const discard = () => decide('discarded')
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  })

  return (
    <>
      {/* Clicking a button here leaves the focus where it was, for the keys. */}
      <div className="toolbar" onMouseDown={(event) => event.preventDefault()}>
        {toolbar}
        <div className="filters" role="group" aria-label="Decide">
          <button aria-disabled={!isSeen} aria-keyshortcuts="ArrowLeft" onClick={() => void decide('discarded')}>
            <kbd>←</kbd> Discard
          </button>
          <button aria-disabled={!current} aria-keyshortcuts="ArrowDown" onClick={skip}>
            <kbd>↓</kbd> Skip
          </button>
          <button aria-disabled={!isSeen} aria-keyshortcuts="ArrowRight" onClick={() => void decide('staged')}>
            Stage <kbd>→</kbd>
          </button>
        </div>
        <button aria-keyshortcuts="Z Control+Z Meta+Z" onClick={() => void undo()}>
          Undo <kbd>Z</kbd>
        </button>
        {current && (
          <p className="position">
            <strong>
              {position.toLocaleString()} / {(position + rest.length).toLocaleString()}
            </strong>{' '}
            <span className="hint">{placeName}</span>
          </p>
        )}
      </div>
      {mounted.map((item) => (
        <ItemView
          key={`${item.hash} ${item.members}`}
          item={item}
          isActive={item === current}
          onReady={onReady}
          onOutdated={onOutdated}
          onError={onError}
          onSwipe={decide}
        />
      ))}
      {!current && summary(done)}
    </>
  )
}

function without(decided: ReadonlyMap<string, Decision>, hashes: string[]): Map<string, Decision> {
  const others = new Map(decided)
  for (const hash of hashes) others.delete(hash)
  return others
}
