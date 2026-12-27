import { mainStill } from './items'
import { mediaType, withoutExtension } from './media-types'

/** Google cuts the name of a photo's JSON to this many UTF-16 code units, not counting a number and `.json`. */
export const SIDECAR_NAME_LENGTH = 46
/** What it has added to the photo's name since late 2024, before cutting it. */
const SUPPLEMENTAL = '.supplemental-metadata'

export interface SidecarMatch {
  /** The names of the JSON files that describe the file. Several if there is one in each of Google's ways to name it. */
  sidecars: string[]
  /**
   * How they were found: by the file's own name, or by that of another file, which they are shared with. That is the
   * still of a video, the file without the number, or the original of an edited copy.
   */
  through: 'own' | 'still' | 'unnumbered' | 'original'
  /** The name of the file that this one is an edited copy of. */
  editedFrom: string | null
}

export interface SidecarMatches {
  /** By the name of the media file. */
  matches: Map<string, SidecarMatch>
  /** The JSON files that could be about more than one of the media files, and are matched with none. */
  unclear: Set<string>
}

/** A name that a photo may have been uploaded with, and the number it got if the folder had that name already. */
interface Title {
  name: string
  /** Such as `(1)`, or empty. */
  number: string
}

/**
 * Finds the JSON files of the photos and videos in one folder of a Google Takeout, by their names only. The rules are
 * those that #7 found. A file whose JSON could be that of another one is left without any.
 *
 * @param mediaNames The names of all photos and videos in the folder.
 * @param sidecarNames Those of the JSON files that describe one, or that are damaged and may do so. No others: any name
 * here keeps its file from being taken for a copy of another.
 */
export function matchSidecars(mediaNames: string[], sidecarNames: string[]): SidecarMatches {
  // Some systems store `é` as two characters. But a folder can have a file for each form, and then the form matters.
  const form = [mediaNames, sidecarNames].every((names) => new Set(names.map(normalize)).size === names.length)
    ? normalize
    : (name: string) => name
  // Sorted, because the folder can be listed in any order.
  const realMedia = new Map([...mediaNames].sort().map((name) => [form(name), name]))
  const realSidecars = new Map(sidecarNames.map((name) => [form(name), name]))
  const media = [...realMedia.keys()]
  const unclear = new Set<string>()

  // Long names that differ only at the end are cut to the same.
  const titlesByCut = new Map<string, Set<string>>()
  for (const { name } of media.flatMap((name) => titlesOf(...split(name)))) {
    for (const start of cuts(name)) titlesByCut.set(start, (titlesByCut.get(start) ?? new Set()).add(name))
  }

  /** The JSON files that have been named after this title. */
  const ofTitle = ({ name, number }: Title): string[] | 'unclear' => {
    const found: string[] = []
    let isUnclear = false
    for (const start of cuts(name)) {
      const sidecar = `${start}${number}.json`
      if (!realSidecars.has(sidecar)) continue
      const titles = [...(titlesByCut.get(start) ?? [])]
      // An edited copy has no JSON, so its original can still have this one. Unless there are more, and one is the copy's.
      const original = titles.find((title) => titles.every((other) => other === title || isEditedCopy(other, title)))
      if (titles.length > 1 && (original === undefined || realSidecars.has(`${start}(1).json`))) {
        isUnclear = true
        unclear.add(sidecar)
      } else if (titles.length <= 1 || original === name) found.push(sidecar)
    }
    return isUnclear ? 'unclear' : found
  }

  const byFullName = new Map(media.map((name) => [name, combine(titlesOf(...split(name)).map(ofTitle))]))
  const withStem = Map.groupBy(media, withoutExtension)

  /** Those of a file that was uploaded under a name without an extension, which it got from Google. */
  const byStem = (file: string): string[] | 'unclear' => {
    const stem = withoutExtension(file)
    // A longer one is cut before the extension, so its JSON has the same name as with it.
    if (mediaType(stem) !== null || stem.length >= SIDECAR_NAME_LENGTH) return []
    const found = [...new Set(titlesOf(stem, '').flatMap(sidecarNamesOf))].filter((name) => realSidecars.has(name))
    if (found.length === 0) return []
    const candidates = withStem.get(stem)!.filter((name) => byFullName.get(name)!.length === 0)
    // The video of a Live Photo shares what the still has.
    const stills = candidates.filter((name) => mediaType(name) === 'photo')
    if (stills.length > 0 && !stills.includes(file)) return []
    if (stills.length === 1 || candidates.length === 1) return found
    for (const name of found) unclear.add(name)
    return 'unclear'
  }

  /** Null if the file has none. */
  const find = (file: string): SidecarMatch | 'unclear' | null => {
    let own = byFullName.get(file)!
    if (own.length === 0) own = byStem(file)
    if (own === 'unclear') return 'unclear'
    if (own.length > 0) return { sidecars: own, through: 'own', editedFrom: null }

    if (mediaType(file) === 'video') {
      const still = mainStill(withStem.get(withoutExtension(file))!.map((path) => ({ path })))
      const match = still ? find(still.path) : null
      if (match === 'unclear') return 'unclear'
      if (match) return { ...match, through: 'still', editedFrom: null }
    }

    const { name: unnumbered, number } = splitNumber(...split(file))
    if (number) {
      // Google doesn't write a JSON for each of them if the name was cut.
      const shared = unnumbered.length > SIDECAR_NAME_LENGTH ? ofTitle({ name: unnumbered, number: '' }) : []
      if (shared === 'unclear') return 'unclear'
      if (shared.length > 0) return { sidecars: shared, through: 'unnumbered', editedFrom: null }
      // It is the second photo of a name that isn't an edited copy's.
      if (byFullName.get(unnumbered)?.length) return null
    }

    const original = originalOf(file, realMedia)
    const match = original === null ? null : find(original)
    if (match === null || match === 'unclear') return match
    return { ...match, through: 'original', editedFrom: original }
  }

  const matches = new Map<string, SidecarMatch>()
  for (const file of media) {
    const match = find(file)
    if (match === null || match === 'unclear') continue
    matches.set(realMedia.get(file)!, {
      sidecars: match.sidecars.map((name) => realSidecars.get(name)!).sort(),
      through: match.through,
      editedFrom: match.editedFrom === null ? null : realMedia.get(match.editedFrom)!,
    })
  }
  return { matches, unclear: new Set([...unclear].map((name) => realSidecars.get(name)!)) }
}

