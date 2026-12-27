import { useRef, useState } from 'react'
import type { ProjectInfo, Source, SourceKind } from '../../shared/api'
import type { Run } from './App'

const KINDS: Record<SourceKind, string> = {
  'google-takeout': 'Google Takeout',
  icloud: 'iCloud export',
  folder: 'Plain folder',
}

export function SourcesScreen({ project, run }: { project: ProjectInfo; run: Run }) {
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
        <button disabled={listing} onClick={() => void run(() => window.winnow.closeProject())}>
          Close project
        </button>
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
  const { id, kind, label, mediaFiles, missing, path } = source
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
        <p className="hint">Winnow forgets what it recorded about this source. The export itself stays on disk.</p>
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
