/**
 * Whether there is such a day and time. Takes `2023-04-09T07:20:30`. `Date.parse` takes February 30 for a day in March,
 * and 24:00 for the next day.
 */
export function isRealDate(text: string): boolean {
  // As UTC, because in other time zones an hour is skipped when daylight saving time starts.
  const date = new Date(`${text}Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text)
}
