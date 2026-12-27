import { useLayoutEffect, useRef, useState } from 'react'
import { mediaUrl, type ReviewItem } from '../../shared/api'

/** Shows an item as large as the window allows. Escape, Space and a click next to it close it. */
export function Preview({ item, onClose }: { item: ReviewItem; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    // Not the button, which would take Space for itself.
    element.focus()
    // Gives the focus back to the grid, but only as long as the dialog is in the page.
    return () => element.close()
  }, [])
  const { name, type, capturedAt, groupSize } = item
  const date = new Date(capturedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <dialog
      ref={dialog}
      className="preview"
      aria-label={name}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => {
        // On a video or a button, Space does what it always does there.
        if (event.key !== ' ' || event.target !== event.currentTarget || event.repeat) return
        event.preventDefault()
        onClose()
      }}
      tabIndex={-1}
    >
      {type === 'video' ? <PreviewVideo item={item} /> : <PreviewPhoto item={item} />}
      <footer>
        <p>
          <strong>{name}</strong> <span className="hint">{date}</span>
          {groupSize > 1 && <span className="hint">, decided together with {groupSize - 1} more</span>}
        </p>
        <button onClick={onClose}>Close</button>
      </footer>
    </dialog>
  )
}

function PreviewPhoto({ item: { hash, name } }: { item: ReviewItem }) {
  const [isLoaded, setIsLoaded] = useState(false)
  return (
    <div className="picture">
      {/* A large HEIC takes up to a second. */}
      {!isLoaded && <img src={mediaUrl('thumb', hash)} alt="" />}
      <img src={mediaUrl('media', hash)} alt={name} hidden={!isLoaded} onLoad={() => setIsLoaded(true)} />
    </div>
  )
}

function PreviewVideo({ item: { hash, name } }: { item: ReviewItem }) {
  const [kind, setKind] = useState<'media' | 'preview' | 'none'>('media')
  if (kind === 'none') return <p className="picture">This video can’t be played. Its file may be damaged or not there right now.</p>
  const tryNext = () => setKind(kind === 'media' ? 'preview' : 'none')
  return (
    <div className="picture">
      <video
        key={kind}
        src={mediaUrl(kind, hash)}
        aria-label={name}
        controls
        autoPlay
        muted
        onError={tryNext}
        // Without support for its format, there can be sound and no picture, and no error.
        onLoadedMetadata={({ currentTarget }) => {
          if (currentTarget.videoWidth === 0) tryNext()
        }}
      />
    </div>
  )
}
