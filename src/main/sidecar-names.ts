import { mainStill } from './items'
import { mediaType, withoutExtension } from './media-types'

/** Google cuts the name of a photo's JSON to this many UTF-16 code units, not counting a number and `.json`. */
export const SIDECAR_NAME_LENGTH = 46
/** It cuts the name of the photo itself to this many, with the extension but not counting a number. */
const FILE_NAME_LENGTH = 51
/** What it has added to the photo's name since late 2024, before cutting it. */
const SUPPLEMENTAL = '.supplemental-metadata'

/** A JSON file that describes a photo or video, or that is damaged and may do so. */
export interface Sidecar {
  name: string
  /** The name that the photo was uploaded with, by the content of the JSON. Null if it doesn't say. */
  title: string | null
}

export interface SidecarMatch {
  /** The names of the JSON files that describe the file. Several if there is one in each of Google's ways to name it. */
  sidecars: string[]
  /**
   * How they were found: by the file's own name, or by that of another file, which they are shared with. That is the
   * still of a video, the file without the number, or the original of an edited copy.
   */
  through: 'own' | 'still' | 'unnumbered' | 'original'
  /** The name of that other file. Null if the JSON is the file's own. */
  sharedFrom: string | null
}

export interface SidecarMatches {
  /** By the name of the media file. */
  matches: Map<string, SidecarMatch>
  /** The JSON files whose name fits a media file, but that can be about another one, here or not. No file has them. */
  unclear: Set<string>
}

/** A name that a photo may have been uploaded with, and the number it got if the folder had that name already. */
interface Title {
  name: string
  /** Such as `(1)`, or empty. */
  number: string
}

/**
 * Finds the JSON files of the photos and videos in one folder of a Google Takeout. The rules are those that #7 found,
 * and go by names. The titles in the JSON files only ever rule a match out: they are needed where a name was cut.
 *
 * Any file can be missing, because it was deleted or is in a part of the export that wasn't extracted. So that a name
 * fits no other file in the folder proves nothing by itself. What can be about another one is left out.
 *
 * @param mediaNames The names of all photos and videos in the folder.
 * @param sidecars No JSON files that are about anything else: any name here keeps its file from sharing that of another.
 */