function normalize(name: string): string {
  return name.normalize('NFC')
}

function cut(name: string): string {
  return name.slice(0, SIDECAR_NAME_LENGTH)
}

/** The two starts that the name of its JSON can have. They are the same for a long name. */
function cuts(title: string): Set<string> {
  return new Set([cut(title), cut(title + SUPPLEMENTAL)])
}

function sidecarNamesOf({ name, number }: Title): string[] {
  return [...cuts(name)].map((start) => `${start}${number}.json`)
}

function split(file: string): [stem: string, extension: string] {
  const stem = withoutExtension(file)
  return [stem, file.slice(stem.length)]
}

/** `a(1).jpg` is the second file with the name `a.jpg`. */
function splitNumber(stem: string, extension: string): Title {
  const [, start, number] = /^(.+)(\(\d+\))$/s.exec(stem) ?? []
  return start === undefined ? { name: stem + extension, number: '' } : { name: start + extension, number: number! }
}

/** The number may be Google's, or have been in the name before. */
function titlesOf(stem: string, extension: string): Title[] {
  const file = stem + extension
  const numbered = splitNumber(stem, extension)
  const asIs = { name: file, number: '' }
  if (!numbered.number) return [asIs]
  // If the cut takes the number off, what is left is the name of the JSON of the first file.
  return cut(file) === cut(numbered.name) ? [numbered] : [asIs, numbered]
}

/** Whether the name is `<original>-<anything>.<same extension>`. The word is in the account's language, and can be cut. */
function isEditedCopy(name: string, original: string): boolean {
  const [stem, extension] = split(original)
  return name.startsWith(`${stem}-`) && split(name)[1] === extension
}

/** The file with the longest name that this can be an edited copy of. The number goes last: `a-edited(1).jpg` is that of
 * `a(1).jpg`. */
function originalOf(file: string, media: ReadonlyMap<string, string>): string | null {
  const { name, number } = splitNumber(...split(file))
  const [stem, extension] = split(name)
  for (let dash = stem.lastIndexOf('-'); dash > 0; dash = stem.lastIndexOf('-', dash - 1)) {
    const original = stem.slice(0, dash) + number + extension
    if (media.has(original)) return original
  }
  return null
}

function combine(results: (string[] | 'unclear')[]): string[] | 'unclear' {
  return results.includes('unclear') ? 'unclear' : (results as string[][]).flat()
}
