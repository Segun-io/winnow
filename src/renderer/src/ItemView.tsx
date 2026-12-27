import { type PointerEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type Decision, type ItemDetails, type ItemPart, mediaUrl, type ReviewItem } from '../../shared/api'
import { dateOf, LiveVideo, Photo, Video } from './Media'

/** A press on a Live Photo that is shorter, or turns into a drag before, doesn't play it. */
const HOLD_MS = 150
/** In pixels. Less is a click with an unsteady hand. */
const DRAG_FROM = 8
/** From here on, letting go decides. */
const DECIDE_FROM = 120
/** The height of the browser's own controls at the bottom of a video, where a drag means something else. */
const CONTROLS_HEIGHT = 80

/** One time that an item is on the screen. Coming back to the same item is another one: its pictures may have to load again. */
export interface Visit {
  item: ReviewItem
}

interface Props {
  item: ReviewItem
  /** Undefined if it is one of the next, and gets ready out of sight. */
  visit: Visit | undefined
  /** All of it has been on the screen for long enough to decide about it. */
  isSeen: boolean
  /** All of it is on the screen, or the reason why it isn't. Returns what to call once that is no longer so. */
  onVisible: (visit: Visit) => () => void
  /** Not what the item says any more: a scan has changed the group. */
  onOutdated: (item: ReviewItem) => void
  onError: (reason: unknown) => void
  /** Resolves when something else is shown, or nothing was decided. */
  onSwipe: (decision: Decision) => Promise<void>
}

