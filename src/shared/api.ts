export const DIAGNOSTICS_CHANNEL = 'diagnostics:run'

export type DiagnosticName = 'SQLite' | 'sharp' | 'ffmpeg'

export type Diagnostic =
  | { name: DiagnosticName; ok: true; detail: string }
  | { name: DiagnosticName; ok: false; error: string }

/** What the preload script exposes to the renderer as `window.winnow`. */
export interface WinnowApi {
  runDiagnostics(): Promise<Diagnostic[]>
}
