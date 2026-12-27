import { useEffect, useState } from 'react'
import type { Diagnostic } from '../../shared/api'

export function DiagnosticsScreen({ onClose }: { onClose: () => void }) {
  const [results, setResults] = useState<Diagnostic[]>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    window.winnow.runDiagnostics().then(setResults, (reason: unknown) => setError(String(reason)))
  }, [])

  return (
    <main>
      <header>
        <h1>Diagnostics</h1>
        <button onClick={onClose}>Back</button>
      </header>
      <p>Checks that the parts Winnow needs to read your photos work on this computer.</p>
      {error && <p role="alert">Could not run the diagnostics: {error}</p>}
      {!results && !error && <p role="status">Checking…</p>}
      {results && (
        <ul className="diagnostics">
          {results.map((result) => (
            <li key={result.name} data-ok={result.ok}>
              <strong>{result.name}</strong>
              <span className="state">{result.ok ? 'OK' : 'Failed'}</span>
              <span className="detail">{result.ok ? result.detail : result.error}</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  )
}
