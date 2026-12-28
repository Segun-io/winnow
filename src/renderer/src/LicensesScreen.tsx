import { useState } from 'react'
import license from '../../../LICENSE?raw'
import notices from '../../../THIRD-PARTY-NOTICES.txt?raw'
import { errorMessage } from './error-message'

export function LicensesScreen({ onClose }: { onClose: () => void }) {
  const [error, setError] = useState<string>()

  const openFiles = () => {
    setError(undefined)
    window.winnow.openLicenses().catch((reason: unknown) => setError(errorMessage(reason)))
  }

  return (
    <main>
      <header>
        <h1>Licenses</h1>
        <div className="buttons">
          <button onClick={openFiles}>Open the license files</button>
          <button onClick={onClose}>Back</button>
        </div>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section aria-labelledby="winnow-license">
        <h2 id="winnow-license">Winnow</h2>
        <pre className="license">{license}</pre>
      </section>
      <section aria-labelledby="third-party">
        <h2 id="third-party">Software by others</h2>
        <pre className="license">{notices}</pre>
      </section>
    </main>
  )
}
