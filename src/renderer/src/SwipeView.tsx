import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Decision, ReviewItem } from '../../shared/api'
import { ItemView, type Visit } from './ItemView'
import { type Filter, matches, NO_PROGRESS, queueOf } from './queue'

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
  | { kind: 'skipped'; hash: string; name: string; wasAt: number }
  /** It had been decided like this before, so the project's history has nothing about it. */
  | { kind: 'confirmed'; hash: string; name: string }
  | { kind: 'decided' }

/** What went down on a button, and does something only once it is let go. */
interface Press {
  button: HTMLButtonElement | null
  /** What was on the screen then. */
  visit: Visit | undefined
  /** The button could do nothing then, so letting go of it later doesn't either. */
  wasDisabled: boolean
}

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
 *
 * Whether something may be decided now is up to `decide` alone, however the user asked for it. And what the user presses is
 * about what is on the screen at that moment: once something else is, letting go does nothing. For the buttons, that is up
 * to `isStillMeant`, and for a drag to the `ItemView`.
 */
export function SwipeView(props: Props) {
  const { items, filter, placeName, onDecide, onUndo, onReload, onMessage, onError, summary, toolbar } = props
  const [progress, setProgress] = useState(NO_PROGRESS)
  /** To what is on the screen. Undefined to go on with the next. */
  const [visit, setVisit] = useState<Visit>()
  const current = visit?.item
  /** The visit in which all pictures are on the screen, and have been for long enough. Another one doesn't count. */
  const [seen, setSeen] = useState<Visit>()
  const steps = useRef<Step[]>([])
  /** What is being done, until the window shows what came of it. Resolves to whether it worked. */
  const pending = useRef<Promise<boolean>>(null)
  /** The last thing that was begun, and that was finished. Between them, only an undo is not ignored. */
  const [started, setStarted] = useState<Promise<boolean>>()
  const [finished, setFinished] = useState<Promise<boolean>>()
  const isBusy = started !== finished
  useLayoutEffect(() => {
    if (pending.current === finished) pending.current = null
  }, [finished])

  const { done, waiting } = useMemo(() => queueOf(items, filter, progress), [items, filter, progress])
  if (!visit && waiting[0]) setVisit({ item: waiting[0] })
  const rest = current ? waiting.filter(({ hash }) => hash !== current.hash) : waiting
  const mounted = [...(current ? [current] : []), ...rest.slice(0, PRELOADED)]
  const position = done.filter(({ hash }) => hash !== current?.hash).length + 1
  const isSeen = visit !== undefined && seen === visit

  const hashes = mounted.map(({ hash }) => hash).join()
  useEffect(() => {
    // Only makes thumbnails appear sooner, so there is nothing to tell the user if it fails.
    if (hashes) void window.winnow.setVisibleItems(hashes.split(',')).catch(console.error)
  }, [hashes])

  const onVisible = useCallback((visit: Visit) => {
    const timer = setTimeout(() => setSeen(visit), SEEN_AFTER_MS)
    return () => {
      clearTimeout(timer)
      setSeen(undefined)
    }
  }, [])

  const act = async (action: () => Promise<boolean>) => {
    const previous = pending.current
    const run = async () => (await previous) !== false && (await action())
    const latest = (pending.current = run())
    setStarted(latest)
    await latest
    setFinished(latest)
  }

  /** Shows the item as it is now, or goes on if it no longer is one of these. */
  const showAgain = async ({ hash }: ReviewItem) => {
    const items = await onReload()
    if (items) setVisit(visitTo(queueOf(items, filter, progress).waiting.find((item) => item.hash === hash)))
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
    if (pending.current || !visit || !isSeen) return
    const { item } = visit
    await act(async () => {
      const hasChanged = await onDecide(item, decision)
      if (hasChanged === null) {
        await showAgain(item)
        return false
      }
      const { hash, name } = item
      steps.current.push(hasChanged ? { kind: 'decided' } : { kind: 'confirmed', hash, name })
      setProgress((progress) => ({ ...progress, decided: new Map(progress.decided).set(hash, decision) }))
      setVisit(undefined)
      return true
    })
  }

  const skip = () => {
    if (pending.current || !current) return
    const { hash, name } = current
    steps.current.push({ kind: 'skipped', hash, name, wasAt: progress.skipped.indexOf(hash) })
    setProgress({ ...progress, skipped: [...progress.skipped.filter((other) => other !== hash), hash] })
    setVisit(undefined)
    onMessage(`Skipped ${name}. It comes again at the end.`)
  }

  const undo = () =>
    act(async () => {
      const step = steps.current.at(-1)
      if (step?.kind === 'skipped' || step?.kind === 'confirmed') {
        steps.current.pop()
        const { hash, name } = step
        setProgress((progress) => {
          if (step.kind === 'confirmed') return { ...progress, decided: without(progress.decided, [hash]) }
          const skipped = progress.skipped.filter((other) => other !== hash)
          if (step.wasAt >= 0) skipped.splice(step.wasAt, 0, hash)
          return { ...progress, skipped }
        })
        const item = items.find((item) => item.hash === hash && matches(filter, item))
        // A scan can have found that its source excludes it, or that it is gone. Then what is on the screen stays.
        setVisit((visit) => visitTo(item ?? waiting.find(({ hash }) => hash === visit?.item.hash)))
        onMessage(item ? `Went back to ${item.name}.` : `Can’t go back to ${name}, because it is no longer shown here.`)
        return true
      }
      const undone = await onUndo()
      if (!undone) return false
      steps.current.pop()
      const now = undone.length > 0 ? await onReload() : null
      if (!now) return true
      const decided = without(progress.decided, undone)
      setProgress((progress) => ({ ...progress, decided: without(progress.decided, undone) }))
      const { waiting: waitingNow } = queueOf(now, filter, { ...progress, decided })
      // An action in the folder view can have been about the whole library.
      const hashes = new Set(undone)
      const first = waitingNow.find(({ hash }) => hashes.has(hash))
      // It can also be about another folder, or have put what is shown here back out of the filter.
      setVisit((visit) => visitTo(first ?? waitingNow.find(({ hash }) => hash === visit?.item.hash)))
      return true
    })

  /**
   * The last press of the mouse, and that of Space. Each has its own: one can go down and up while the other is held. Enter
   * needs none, as it clicks when it goes down, and neither does the click of a screen reader.
   */
  const pointerPress = useRef<Press & { pointerId: number }>(null)
  const spacePress = useRef<Press>(null)

  useLayoutEffect(() => {
    const pressOn = (target: EventTarget | null): Press => {
      const button = buttonOf(target)
      return { button, visit, wasDisabled: button?.ariaDisabled === 'true' }
    }
    const isStillMeant = (press: Press | null, target: EventTarget | null) =>
      press !== null && press.button === buttonOf(target) && press.visit === visit && !press.wasDisabled
    const onPointerDown = (event: PointerEvent) => {
      if (event.isPrimary) pointerPress.current = { ...pressOn(event.target), pointerId: event.pointerId }
    }
    const onClick = (event: PointerEvent) => {
      // Without a `detail`, it isn't from the mouse.
      if (event.detail === 0 || !buttonOf(event.target)) return
      const press = pointerPress.current
      if (press?.pointerId === event.pointerId && isStillMeant(press, event.target)) return
      event.preventDefault()
      event.stopPropagation()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== ' ') return
      // Else the button would click now.
      if (buttonOf(event.target) && !isStillMeant(spacePress.current, event.target)) event.preventDefault()
      spacePress.current = null
    }
    const forgetPresses = () => {
      pointerPress.current = null
      spacePress.current = null
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === ' ' && !event.repeat) spacePress.current = pressOn(event.target)
      if (buttonOf(event.target) && (event.key === 'Enter' || event.key === ' ')) {
        // Held down, Enter would click again and again.
        if (event.repeat && event.key === 'Enter') event.preventDefault()
        return
      }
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
    window.addEventListener('pointerdown', onPointerDown, { capture: true })
    window.addEventListener('click', onClick, { capture: true })
    window.addEventListener('keydown', onKeyDown, { capture: true })
    window.addEventListener('keyup', onKeyUp, { capture: true })
    window.addEventListener('blur', forgetPresses)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('click', onClick, { capture: true })
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      window.removeEventListener('keyup', onKeyUp, { capture: true })
      window.removeEventListener('blur', forgetPresses)
    }
  })

  return (
    <>
      {/* Clicking a button here leaves the focus where it was, for the keys. */}
      <div className="toolbar" onMouseDown={(event) => event.preventDefault()}>
        {toolbar}
        <div className="filters" role="group" aria-label="Decide">
          <button aria-disabled={!isSeen || isBusy} aria-keyshortcuts="ArrowLeft" onClick={() => void decide('discarded')}>
            <kbd>←</kbd> Discard
          </button>
          <button aria-disabled={!current || isBusy} aria-keyshortcuts="ArrowDown" onClick={skip}>
            <kbd>↓</kbd> Skip
          </button>
          <button aria-disabled={!isSeen || isBusy} aria-keyshortcuts="ArrowRight" onClick={() => void decide('staged')}>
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
          visit={item === current ? visit : undefined}
          onVisible={onVisible}
          onOutdated={onOutdated}
          onError={onError}
          isSeen={item === current && isSeen}
          onSwipe={decide}
        />
      ))}
      {!current && summary(done)}
    </>
  )
}

function buttonOf(target: EventTarget | null): HTMLButtonElement | null {
  return target instanceof Element ? target.closest('button') : null
}

function visitTo(item: ReviewItem | undefined): Visit | undefined {
  return item && { item }
}

function without(decided: ReadonlyMap<string, Decision>, hashes: string[]): Map<string, Decision> {
  const others = new Map(decided)
  for (const hash of hashes) others.delete(hash)
  return others
}
