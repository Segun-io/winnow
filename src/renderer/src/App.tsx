import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectInfo, RecentProject } from '../../shared/api'
import { DiagnosticsScreen } from './DiagnosticsScreen'
import { isScanning, SourcesScreen } from './SourcesScreen'
import { StartScreen } from './StartScreen'

interface State {
  project: ProjectInfo | null
  recent: RecentProject[]
}

/** While a scan runs, its progress is asked for this long after the previous answer. */
const PROGRESS_INTERVAL_MS = 500

/** Carries out a request that may change the project, then shows the result or the error. */
export type Run = (request: () => Promise<void>) => Promise<void>

export function App() {
  const [state, setState] = useState<State>()
  const [error, setError] = useState<string>()
  const [showDiagnostics, setShowDiagnostics] = useState(false)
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
  return (
    <main>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {state?.project && <SourcesScreen key={state.project.path} project={state.project} run={run} />}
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
