/** Electron puts the name of the channel before the message of an error from the main process. */
export function errorMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason)
  return message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '')
}
