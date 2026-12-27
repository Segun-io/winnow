import { useLayoutEffect, useRef } from 'react'
import type { ReviewItem } from '../../shared/api'
import { dateOf, Photo, Video } from './Media'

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
  const { hash, name, type, groupSize } = item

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
      {type === 'video' ? <Video hash={hash} name={name} /> : <Photo hash={hash} name={name} />}
      <footer>
        <p>
          <strong>{name}</strong> <span className="hint">{dateOf(item)}</span>
          {groupSize > 1 && <span className="hint">, decided together with {groupSize - 1} more</span>}
        </p>
        <button onClick={onClose}>Close</button>
      </footer>
    </dialog>
  )
}
