/**
 * The rows of a CSV file, without empty lines. If it is damaged, for example cut off within quotes, those before that
 * are still right.
 */
export function parseCsv(text: string): { rows: string[][]; isDamaged: boolean } {
  const rows: string[][] = []
  // One value and what ends it: a comma, the end of the line, or that of the file.
  const value = /(?:"([^"]*(?:""[^"]*)*)"|((?:[^",\r\n][^,\r\n]*)?))(,|\r?\n|\r|$)/y
  // Excel and others start a file with a byte order mark.
  value.lastIndex = text.startsWith('\uFEFF') ? 1 : 0
  let row: string[] = []
  while (value.lastIndex < text.length || row.length > 0) {
    const match = value.exec(text)
    if (!match) return { rows, isDamaged: true }
    const [, quoted, plain, end] = match
    row.push(quoted === undefined ? plain! : quoted.replaceAll('""', '"'))
    if (end === ',') continue
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
  }
  return { rows, isDamaged: false }
}