export function matchSidecars(mediaNames: string[], sidecars: Sidecar[]): SidecarMatches {
  // Some systems store `é` as two characters. But a folder can have a file for each form, and then the form matters.
  const form = [mediaNames, sidecars.map(({ name }) => name)].every((names) => new Set(names.map(normalize)).size === names.length)
    ? normalize
    : (name: string) => name
  // Sorted, because the folder can be listed in any order.
  const realMedia = new Map([...mediaNames].sort().map((name) => [form(name), name]))
  const realSidecars = new Map(sidecars.map((sidecar) => [form(sidecar.name), sidecar]))
  const media = [...realMedia.keys()]
  const unclear = new Set<string>()

  /** The JSON files by the start of their name, each with what follows it. `a(1).json` can be `a` and `(1)`, or `a(1)`. */
  const byStart = new Map<string, { sidecar: string; number: string }[]>()
  for (const sidecar of realSidecars.keys()) {
    const start = sidecar.slice(0, -'.json'.length)
    const numbered = splitNumber(start, '')
    for (const { name, number } of numbered.number ? [{ name: start, number: '' }, numbered] : [numbered]) {
      byStart.set(name, [...(byStart.get(name) ?? []), { sidecar, number }])
    }
  }
  /** The photos and videos that may have been uploaded under names with the same start. */
  const titlesByStart = new Map<string, Set<string>>()
  for (const { name } of media.flatMap((file) => titlesOf(...split(file)))) {
    for (const start of cuts(name)) titlesByStart.set(start, (titlesByStart.get(start) ?? new Set()).add(name))
  }
  const fits = (sidecar: string, name: string) => {
    const { title } = realSidecars.get(sidecar)!
    // Up to this length, the JSON's own name has all of it.
    return name.length <= SIDECAR_NAME_LENGTH || title === null || isTitleOf(title, name)
  }
  /** Those named after an upload with this name, whatever number it got. */
  const ofUploads = (name: string) =>
    [...cuts(name)].flatMap((start) => byStart.get(start) ?? []).filter(({ sidecar }) => fits(sidecar, name))
  const hasOneTitle = (start: string, name: string) =>
    [...titlesByStart.get(start)!].every((other) => other === name) &&
    (byStart.get(start) ?? []).every(({ sidecar }) => fits(sidecar, name))

  /** The JSON files that have been named after this title. */
  const ofTitle = ({ name, number }: Title): string[] | 'unclear' => {
    const found: string[] = []
    let isUnclear = false
    for (const start of cuts(name)) {
      const sidecar = `${start}${number}.json`
      if (!realSidecars.has(sidecar)) continue
      const fitting = [...titlesByStart.get(start)!].filter((other) => fits(sidecar, other))
      // Names that are cut to the same are numbered together, so there the number isn't that of the file.
      const [title] = fitting
      const isClear =
        title !== undefined && fitting.length === 1 && (!number || title.length <= SIDECAR_NAME_LENGTH || hasOneTitle(start, title))
      if (!isClear) unclear.add(sidecar)
      if (!fitting.includes(name)) continue
      if (unclear.has(sidecar)) isUnclear = true
      else found.push(sidecar)
    }
    return isUnclear ? 'unclear' : found
  }

  // `a.jpg(1).json` is that of `a(1).jpg`, or of `a.jpg(1).jpg` if that was uploaded without the last extension.
  for (const file of media) {
    const stem = withoutExtension(file)
    const { name, number } = splitNumber(stem, '')
    if (!number || mediaType(name) === null || !realSidecars.has(`${stem}.json`)) continue
    if (!titlesOf(...split(file)).flatMap(sidecarNamesOf).some((sidecar) => realSidecars.has(sidecar))) unclear.add(`${stem}.json`)
  }
  const byFullName = new Map(media.map((name) => [name, combine(titlesOf(...split(name)).map(ofTitle))]))
  const isClaiming = (file: string) => byFullName.get(file) !== 'unclear' && byFullName.get(file)!.length > 0
  const claimed = new Set(media.filter(isClaiming).flatMap((file) => byFullName.get(file)!))
  const withStem = Map.groupBy(media, withoutExtension)

  /** Those of a file that was uploaded under a name without an extension, which it got from Google. */
  const byStem = (file: string): string[] | 'unclear' => {
    const stem = withoutExtension(file)
    // A longer one is cut before the extension, so its JSON has the same name as with it.
    if (stem.length >= SIDECAR_NAME_LENGTH) return []
    const titles = titlesOf(stem, '').filter(({ name }) => mediaType(name) === null)
    const found = [...new Set(titles.flatMap(sidecarNamesOf))].filter((name) => realSidecars.has(name) && !claimed.has(name))
    if (found.length === 0) return []
    const candidates = withStem.get(stem)!.filter((name) => !isClaiming(name))
    // The video of a Live Photo shares what the still has.
    const stills = candidates.filter((name) => mediaType(name) === 'photo')
    if (stills.length > 0 && !stills.includes(file)) return []
    if (!found.some((name) => unclear.has(name)) && (stills.length === 1 || candidates.length === 1)) return found
    for (const name of found) unclear.add(name)
    return 'unclear'
  }

  const own = new Map(
    media.map((file) => {
      const found = byFullName.get(file)!
      return [file, found.length === 0 ? byStem(file) : found]
    }),
  )

  const originals = new Set(media.map((file) => originalOf(file, realMedia)))

  /** Null if the file has none. */
  const find = (file: string): SidecarMatch | null => {
    const found = own.get(file)!
    if (found === 'unclear') return null
    if (found.length > 0) return { sidecars: found, through: 'own', sharedFrom: null }
    const share = (other: string | undefined, through: SidecarMatch['through']) => {
      const match = other === undefined ? null : find(other)
      return match && { sidecars: match.sidecars, through, sharedFrom: other! }
    }

    const titles = titlesOf(...split(file))
    // Another upload with its name has a JSON, so its own is missing, and it is neither half nor copy of another file.
    const isUpload = titles.some(({ name }) => ofUploads(name).length > 0)
    if (mediaType(file) === 'video') {
      const still = isUpload ? undefined : mainStill(withStem.get(withoutExtension(file))!.map((path) => ({ path })))
      const match = share(still?.path, 'still')
      if (match) return match
    }

    const { name: unnumbered, number } = splitNumber(...split(file))
    if (number) {
      // If the name was cut, Google may write one JSON for all of them. Not if there is one with a number.
      const start = cut(unnumbered)
      const isShared =
        unnumbered.length > SIDECAR_NAME_LENGTH &&
        hasOneTitle(start, unnumbered) &&
        byStart.get(start)?.every((sidecar) => !sidecar.number) &&
        own.get(unnumbered)?.includes(`${start}.json`)
      // Otherwise it is the second photo of a name, or an edited copy of one of them. Nothing says of which.
      return isShared ? share(unnumbered, 'unnumbered') : null
    }

    // Google makes edited copies of uploads. So this isn't one if it has a copy itself, and nor is what it is a copy of.
    if (isUpload || ofUploads(withoutExtension(file)).length > 0 || originals.has(file)) return null
    const original = originalOf(file, realMedia)
    const isOfUpload = original !== undefined && ['own', 'still'].includes(find(original)?.through ?? '')
    return isOfUpload ? share(original, 'original') : null
  }

  const matches = new Map<string, SidecarMatch>()
  for (const file of media) {
    const match = find(file)
    if (match === null) continue
    matches.set(realMedia.get(file)!, {
      sidecars: match.sidecars.map((name) => realSidecars.get(name)!.name).sort(),
      through: match.through,
      sharedFrom: match.sharedFrom === null ? null : realMedia.get(match.sharedFrom)!,
    })
  }
  return { matches, unclear: new Set([...unclear].map((name) => realSidecars.get(name)!.name)) }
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

/** Whether a photo that was uploaded with this title can have got this name, without its number. */
function isTitleOf(title: string, name: string): boolean {
  const [stem, extension] = split(name)
  const hasExtension = mediaType(title) !== null
  const [titleStem, titleExtension] = hasExtension ? split(title) : [title, extension]
  if (titleExtension.toLowerCase() !== extension.toLowerCase()) return false
  // Google replaces what some systems don't allow in a name, such as `:` and `?`.
  const [wanted, actual] = [titleStem, stem].map((text) => normalize(text).replace(/[^\p{L}\p{N}]+/gu, '_')) as [string, string]
  return wanted === actual || (name.length === FILE_NAME_LENGTH && wanted.startsWith(actual.replace(/_$/, '')))
}

/**
 * The file that this one is an edited copy of, if it is one: `<original>-<word>.<same extension>`. The word is in the
 * account's language, and can be cut. It has no digits: `a-2.jpg` is rather a photo next to `a.jpg`. And no dash:
 * `a-b-edited.jpg` is a copy of `a-b.jpg`, also when that isn't here.
 */
function originalOf(file: string, media: ReadonlyMap<string, string>): string | undefined {
  const [, start, extension] = /^(.+)-[\p{L}\p{M} ]+(\.[^.]+)$/su.exec(file) ?? []
  return start !== undefined && media.has(start + extension) ? start + extension : undefined
}

function combine(results: (string[] | 'unclear')[]): string[] | 'unclear' {
  return results.includes('unclear') ? 'unclear' : (results as string[][]).flat()
}
