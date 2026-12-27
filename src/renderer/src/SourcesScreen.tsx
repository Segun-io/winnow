import { useRef, useState } from 'react'
import type { ProjectInfo, Scan, Source, SourceKind, UnreadableFile } from '../../shared/api'
import type { Run } from './App'

const KINDS: Record<SourceKind, string> = {
  'google-takeout': 'Google Takeout',
  icloud: 'iCloud export',
  folder: 'Plain folder',
}

export function isScanning({ scan }: Source): boolean {
  return scan.state !== 'finished' && scan.state !== 'failed'
}

interface Props {
  project: ProjectInfo
  run: Run
  onReview: () => void
  onExport: () => void
  onClose: () => void
}

export function SourcesScreen({ project, run, onReview, onExport, onClose }: Props) {
  // Listing a large export takes a while, more so on an external drive.
  const [listing, setListing] = useState(false)
  const list = async (request: () => Promise<void>) => {
    setListing(true)
    await run(request)
    setListing(false)
  }

  return (
    <>
      <header>
        <div>
          <h1>{project.name}</h1>
          <p className="path">{project.path}</p>
        </div>
        <div className="buttons">
          <button className="primary" disabled={project.items === 0} onClick={onReview}>
            Review
          </button>
          <button disabled={listing || project.items === 0} onClick={onExport}>
            Export
          </button>
          <button disabled={listing} onClick={onClose}>
            Close project
          </button>
        </div>
      </header>

      <section aria-labelledby="sources">
        <div className="section-title">
          <h2 id="sources">Sources</h2>
          <p role="status" className="hint">
            {listing && 'Looking through the folder…'}
          </p>
          <button className="primary" disabled={listing} onClick={() => void list(() => window.winnow.addSource())}>
            Add source…
          </button>
        </div>
        {project.sources.length === 0 ? (
          <p className="empty">
            Add each export you want to sort: an extracted Google Takeout, an extracted iCloud export, or any folder of
            photos.
          </p>
        ) : (
          <ul className="sources">
            {project.sources.map((source) => (
              <SourceRow
                key={source.id}
                source={source}
                run={run}
                listing={listing}
                onRepoint={() => void list(() => window.winnow.repointSource(source.id))}
              />
            ))}
          </ul>
        )}
        {project.sources.length > 0 && (
          <p className="total">
            <strong>{project.items.toLocaleString()}</strong> different {project.items === 1 ? 'item' : 'items'}
            {project.sources.some(isScanning) && ' so far'}
            <span className="hint"> (the same photo or video in several places counts once)</span>
          </p>
        )}
        <label className="setting">
          <input
            type="checkbox"
            checked={project.includeSourceExcluded}
            aria-describedby="source-excluded"
            onChange={({ target }) => void run(() => window.winnow.setIncludeSourceExcluded(target.checked))}
          />
          Include items excluded by their source
        </label>
        <p id="source-excluded" className="setting-hint hint">
          Google’s trash and photos shared by a partner, and what was hidden or deleted in Apple Photos. Unless included,
          they are neither reviewed nor exported. A photo that is also kept somewhere else, as in another source, always is.
        </p>
      </section>
    </>
  )
}

interface RowProps {
  source: Source
  run: Run
  listing: boolean
  onRepoint: () => void
}

function SourceRow({ source, run, listing, onRepoint }: RowProps) {
  const confirmation = useRef<HTMLDialogElement>(null)
  const { id, kind, label, mediaFiles, missing, path, scan, unreadable } = source
  const update = (changes: { kind?: SourceKind; label?: string }) =>
    void run(() => window.winnow.updateSource(id, changes))

  return (
    <li aria-label={label}>
      <LabelInput key={label} label={label} onChange={(changed) => update({ label: changed })} />
      <select aria-label="Kind" value={kind} onChange={(event) => update({ kind: event.target.value as SourceKind })}>
        {Object.entries(KINDS).map(([value, name]) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
      <span className="count">
        {mediaFiles.toLocaleString()} media {mediaFiles === 1 ? 'file' : 'files'}
      </span>
      <button className="quiet" disabled={listing} onClick={() => confirmation.current?.showModal()}>
        Remove
      </button>
      <span className="path">{path}</span>
      {!(missing && scan.state === 'failed') && (
        <div className="scan">
          <ScanStatus scan={scan} />
          <button
            className="quiet"
            disabled={listing || missing || isScanning(source)}
            onClick={() => void run(() => window.winnow.rescanSource(id))}
          >
            Rescan
          </button>
        </div>
      )}
      {unreadable.length > 0 && <UnreadableFiles files={unreadable} />}
      {missing && (
        <div className="missing">
          <span className="badge">Missing</span>
          <span>This folder was moved or renamed, or its drive isn’t connected.</span>
          <button disabled={listing} onClick={onRepoint}>
            Re-point…
          </button>
        </div>
      )}

      <dialog ref={confirmation} aria-label={`Remove ${label}`}>
        <p>
          Remove <strong>{label}</strong> from this project?
        </p>
        <p className="hint">Winnow forgets this source’s files. The export itself stays on disk.</p>
        <form method="dialog" className="actions">
          <button autoFocus>Keep it</button>
          <button className="primary" onClick={() => void run(() => window.winnow.removeSource(id))}>
            Remove source
          </button>
        </form>
      </dialog>
    </li>
  )
}

function ScanStatus({ scan }: { scan: Scan }) {
  switch (scan.state) {
    case 'waiting':
      return <span>Waiting to be scanned</span>
    case 'listing':
      return <span>Looking for files…</span>
    case 'reading': {
      const { doneFiles, totalFiles, secondsLeft } = scan
      return (
        <>
          <progress aria-label="Scan progress" value={doneFiles} max={totalFiles} />
          <span>
            {doneFiles.toLocaleString()} of {totalFiles.toLocaleString()} scanned
            {secondsLeft !== null && `, ${timeLeft(secondsLeft)} left`}
          </span>
        </>
      )
    }
    case 'finished':
      return (
        <span>Scanned {new Date(scan.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
      )
    case 'failed':
      return <span className="failure">The scan stopped: {scan.error}</span>
  }
}

function timeLeft(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return `about ${minutes} min`
  return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** `kind` says what they are, for one and for several. */
export function UnreadableFiles({ files, kind = ['file', 'files'] }: { files: UnreadableFile[]; kind?: [string, string] }) {
  const shown = files.slice(0, 100)
  return (
    <details className="unreadable">
      <summary>
        {files.length.toLocaleString()} {files.length === 1 ? kind[0] : kind[1]} could not be fully read
      </summary>
      <ul>
        {shown.map(({ path, error }) => (
          <li key={path}>
            {path}: {error}
          </li>
        ))}
        {files.length > shown.length && <li>And {(files.length - shown.length).toLocaleString()} more.</li>}
      </ul>
    </details>
  )
}

/** Saves when the user leaves the field or presses Enter. Escape, or leaving it empty, restores the label. */
function LabelInput({ label, onChange }: { label: string; onChange: (label: string) => void }) {
  return (
    <input
      aria-label="Label"
      defaultValue={label}
      spellCheck={false}
      onKeyDown={({ key, currentTarget }) => {
        if (key === 'Escape') currentTarget.value = label
        if (key === 'Escape' || key === 'Enter') currentTarget.blur()
      }}
      onBlur={({ currentTarget }) => {
        const changed = currentTarget.value.trim()
        currentTarget.value = changed || label
        if (changed && changed !== label) onChange(changed)
      }}
    />
  )
}
