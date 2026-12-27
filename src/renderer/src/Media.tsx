import { useEffect, useRef, useState } from 'react'
import { mediaUrl, type ReviewItem } from '../../shared/api'

export function dateOf({ capturedAt }: ReviewItem): string {
  return new Date(capturedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

interface PhotoProps {
  hash: string
  name: string
  /** There is something to see now, be it only the thumbnail, or the reason why there isn't more. */
  onShown?: () => void
}

/** As large as there is room for. The thumbnail stands in until it is loaded: a large HEIC takes up to a second. */
export function Photo({ hash, name, onShown }: PhotoProps) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  if (state === 'failed') return <NotShown onShown={onShown}>This photo can’t be shown right now.</NotShown>
  return (
    <div className="picture">
      {state === 'loading' && <img src={mediaUrl('thumb', hash)} alt="" draggable={false} onLoad={onShown} />}
      <img
        src={mediaUrl('media', hash)}
        alt={name}
        draggable={false}
        onLoad={({ currentTarget }) => {
          const finish = () => {
            setState('loaded')
            onShown?.()
          }
          // Until it is decoded, the window would show nothing in its place.
          currentTarget.decode().then(finish, finish)
        }}
        onError={() => setState('failed')}
      />
    </div>
  )
}

interface VideoProps extends PhotoProps {
  /** If that is known. */
  isHevc?: boolean
  /** Else it only gets ready to play. */
  isActive?: boolean
}

/** Plays without sound until the user turns that on. */
export function Video({ hash, name, onShown, isHevc = false, isActive = true }: VideoProps) {
  const [hasPicture, setHasPicture] = useState(false)
  const [kind, tryNext] = usePlayableKind(isHevc)
  const video = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    // Rejects if it is paused before it starts, or can't be played, which `onError` hears about too.
    if (isActive) video.current?.play().catch(() => {})
    else video.current?.pause()
  }, [isActive, kind])
  if (kind === 'none') {
    return <NotShown onShown={onShown}>This video can’t be played. Its file may be damaged or not there right now.</NotShown>
  }
  return (
    <div className="picture">
      {!hasPicture && <img src={mediaUrl('thumb', hash)} alt="" draggable={false} onLoad={onShown} />}
      {/* A preview is made while it is loaded, which is too much work for a video that may never be watched. */}
      {(isActive || kind === 'media') && (
        <video
          key={kind}
          ref={video}
          src={mediaUrl(kind, hash)}
          aria-label={name}
          controls
          muted
          preload="auto"
          onError={tryNext}
          onLoadedMetadata={({ currentTarget }) => {
            if (!hasPictures(currentTarget)) tryNext()
          }}
          onLoadedData={({ currentTarget }) => {
            if (!hasPictures(currentTarget)) return
            setHasPicture(true)
            onShown?.()
          }}
        />
      )}
    </div>
  )
}

/** The moving part of a Live Photo, from its start, over the still. */
export function LiveVideo({ hash, name, isHevc }: { hash: string; name: string; isHevc: boolean }) {
  const [kind, tryNext] = usePlayableKind(isHevc)
  if (kind === 'none') return <p className="live-problem">The video of this photo can’t be played.</p>
  return (
    <video
      key={kind}
      className="live"
      src={mediaUrl(kind, hash)}
      aria-label={name}
      autoPlay
      muted
      onError={tryNext}
      onLoadedMetadata={({ currentTarget }) => {
        if (!hasPictures(currentTarget)) tryNext()
      }}
    />
  )
}

/** Electron plays HEVC only where the graphics card can decode it. Everywhere else, Winnow has to convert it. */
function usePlayableKind(isHevc: boolean): ['media' | 'preview' | 'none', () => void] {
  const [kind, setKind] = useState<'media' | 'preview' | 'none'>(() => (isHevc && !canPlayHevc() ? 'preview' : 'media'))
  return [kind, () => setKind(kind === 'media' ? 'preview' : 'none')]
}

function canPlayHevc(): boolean {
  return document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') !== ''
}

/** Without support for its format, a video can have sound and no picture, and no error. */
function hasPictures(video: HTMLVideoElement): boolean {
  return video.videoWidth > 0
}

function NotShown({ onShown, children }: { onShown: (() => void) | undefined; children: string }) {
  useEffect(() => onShown?.())
  return <p className="picture">{children}</p>
}
