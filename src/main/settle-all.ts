/**
 * Waits for all of them, also if some fail, and only then rejects. `Promise.all` rejects at the first failure, while the
 * others still run.
 */
export async function settleAll(work: Iterable<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(work)
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []))
  if (errors.length === 0) return
  if (errors.length === 1) throw errors[0]
  const messages = errors.map((error) => (error instanceof Error ? error.message : String(error)))
  throw new AggregateError(errors, [...new Set(messages)].join('\n'))
}
