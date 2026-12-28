import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExportCheck, ExportFolder, ExportObstacle, ExportProblem, ExportProgress, ExportResult } from '../../shared/api'
import { UnreadableFiles } from './SourcesScreen'

const PROGRESS_INTERVAL_MS = 250

interface Props {
  /** Null until the user picks one. */
  folder: string | null
  onFolder: (folder: string) => void
  /** Shows it, until this is called with undefined. */
  onError: (reason: unknown) => void
  onReview: () => void
  onShowSources: () => void
}

export function ExportScreen({ folder, onFolder, onError, onReview, onShowSources }: Props) {
  /** Undefined while the sources and the folder are looked at. */
  const [check, setCheck] = useState<ExportCheck>()
  const [hasFailed, setHasFailed] = useState(false)
  /** The plan whose problems the user accepts. With another one, they have to be asked again. */
  const [accepted, setAccepted] = useState<string>()
  const [progress, setProgress] = useState<ExportProgress | null>(null)
  const [isRunning, setIsRunning] = useState(false)
  const [isCanceling, setIsCanceling] = useState(false)
  const [result, setResult] = useState<ExportResult>()
  const lastCheck = useRef(0)

  const look = useCallback(async () => {
    const id = ++lastCheck.current
    setCheck(undefined)
    setHasFailed(false)
    try {
      const found = await window.winnow.checkExport(folder)
      if (id === lastCheck.current) setCheck(found)
    } catch (reason) {
      if (id !== lastCheck.current) return
      onError(reason)
      setHasFailed(true)
    }
  }, [folder, onError])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- What was found for another folder must not be shown for this one.
    void look()
  }, [look])

  useEffect(() => {
    if (!isRunning) return
    const timer = setInterval(() => void window.winnow.getExportProgress().then(setProgress, () => {}), PROGRESS_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isRunning])

  const pick = async () => {
    onError(undefined)
    try {
      const picked = await window.winnow.pickExportFolder()
      if (picked === null) return
      setResult(undefined)
      if (picked === folder) void look()
      else {
        setCheck(undefined)
        onFolder(picked)
      }
    } catch (reason) {
      onError(reason)
    }
  }

  const run = async (output: string, { plan }: ExportCheck) => {
    onError(undefined)
    setResult(undefined)
    setProgress(null)
    setIsCanceling(false)
    setIsRunning(true)
    let result: ExportResult | undefined
    try {
      result = await window.winnow.runExport(output, plan, accepted === plan)
    } catch (reason) {
      onError(reason)
    }
    setResult(result)
    setIsRunning(false)
    // What there is to do now is something else.
    if (result?.state !== 'finished') void look()
  }

  const isFinished = result?.state === 'finished'
  const needsConsent = check !== undefined && check.problems.length > 0
  const canRun = check?.obstacles.length === 0 && check.counts.staged > 0 && (!needsConsent || accepted === check.plan)

  return (
    <div className="export">
      <header>
        <h1>Export</h1>
        {/* Decisions and sources stay as they are until the export has ended. */}
        <div className="buttons">
          <button disabled={isRunning} onClick={onReview}>
            Review
          </button>
          <button disabled={isRunning} onClick={onShowSources}>
            Sources
          </button>
        </div>
      </header>

      <section aria-labelledby="place">
        <h2 id="place">Folder</h2>
        <div className="place">
          <span className={folder === null ? 'hint' : 'path'}>
            {folder ?? 'Pick an empty folder for the curated copies. On the drive of your exports, they take almost no extra space.'}
          </span>
          <button className={folder === null ? 'primary' : ''} disabled={isRunning} onClick={() => void pick()}>
            {folder === null ? 'Pick a folder…' : 'Change…'}
          </button>
        </div>
      </section>

      {isRunning ? (
        <section aria-label="Progress">
          <div className="place">
            <progress aria-label="Export progress" value={progress?.doneFiles ?? 0} max={progress?.totalFiles || 1} />
            <span className="number">
              {progress?.totalFiles
                ? `${progress.doneFiles.toLocaleString()} of ${progress.totalFiles.toLocaleString()} files`
                : 'Looking through your sources…'}
            </span>
            <button
              disabled={isCanceling}
              onClick={() => {
                setIsCanceling(true)
                window.winnow.cancelExport().catch(onError)
              }}
            >
              {isCanceling ? 'Canceling…' : 'Cancel'}
            </button>
          </div>
          {isCanceling && <p className="hint">Files that are being copied are completed first.</p>}
        </section>
      ) : (
        <>
          {result && <Outcome result={result} />}
          {!check && !hasFailed && (
            <section>
              <p role="status" className="hint">
                Comparing your sources with their last scan…
              </p>
            </section>
          )}
          {hasFailed && (
            <section>
              <button onClick={() => void look()}>Check again</button>
            </section>
          )}
          {check && !isFinished && (
            <>
              {check.obstacles.length > 0 && <Obstacles obstacles={check.obstacles} onCheck={() => void look()} />}
              <Staged check={check} />
              {needsConsent && (
                <Problems
                  problems={check.problems}
                  isAccepted={accepted === check.plan}
                  onChange={(isAccepted) => setAccepted(isAccepted ? check.plan : undefined)}
                />
              )}
              {folder !== null && check.obstacles.length === 0 && (
                <section aria-labelledby="folders">
                  <h2 id="folders">What goes there</h2>
                  <Folders folders={check.folders} />
                  {check.finishedFiles > 0 && (
                    <p className="hint">{files(check.finishedFiles)} seem to be there already. They are compared with your sources first.</p>
                  )}
                  <p className="hint">
                    Every photo and video is read once more, to be sure that it is the one you reviewed. That can take as long as the
                    first scan did.
                  </p>
                  <div className="actions">
                    <button className="primary" disabled={!canRun} onClick={() => void run(folder, check)}>
                      Export
                    </button>
                  </div>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}

function Outcome({ result }: { result: ExportResult }) {
  if (result.state === 'finished') {
    return (
      <section aria-labelledby="outcome">
        <h2 id="outcome">Export finished</h2>
        <p role="status">Everything you staged is there. Open this file for the immich-go commands that import it into Immich:</p>
        <p className="path">{result.guide}</p>
      </section>
    )
  }
  if (result.state === 'canceled') {
    return (
      <section>
        <p role="status">The export was canceled. What is there stays, and exporting again goes on from there.</p>
      </section>
    )
  }
  return (
    <section aria-labelledby="outcome">
      <h2 id="outcome">Export not complete</h2>
      <p role="status">
        {files(result.failures.length)} could not be exported. Don’t import this folder. Solve this, then export again: that goes on with
        what is missing. Winnow never deletes anything, so if something wrong is in the folder, pick an empty one.
      </p>
      <ul className="notices obstacles">
        {result.failures.map(({ path, error }) => (
          <li key={path}>
            <strong>{path}</strong>: {error}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Obstacles({ obstacles, onCheck }: { obstacles: ExportObstacle[]; onCheck: () => void }) {
  return (
    <section aria-labelledby="obstacles">
      <div className="section-title">
        <h2 id="obstacles">Before you can export</h2>
        <button onClick={onCheck}>Check again</button>
      </div>
      <ul className="notices obstacles">
        {obstacles.map(({ source, text, files }, index) => (
          <li key={index}>
            {source !== null && <strong>{source}: </strong>}
            {text}
            {files.length > 0 && (
              <details>
                <summary>Show files</summary>
                <ul>
                  {files.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Staged({ check: { counts, hidden } }: { check: ExportCheck }) {
  const hiddenItems = hidden.unreviewed + hidden.staged + hidden.discarded
  return (
    <section aria-labelledby="staged">
      <h2 id="staged">{counts.staged === 0 ? 'Nothing is staged yet' : `${items(counts.staged)} staged`}</h2>
      {counts.unreviewed > 0 && (
        <p>
          <strong>{items(counts.unreviewed)} not reviewed yet.</strong> {counts.unreviewed === 1 ? 'It is' : 'They are'} not exported.
        </p>
      )}
      <p className="hint">
        {items(counts.discarded)} discarded
        {hiddenItems > 0 && `, ${hiddenItems.toLocaleString()} hidden by source`}
        {hidden.staged > 0 && ` (${hidden.staged.toLocaleString()} of them staged)`}. These are not exported either.
      </p>
    </section>
  )
}

interface ProblemsProps {
  problems: ExportProblem[]
  isAccepted: boolean
  onChange: (isAccepted: boolean) => void
}

function Problems({ problems, isAccepted, onChange }: ProblemsProps) {
  const hasMetadata = problems.some(({ metadata }) => metadata.length > 0)
  const hasMedia = problems.some(({ media }) => media.length > 0)
  return (
    <section aria-labelledby="problems">
      <h2 id="problems">Some files could not be read</h2>
      {hasMetadata && (
        <p>
          Without all of the metadata, Winnow may not know that a photo was in the trash, hidden or shared by a partner. If you staged such
          a photo, it is exported.
        </p>
      )}
      {hasMedia && <p>Photos and videos that could not be read were never shown to you, and are not exported.</p>}
      <ul className="notices">
        {problems.map(({ source, metadata, media }, index) => (
          <li key={index}>
            <strong>{source}</strong>
            {metadata.length > 0 && <UnreadableFiles files={metadata} kind={['metadata file', 'metadata files']} />}
            {media.length > 0 && <UnreadableFiles files={media} kind={['photo or video', 'photos and videos']} />}
          </li>
        ))}
      </ul>
      <label className="setting">
        <input type="checkbox" checked={isAccepted} onChange={({ target }) => onChange(target.checked)} />
        Export without what these files say
      </label>
    </section>
  )
}

function Folders({ folders }: { folders: ExportFolder[] }) {
  return (
    <ul className="folders">
      {folders.map(({ source, name, mediaFiles, otherFiles }) => (
        <li key={name}>
          <strong>
            {name}
            {name !== source && ` (${source})`}
          </strong>
          <span>
            {mediaFiles.toLocaleString()} {mediaFiles === 1 ? 'photo or video' : 'photos and videos'}, {files(otherFiles).replace(/ /, ' other ')}
          </span>
        </li>
      ))}
    </ul>
  )
}

function files(number: number): string {
  return `${number.toLocaleString()} ${number === 1 ? 'file' : 'files'}`
}

function items(number: number): string {
  return `${number.toLocaleString()} ${number === 1 ? 'item' : 'items'}`
}
