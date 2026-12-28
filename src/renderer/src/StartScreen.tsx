import type { RecentProject } from '../../shared/api'
import type { Run } from './App'

interface Props {
  recent: RecentProject[]
  run: Run
  onShowDiagnostics: () => void
  onShowLicenses: () => void
}

export function StartScreen({ recent, run, onShowDiagnostics, onShowLicenses }: Props) {
  return (
    <>
      <h1>Winnow</h1>
      <p>Sort through your photo exports before they go into Immich. Your exports are never changed.</p>
      <div className="actions">
        <button className="primary" onClick={() => void run(() => window.winnow.createProject())}>
          New project…
        </button>
        <button onClick={() => void run(() => window.winnow.openProject())}>Open project…</button>
      </div>
      <p className="hint">A project is a folder where Winnow keeps your decisions and thumbnails. Start with an empty one.</p>

      {recent.length > 0 && (
        <section aria-labelledby="recent">
          <h2 id="recent">Recent projects</h2>
          <ul className="recent">
            {recent.map(({ path, name, missing }) => (
              <li key={path}>
                <button disabled={missing} onClick={() => void run(() => window.winnow.openProject(path))}>
                  <strong>{name}</strong>
                  {missing && <span className="badge">Not found</span>}
                  <span className="path">{path}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer>
        <button className="quiet" onClick={onShowDiagnostics}>
          Diagnostics
        </button>
        <button className="quiet" onClick={onShowLicenses}>
          Licenses
        </button>
      </footer>
    </>
  )
}
