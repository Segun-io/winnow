// The ways Google Takeout names the JSON file of a photo or video, and a file or more for each: the `takeout-names`
// source. The rules are those of immich-go's Google Photos matchers and of its notes on Takeout
// (https://github.com/simulot/immich-go/blob/main/docs/misc/google-takeout.md). The names are made up.

/** How many UTF-16 code units Google keeps of a JSON's name, not counting a number and `.json`. */
export const SIDECAR_NAME_LENGTH = 46
/** What Google has added to a file's name to name its JSON since late 2024, before cutting it. */
export const SUPPLEMENTAL = '.supplemental-metadata'

/** How a file leads to its JSON, by the name of the rule in `expected.json`. */
export const SIDECAR_RULES = {
  exact: '`<file>.json`, for a file whose name has at most 46 characters',
  supplemental: '`<file>.supplemental-metadata.json`',
  'supplemental-cut': 'the same, cut to 46 characters before `.json`: `<file>.supplemental-me.json`, `<file>.s.json`',
  'name-cut': 'the first 46 characters of a longer file name, then `.json`, wherever that falls: `….jp.json`, `…..json`',
  numbered: 'the number of a file with the name of another moves to the end: `a(1).jpg` has `a.jpg(1).json`',
  'numbered-supplemental': '`a(1).jpg` has `a.jpg.supplemental-metadata(1).json`',
  'numbered-supplemental-cut': '`a(1).png` has `a.png.supplemental-me(1).json`: the number is not counted in the 46',
  'numbered-name-cut': '`<long name>(1).jpg` has `<first 46 characters of long name.jpg>(1).json`',
  'number-in-title': 'a number that was in the name when it was uploaded stays where it is: `a(2).jpg.supplemental-metadata.json`',
  'title-without-extension': 'uploaded under a name with no extension: `123.jpg` has `123.supplemental-metadata.json`',
  'pair-video': "the video of a Live Photo or Motion Photo has no JSON, and takes the still's: `a.HEIC.supplemental-metadata.json`",
  edited: "an edited copy has no JSON, and takes the original's. Its suffix is in the account's language, and can be cut",
  'shared-cut': "a numbered file whose JSON was not written takes that of the file without the number, if its name was cut",
  none: 'no JSON, so the date comes from the file itself',
} as const

export type SidecarRule = keyof typeof SIDECAR_RULES

export interface NamedFile {
  rule: SidecarRule
  name: string
  /** The JSON in the same folder that describes it, or null. */
  sidecar: string | null
  /** The name it was uploaded with, which is the JSON's `title`, when that isn't `name`. */
  title?: string
  /** The name of the still or original it is decided with, which comes before it in the list. */
  partOf?: string
}

const longName = 'signal-2023-01-16-10-11-12-131-attachment-123'
const uuidName = 'original_11111111-2222-4333-8444-555555555555_'
// 23 emoji of two code units each, so the cut falls after the last of them.
const emoji = '🌅🌊🏖🐚🦀🐠🐬🚢🌴🍉🍦🥥🍹🎣🏄🤿🚤🛶🪁🌞🌈🦩🐢'

