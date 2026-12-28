import { join } from 'node:path'
import type { SourceKind } from '../shared/api'
import type { Plan, PlannedFolder } from './export-plan'

export const MANIFEST = 'winnow-manifest.csv'
export const IMPORT_GUIDE = 'IMPORT.md'

/** The log that the command for a folder writes, next to the folder. */
export function importLog(folder: string): string {
  return `immich-go ${folder}.log`
}

/** Found with v0.32.0. `scripts/round-trip` runs them on exports, with `archive` for `upload`. See the spec. */
export const COMMANDS: Record<SourceKind, string> = {
  // Without these, immich-go skips every photo that has no JSON, and those from the trash, which are only here if the user
  // wants them.
  'google-takeout': 'upload from-google-photos --include-unmatched --include-trashed',
  // With several tasks, it sometimes loses a date.
  icloud: 'upload from-icloud --concurrent-tasks=1',
  folder: 'upload from-folder',
}
const KINDS: Record<SourceKind, string> = {
  'google-takeout': 'Google Takeout',
  icloud: 'iCloud export',
  folder: 'Plain folder',
}

/** The text of `IMPORT.md`. */
export function importGuide({ folders, items }: Plan, output: string, platform = process.platform): string {
  const sections = folders.map((folder) => section(folder, output, platform))
  return `# Import into Immich

Written by Winnow.

The folders here are for [immich-go](https://github.com/simulot/immich-go/releases/tag/v0.32.0). Use v0.32.0: these commands
were tested with it.

1. Create an API key in Immich, under Account Settings. immich-go pauses the jobs of Immich while it uploads, which
   needs the key of an admin.
2. Run the commands below in ${platform === 'win32' ? 'PowerShell' : 'a terminal'}, one after another. Wait for each to end before you start the next.
   Replace \`<URL>\` with the address of your Immich, and \`<KEY>\` with the API key. Don't save the key in this file.
3. Compare the counts, as described at the end.

${sections.join('\n')}
## Afterwards

There are ${amount(items, 'different photo or video', 'different photos and videos')} in ${folders.length === 1 ? 'this folder' : 'these folders together'}. Compare that with what the commands say they uploaded, and with
Immich, before you delete any export. Immich keeps one of each, so what is in several folders is only uploaded once. It
shows the photo and the video of a Live Photo as one.

- immich-go v0.32.0 can leave out or trash one of two files that share a JSON file in a Google Takeout, such as a photo
  and its edited copy.
- It skips what is in folders named \`Recently Deleted\`, \`thumbnails\`, \`Lightroom Catalog\`, \`@eaDir\` or \`@__thumb\`.
- \`${MANIFEST}\` lists every photo and video that Winnow could read, with your decision.

Don't edit the files in these folders. On the same drive as your exports they take no extra space, because they are the
same files, and an edit would change the export too. You can delete these folders once everything is imported.
`
}

function section({ name, source: { kind }, mediaFiles, items }: PlannedFolder, output: string, platform: string): string {
  const quoted = (text: string) => quote(text, platform)
  const log = `--log-file=${join(output, importLog(name))}`
  const command = `immich-go ${COMMANDS[kind]} --server=<URL> --api-key=<KEY> ${quoted(log)} ${quoted(join(output, name))}`
  const tag = kind === 'google-takeout' ? `\nEverything in it gets the tag \`${name}\` in Immich.\n` : ''
  return `## \`${name}\`

${KINDS[kind]} with ${amount(mediaFiles, 'photo or video file', 'photo and video files')}, ${items.toLocaleString('en-US')} of them different.
${tag}
\`\`\`${platform === 'win32' ? 'powershell' : 'sh'}
${command}
\`\`\`
`
}

function amount(number: number, one: string, many: string): string {
  return `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`
}

/** One argument of a command, whatever is in it. PowerShell takes curly quotes for straight ones. */
function quote(text: string, platform: string): string {
  return platform === 'win32' ? `'${text.replace(/['‘’‚‛]/g, '$&$&')}'` : `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * Why immich-go or a command line couldn't be given this path. Null if they can. immich-go looks for folders that match
 * a path with one of these characters, even if there is one with exactly this name.
 */
export function unusablePath(path: string, platform = process.platform): string | null {
  const wildcards = platform === 'win32' ? /[*?[]/ : /[*?[\\]/
  const found = wildcards.exec(path)?.[0]
  if (found) return `Its path has a “${found}” in it, which immich-go can’t handle.`
  return /\p{Cc}/u.test(path) ? 'Its path has a line break or another control character in it.' : null
}
