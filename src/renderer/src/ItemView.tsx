import { type PointerEvent, useEffect, useMemo, useRef, useState } from 'react'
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

interface Props {
  item: ReviewItem
  /** Else it is one of the next, and gets ready out of sight. */
  isActive: boolean
  /** All of it is on the screen, or the reason why it isn't. */
  onReady: (item: ReviewItem) => void
  /** Not what the item says any more: a scan has changed the group. */
  onOutdated: (item: ReviewItem) => void
  onError: (reason: unknown) => void
  /** Resolves when something else is shown, or nothing was decided. */
  onSwipe: (decision: Decision) => Promise<void>
}

/** One item with all that is decided about together, as large as there is room for. */
export function ItemView({ item, isActive, onReady, onOutdated, onError, onSwipe }: Props) {
  const { hash, members } = item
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
  const addShown = (hash: string) => setShown((shown) => (shown.has(hash) ? shown : new Set([...shown, hash])))
  const isOutdated = details !== undefined && details.members !== members
  const isReady = details !== undefined && !isOutdated && panes.every(({ hash }) => shown.has(hash))
  useEffect(() => {
    if (isActive && isReady) onReady(item)
  }, [isActive, isReady, item, onReady])
  useEffect(() => {
    if (isActive && isOutdated) onOutdated(item)
  }, [isActive, isOutdated, item, onOutdated])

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
  const dragFrom = useRef<number>(null)
  const stopDrag = () => {
    dragFrom.current = null
    setIsPressed(false)
    setOffset(null)
  }
  useEffect(() => {
    // A key can make way for the next item during a drag.
    if (isActive) return stopDrag
  }, [isActive])
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || offset !== null || isOnControls(event)) return
    dragFrom.current = event.clientX
    if (live) setIsPressed(true)
  }
  const onPointerMove = ({ clientX, pointerId }: PointerEvent) => {
    if (dragFrom.current === null) return
    const distance = clientX - dragFrom.current
    if (offset === null) {
      if (Math.abs(distance) < DRAG_FROM) return
      // From now on also from outside. And the click at the end is no longer one on the video, which would pause it.
      element.current!.setPointerCapture(pointerId)
      setIsPressed(false)
    }
    setOffset(distance)
  }
  const onPointerUp = async ({ clientX }: PointerEvent) => {
    const decision = offset === null || dragFrom.current === null ? null : decisionAt(clientX - dragFrom.current)
    dragFrom.current = null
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
        onPointerCancel={stopDrag}
      >
        {details ? (
          panes.map((part, index) => (
            <figure key={part.hash}>
              {part.type === 'video' ? (
                <Video {...part} isActive={isActive} onShown={() => addShown(part.hash)} />
              ) : (
                <Photo {...part} onShown={() => addShown(part.hash)} />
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