/** All in one year folder, as they would be, so that a rule that is too loose takes the JSON of a neighbor. */
export const NAMED_FILES: NamedFile[] = [
  { rule: 'exact', name: 'IMG_4001.jpg', sidecar: 'IMG_4001.jpg.json' },
  { rule: 'exact', name: 'PXL_20230102_101112131.MP~2.jpg', sidecar: 'PXL_20230102_101112131.MP~2.jpg.json' },
  // 46 characters: there is no room for any of `.supplemental-metadata`, so both ways of naming give this.
  {
    rule: 'exact',
    name: 'Screenshot_20230111-101112_com.example.app.png',
    sidecar: 'Screenshot_20230111-101112_com.example.app.png.json',
  },

  { rule: 'supplemental', name: 'IMG_4002.jpg', sidecar: 'IMG_4002.jpg.supplemental-metadata.json' },

  { rule: 'supplemental-cut', name: 'MVIMG_20230106_101112.jpg', sidecar: 'MVIMG_20230106_101112.jpg.supplemental-metadat.json' },
  { rule: 'supplemental-cut', name: 'Screenshot_20230105-101112.png', sidecar: 'Screenshot_20230105-101112.png.supplemental-me.json' },
  {
    rule: 'supplemental-cut',
    name: 'IMG_20230107_101113_BURST002_COVER~2_wid.jpg',
    sidecar: 'IMG_20230107_101113_BURST002_COVER~2_wid.jpg.s.json',
  },
  // Only the dot is left. No public example shows this one: it is what the cut gives for a name of 45 characters.
  {
    rule: 'supplemental-cut',
    name: 'IMG_20230107_101112_BURST001_COVER~2_wide.jpg',
    sidecar: 'IMG_20230107_101112_BURST001_COVER~2_wide.jpg..json',
  },

  // 47 to 51 characters: the cut falls in the extension, on its dot, right before it, and in the name.
  {
    rule: 'name-cut',
    name: 'signal-2023-01-14-10-11-12-131-attachment-1.jpg',
    sidecar: 'signal-2023-01-14-10-11-12-131-attachment-1.jp.json',
  },
  {
    rule: 'name-cut',
    name: 'signal-2023-01-15-10-11-12-131-attachment-12.jpg',
    sidecar: 'signal-2023-01-15-10-11-12-131-attachment-12.j.json',
  },
  { rule: 'name-cut', name: `${longName}.jpg`, sidecar: `${longName}..json` },
  {
    rule: 'name-cut',
    name: 'signal-2023-01-17-10-11-12-131-attachment-1234.jpg',
    sidecar: 'signal-2023-01-17-10-11-12-131-attachment-1234.json',
  },
  {
    rule: 'name-cut',
    name: 'Screenshot_2023-01-18-10-11-12-131_com.example1.jpg',
    sidecar: 'Screenshot_2023-01-18-10-11-12-131_com.example.json',
  },
  // Characters are counted, not bytes: each of these letters with an accent is one character and two bytes.
  {
    rule: 'name-cut',
    name: 'déjeuner-sur-la-terrasse-à-côté-de-la-mer-l-été.jpg',
    sidecar: 'déjeuner-sur-la-terrasse-à-côté-de-la-mer-l-ét.json',
  },
  // And as UTF-16 counts them: each of these emoji is two.
  { rule: 'name-cut', name: `${emoji}1.jpg`, sidecar: `${emoji}.json` },

  { rule: 'exact', name: 'IMG_4010.jpg', sidecar: 'IMG_4010.jpg.json' },
  { rule: 'numbered', name: 'IMG_4010(1).jpg', sidecar: 'IMG_4010.jpg(1).json', title: 'IMG_4010.jpg' },
  { rule: 'numbered', name: 'IMG_4010(2).jpg', sidecar: 'IMG_4010.jpg(2).json', title: 'IMG_4010.jpg' },

  { rule: 'supplemental', name: 'IMG_4011.JPG', sidecar: 'IMG_4011.JPG.supplemental-metadata.json' },
  {
    rule: 'numbered-supplemental',
    name: 'IMG_4011(1).JPG',
    sidecar: 'IMG_4011.JPG.supplemental-metadata(1).json',
    title: 'IMG_4011.JPG',
  },

  { rule: 'supplemental-cut', name: 'Screenshot_20230108-101112.png', sidecar: 'Screenshot_20230108-101112.png.supplemental-me.json' },
  {
    rule: 'numbered-supplemental-cut',
    name: 'Screenshot_20230108-101112(1).png',
    sidecar: 'Screenshot_20230108-101112.png.supplemental-me(1).json',
    title: 'Screenshot_20230108-101112.png',
  },

  {
    rule: 'numbered-name-cut',
    name: 'signal-2023-01-14-10-11-12-131-attachment-1(1).jpg',
    sidecar: 'signal-2023-01-14-10-11-12-131-attachment-1.jp(1).json',
    title: 'signal-2023-01-14-10-11-12-131-attachment-1.jpg',
  },

  // Not the second `IMG_4020.jpg`: its JSON would be `IMG_4020.jpg.supplemental-metadata(2).json`.
  { rule: 'number-in-title', name: 'IMG_4020(2).jpg', sidecar: 'IMG_4020(2).jpg.supplemental-metadata.json' },

  {
    rule: 'title-without-extension',
    name: '4040404040404040404.jpg',
    sidecar: '4040404040404040404.supplemental-metadata.json',
    title: '4040404040404040404',
  },

  // A Live Photo from an iPhone. Google writes one JSON, for the still.
  { rule: 'supplemental', name: 'IMG_4050.HEIC', sidecar: 'IMG_4050.HEIC.supplemental-metadata.json' },
  { rule: 'pair-video', name: 'IMG_4050.MP4', sidecar: 'IMG_4050.HEIC.supplemental-metadata.json', partOf: 'IMG_4050.HEIC' },
  // A video that has a JSON keeps it, with a still of its name next to it or not.
  { rule: 'supplemental', name: 'IMG_4051.jpg', sidecar: 'IMG_4051.jpg.supplemental-metadata.json' },
  { rule: 'supplemental', name: 'IMG_4051.mp4', sidecar: 'IMG_4051.mp4.supplemental-metadata.json', partOf: 'IMG_4051.jpg' },
  // The second pair of a name: its video goes with the second still, not with the first.
  { rule: 'supplemental', name: 'IMG_4052.jpg', sidecar: 'IMG_4052.jpg.supplemental-metadata.json' },
  {
    rule: 'numbered-supplemental',
    name: 'IMG_4052(1).jpg',
    sidecar: 'IMG_4052.jpg.supplemental-metadata(1).json',
    title: 'IMG_4052.jpg',
  },
  {
    rule: 'pair-video',
    name: 'IMG_4052(1).mp4',
    sidecar: 'IMG_4052.jpg.supplemental-metadata(1).json',
    partOf: 'IMG_4052(1).jpg',
  },

  // The account's language is French.
  { rule: 'supplemental', name: 'IMG_4030.jpg', sidecar: 'IMG_4030.jpg.supplemental-metadata.json' },
  { rule: 'edited', name: 'IMG_4030-modifié.jpg', sidecar: 'IMG_4030.jpg.supplemental-metadata.json', partOf: 'IMG_4030.jpg' },
  { rule: 'exact', name: 'IMG_4031.jpg', sidecar: 'IMG_4031.jpg.json' },
  { rule: 'edited', name: 'IMG_4031-modifié.jpg', sidecar: 'IMG_4031.jpg.json', partOf: 'IMG_4031.jpg' },
  { rule: 'supplemental-cut', name: 'Screenshot_20230109-101112.png', sidecar: 'Screenshot_20230109-101112.png.supplemental-me.json' },
  {
    rule: 'edited',
    name: 'Screenshot_20230109-101112-modifié.png',
    sidecar: 'Screenshot_20230109-101112.png.supplemental-me.json',
    partOf: 'Screenshot_20230109-101112.png',
  },
  // Google cuts a file's own name too, to 51 characters: here in the middle of the suffix.
  { rule: 'edited', name: `${longName}-m.jpg`, sidecar: `${longName}..json`, partOf: `${longName}.jpg` },
  {
    rule: 'edited',
    name: '4040404040404040404-modifié.jpg',
    sidecar: '4040404040404040404.supplemental-metadata.json',
    partOf: '4040404040404040404.jpg',
  },

  // The JSON of the second would be `…_(1).json`, but only this one is there.
  { rule: 'name-cut', name: `${uuidName}A.jpg`, sidecar: `${uuidName}.json` },
  { rule: 'shared-cut', name: `${uuidName}A(1).jpg`, sidecar: `${uuidName}.json`, title: `${uuidName}A.jpg` },

  { rule: 'none', name: 'IMG_4060.jpg', sidecar: null },
  // The JSON of the file without the number is not its own, as the name wasn't cut.
  { rule: 'exact', name: 'IMG_4061.jpg', sidecar: 'IMG_4061.jpg.json' },
  { rule: 'none', name: 'IMG_4061(1).jpg', sidecar: null },
  // Nor is a JSON with a number that of the file without one: see ORPHAN_SIDECARS.
  { rule: 'none', name: 'IMG_4062.jpg', sidecar: null },
  // One digit apart.
  { rule: 'exact', name: 'PXL_20230110_101112132.jpg', sidecar: 'PXL_20230110_101112132.jpg.json' },
  { rule: 'none', name: 'PXL_20230110_101112131.jpg', sidecar: null },
]

/** JSON files whose photo isn't in the folder: it was deleted, or is in a part of the export that wasn't extracted. */
export const ORPHAN_SIDECARS = [{ sidecar: 'IMG_4062.jpg(1).json', title: 'IMG_4062.jpg' }]