/** One item with all that is decided about together, as large as there is room for. */
export function ItemView({ item, visit, isSeen, onVisible, onOutdated, onError, onSwipe }: Props) {
  const { hash, members } = item
  const isActive = visit !== undefined
  const [details, setDetails] = useState<ItemDetails>()
  useEffect(() => {
    let isOver = false
    window.winnow.getItemDetails(hash).then(
      (details) => !isOver && details && setDetails(details),
      (reason) => !isOver && onError(reason),
    )
    return () => {
      isOver = true
    }
  }, [hash, onError])

  const { panes, live } = useMemo(() => layOut(details?.parts ?? []), [details])
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set())
  const onShown = useCallback((hash: string) => {
    setShown((shown) => new Set([...shown, hash]))
    return () => setShown((shown) => new Set([...shown].filter((other) => other !== hash)))
  }, [])
  const isOutdated = details !== undefined && details.members !== members
  const isReady = panes.length > 0 && !isOutdated && panes.every(({ hash }) => shown.has(hash))
  // Before the next key can come.
  useLayoutEffect(() => {
    if (visit && isReady) return onVisible(visit)
  }, [visit, isReady, onVisible])
  useEffect(() => {
    if (visit && isOutdated) onOutdated(visit.item)
  }, [visit, isOutdated, onOutdated])

  const [isPressed, setIsPressed] = useState(false)
  const [isHeld, setIsHeld] = useState(false)
  useEffect(() => {
    if (!isActive || !isPressed) return
    const timer = setTimeout(() => setIsHeld(true), HOLD_MS)
    return () => {
      clearTimeout(timer)
      setIsHeld(false)
    }
  }, [isActive, isPressed])

  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!isActive) return
    const onKeyDown = (event: KeyboardEvent) => {
      // On a button, Space does what it always does there.
      if (event.key !== ' ' || event.target instanceof HTMLButtonElement) return
      event.preventDefault()
      // A video that has the focus would play or pause too, which undoes it.
      event.stopPropagation()
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      const videos = [...element.current!.querySelectorAll<HTMLVideoElement>('video[controls]')]
      const isPlaying = videos.some((video) => !video.paused)
      for (const video of videos) {
        if (isPlaying) video.pause()
        else video.play().catch(() => {})
      }
      if (live) setIsPressed(true)
    }
    const release = () => setIsPressed(false)
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ') release()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', release)
    }
  }, [isActive, live])

  /** How far it is dragged to the right. Null if it isn't. */
  const [offset, setOffset] = useState<number | null>(null)
  /** The press that is or can become a drag, from where it began. It decides nothing if the item wasn't seen by then. */
  const press = useRef<{ pointerId: number; clientX: number; wasSeen: boolean }>(null)
  const stopDrag = useCallback(() => {
    press.current = null
    setIsPressed(false)
    setOffset(null)
  }, [])
  useEffect(() => {
    if (!visit) return
    // Until it is a drag, the card doesn't hear about it if the user lets go elsewhere. If it does, that comes first.
    const onRelease = ({ pointerId }: globalThis.PointerEvent) => {
      if (press.current?.pointerId === pointerId) stopDrag()
    }
    const events = ['pointerup', 'pointercancel', 'lostpointercapture'] as const
    for (const event of events) window.addEventListener(event, onRelease)
    window.addEventListener('blur', stopDrag)
    return () => {
      for (const event of events) window.removeEventListener(event, onRelease)
      window.removeEventListener('blur', stopDrag)
      // A key can make way for the next item during a drag.
      stopDrag()
    }
  }, [visit, stopDrag])
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || offset !== null || isOnControls(event)) return
    press.current = { pointerId: event.pointerId, clientX: event.clientX, wasSeen: isSeen }
    if (live) setIsPressed(true)
  }
  const onPointerMove = ({ clientX, pointerId, buttons }: PointerEvent) => {
    if (press.current?.pointerId !== pointerId) return
    // Let go while another button is down, which is no `pointerup`, or where the window can't hear about it.
    if ((buttons & 1) === 0) return stopDrag()
    const distance = clientX - press.current.clientX
    if (offset === null) {
      if (Math.abs(distance) < DRAG_FROM) return
      // From now on also from outside. And the click at the end is no longer one on the video, which would pause it.
      element.current!.setPointerCapture(pointerId)
      setIsPressed(false)
    }
    setOffset(distance)
  }
  const onPointerUp = async ({ clientX, pointerId }: PointerEvent) => {
    if (press.current?.pointerId !== pointerId) return
    const { wasSeen, clientX: from } = press.current
    const decision = offset === null || !wasSeen ? null : decisionAt(clientX - from)
    press.current = null
    setIsPressed(false)
    if (decision) await onSwipe(decision)
    setOffset(null)
  }

  const dragged = offset === null ? null : decisionAt(offset)
  return (
    <article className="item" hidden={!isActive} aria-label={item.name}>
      <div
        ref={element}
        className="card"
        data-dragging={offset === null ? undefined : (dragged ?? 'undecided')}
        style={offset === null ? undefined : { transform: `translateX(${offset}px) rotate(${offset / 100}deg)` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => void onPointerUp(event)}
      >
        {details ? (
          panes.map((part, index) => (
            <figure key={part.hash}>
              {part.type === 'video' ? (
                <Video {...part} isActive={isActive} onShown={onShown} />
              ) : (
                <Photo {...part} onShown={onShown} />
              )}
              {index === 0 && live && isHeld && <LiveVideo {...live} />}
              {panes.length > 1 && <figcaption className="hint">{part.name}</figcaption>}
            </figure>
          ))
        ) : (
          <div className="picture">
            <img src={mediaUrl('thumb', hash)} alt="" draggable={false} />
          </div>
        )}
        {dragged && (
          <span className="verdict" data-decision={dragged}>
            {dragged === 'staged' ? 'Stage' : 'Discard'}
          </span>
        )}
      </div>
      <div className="about">
        <p>
          <strong>{item.name}</strong> <span className="hint">{dateOf(item)}</span>
          {live && <span className="hint">, Live Photo (hold it or Space to play)</span>}
          {panes.length > 1 && <span className="hint">, decided together</span>}
        </p>
        {details && (
          <p className="hint">
            {[listed('Source', details.sources), listed('Album', details.albums)].filter(Boolean).join(' · ')}
          </p>
        )}
      </div>
    </article>
  )
}

/** What is shown side by side. The video of a Live Photo is played over its still instead. */
function layOut(parts: ItemPart[]): { panes: ItemPart[]; live: ItemPart | undefined } {
  const photos = parts.filter(({ type }) => type === 'photo')
  const videos = parts.filter(({ type }) => type === 'video')
  if (photos.length === 0) return { panes: videos, live: undefined }
  const [live, ...others] = videos
  return { panes: [...photos, ...others], live }
}

function listed(name: string, values: string[]): string {
  return values.length > 0 ? `${name}${values.length === 1 ? '' : 's'}: ${values.join(', ')}` : ''
}

function decisionAt(offset: number): Decision | null {
  if (Math.abs(offset) < DECIDE_FROM) return null
  return offset > 0 ? 'staged' : 'discarded'
}

function isOnControls({ target, clientY }: PointerEvent): boolean {
  return target instanceof HTMLVideoElement && clientY > target.getBoundingClientRect().bottom - CONTROLS_HEIGHT
}
