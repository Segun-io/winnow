import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectInfo, RecentProject } from '../../shared/api'
import { DiagnosticsScreen } from './DiagnosticsScreen'
import { ExportScreen } from './ExportScreen'
import { ReviewScreen, type ReviewState } from './ReviewScreen'
import { isScanning, SourcesScreen } from './SourcesScreen'
import { StartScreen } from './StartScreen'

interface State {
  project: ProjectInfo | null
  recent: RecentProject[]
}

/** While a scan runs, its progress is asked for this long after the previous answer. */
const PROGRESS_INTERVAL_MS = 500

/** What an open project shows. */
type Screen = 'sources' | 'review' | 'export'

const REVIEW_AT_START: ReviewState = { place: { kind: 'all' }, view: 'folder', filter: null }

/** Carries out a request that may change the project, then shows the result or the error. */
export type Run = (request: () => Promise<void>) => Promise<void>

export function App() {
  const [state, setState] = useState<State>()
  const [error, setError] = useState<string>()
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [screen, setScreen] = useState<Screen>('sources')
  const [review, setReview] = useState(REVIEW_AT_START)
  /** Where the user wants the export. Kept while they are on another screen. */
  const [exportFolder, setExportFolder] = useState<string | null>(null)
  const lastRefresh = useRef(0)

  const refresh = useCallback(async () => {
    const id = ++lastRefresh.current
    try {
      const [project, recent] = await Promise.all([window.winnow.getProject(), window.winnow.getRecentProjects()])
      // Of several at once, only the last is sure to have seen every change.
      if (id === lastRefresh.current) setState({ project, recent })
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }, [])

  const showError = useCallback(
    (reason: unknown) => setError(reason === undefined ? undefined : errorMessage(reason)),
    [],
  )

  const run: Run = async (request) => {
    setError(undefined)
    try {
      await request()
    } catch (reason) {
      setError(errorMessage(reason))
    }
    await refresh()
  }

  // Folders can be moved, and drives connected, while the user is in another window.
  useEffect(() => {
    const onFocus = () => void refresh()
    onFocus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  useEffect(() => {
    if (!state?.project?.sources.some(isScanning)) return
    const timer = setTimeout(() => void refresh(), PROGRESS_INTERVAL_MS)
    return () => clearTimeout(timer)
  }, [state, refresh])

  if (showDiagnostics) return <DiagnosticsScreen onClose={() => setShowDiagnostics(false)} />
  const show = (next: Screen) => {
    setError(undefined)
    setScreen(next)
  }
  const alert = error && (
    <p className="error" role="alert">
      {error}
    </p>
  )
  if (state?.project && screen === 'review') {
    return (
      <main className="wide">
        {alert}
        <ReviewScreen
          project={state.project}
          state={review}
          onChange={setReview}
          onError={showError}
          onShowSources={() => show('sources')}
          onExport={() => show('export')}
        />
      </main>
    )
  }
  if (state?.project && screen === 'export') {
    return (
      <main>
        {alert}
        <ExportScreen
          folder={exportFolder}
          onFolder={setExportFolder}
          onError={showError}
          onReview={() => show('review')}
          onShowSources={() => {
            show('sources')
            // A source may have gone since.
            void refresh()
          }}
        />
      </main>
    )
  }
  return (
    <main>
      {alert}
      {state?.project && (
        <SourcesScreen
          key={state.project.path}
          project={state.project}
          run={run}
          onReview={() => show('review')}
          onExport={() => show('export')}
          onClose={() => {
            // The next project has other folders.
            setReview(REVIEW_AT_START)
            setExportFolder(null)
            void run(() => window.winnow.closeProject())
          }}
        />
      )}
      {state && !state.project && (
        <StartScreen recent={state.recent} run={run} onShowDiagnostics={() => setShowDiagnostics(true)} />
      )}
    </main>
  )
}

/** Electron puts the name of the channel before the message of an error from the main process. */
function errorMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason)
  return message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '')
}
