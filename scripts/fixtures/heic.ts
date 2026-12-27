// The smallest HEICs (ISO/IEC 23008-12) that hold a picture, whole or in tiles, its EXIF and maybe a thumbnail.

export interface HevcPicture {
  /** One HEVC frame as an Annex B stream, as ffmpeg's `hevc` format writes it. */
  hevc: Buffer
  width: number
  height: number
}

interface HeicParts {
  /** Row by row. With more than one, they are all of one size, and the picture is a grid that refers to them. */
  tiles: HevcPicture[]
  columns: number
  /** Starts with `Exif\0\0`, as in a JPEG. */
  exif: Buffer
  /** Goes in an item of its own, as on iPhones. */
  thumbnail?: HevcPicture
}

interface Item {
  type: string
  data: Buffer
  /** Positions in the list of properties, counted from 1. An essential one has 0x80 added. */
  properties?: number[]
  /** What this item is to others, and the ids of those. */
  reference?: { type: string; to: number[] }
  hidden?: boolean
}

export function wrapHeic({ tiles, columns, exif, thumbnail }: HeicParts): Buffer {
  const properties: Buffer[] = []
  const addProperties = (...added: Buffer[]) => added.map((property) => properties.push(property))
  const addPicture = ({ hevc, width, height }: HevcPicture) => {
    const [config, ...rest] = addProperties(decoderConfig(parameterSets(hevc)), size(width, height), BITS_PER_CHANNEL)
    return [0x80 | config!, ...rest]
  }

  const [first] = tiles
  if (!first) throw new Error('A HEIC needs a picture')
  const { width, height } = first
  const ofTiles = addPicture(first)
  for (const { hevc } of tiles) {
    // They share one decoder configuration.
    if (!Buffer.concat(parameterSets(hevc)).equals(Buffer.concat(parameterSets(first.hevc)))) {
      throw new Error('The tiles were not encoded alike')
    }
  }

  // An item's id is its position, counted from 1. The first is the picture.
  // The EXIF starts with the offset of its TIFF header, which follows `Exif\0\0`.
  const exifItem: Item = { type: 'Exif', data: Buffer.concat([u32(6), exif]), reference: { type: 'cdsc', to: [1] }, hidden: true }
  const items: Item[] = []
  if (tiles.length === 1) {
    items.push({ type: 'hvc1', data: frame(first.hevc), properties: ofTiles }, exifItem)
  } else {
    const rows = tiles.length / columns
    const grid = Buffer.concat([u8(0, 0, rows - 1, columns - 1), u16(width * columns), u16(height * rows)])
    items.push(
      {
        type: 'grid',
        data: grid,
        properties: addProperties(size(width * columns, height * rows), BITS_PER_CHANNEL),
        reference: { type: 'dimg', to: tiles.map((_, index) => index + 3) },
      },
      exifItem,
      ...tiles.map(({ hevc }) => ({ type: 'hvc1', data: frame(hevc), properties: ofTiles, hidden: true })),
    )
  }
  if (thumbnail) {
    const properties = addPicture(thumbnail)
    items.push({ type: 'hvc1', data: frame(thumbnail.hevc), properties, reference: { type: 'thmb', to: [1] } })
  }

  const withId = items.map((item, index) => ({ ...item, id: index + 1 }))
  const described = withId.filter((item) => item.properties)
  const ftyp = box('ftyp', ascii('heic'), u32(0), ascii('mif1heic'))
  const meta = (dataStart: number) => {
    let offset = dataStart
    return fullBox(
      'meta',
      0,
      fullBox('hdlr', 0, u32(0), ascii('pict'), Buffer.alloc(13)),
      fullBox('pitm', 0, u16(1)),
      fullBox('iinf', 0, u16(items.length), ...withId.map(({ id, type, hidden }) => itemInfo(id, type, hidden ? 1 : 0))),
      fullBox(
        'iref',
        0,
        ...withId.flatMap(({ id, reference }) =>
          reference ? [box(reference.type, u16(id), u16(reference.to.length), ...reference.to.map(u16))] : [],
        ),
      ),
      box(
        'iprp',
        box('ipco', ...properties),
        fullBox(
          'ipma',
          0,
          u32(described.length),
          ...described.map(({ id, properties = [] }) => Buffer.concat([u16(id), u8(properties.length, ...properties)])),
        ),
      ),
      fullBox(
        'iloc',
        0,
        u8(0x44, 0),
        u16(items.length),
        ...withId.map(({ id, data }) => {
          offset += data.length
          return itemLocation(id, offset - data.length, data.length)
        }),
      ),
    )
  }
  const dataStart = ftyp.length + meta(0).length + 8
  return Buffer.concat([ftyp, meta(dataStart), box('mdat', ...items.map(({ data }) => data))])
}

/** VPS, SPS and PPS. */
function parameterSets(hevc: Buffer): Buffer[] {
  return splitNals(hevc).filter((nal) => nalType(nal) >= 32 && nalType(nal) <= 34)
}

/** The picture itself, each part after its length. */
function frame(hevc: Buffer): Buffer {
  const parts = splitNals(hevc).filter((nal) => nalType(nal) < 32)
  return Buffer.concat(parts.flatMap((nal) => [u32(nal.length), nal]))
}

function size(width: number, height: number): Buffer {
  return fullBox('ispe', 0, u32(width), u32(height))
}

function itemInfo(id: number, type: string, flags = 0): Buffer {
  return box('infe', u32((2 << 24) | flags), u16(id), u16(0), ascii(type), u8(0))
}

function itemLocation(id: number, offset: number, length: number): Buffer {
  return Buffer.concat([u16(id), u16(0), u16(1), u32(offset), u32(length)])
}

/** The `hvcC` box, for 8-bit 4:2:0. */
function decoderConfig(parameterSets: Buffer[]): Buffer {
  const sps = parameterSets.find((nal) => nalType(nal) === 33)
  if (!sps) throw new Error('No SPS in the HEVC stream')
  // Profile, tier and level: the 12 bytes after the NAL header and one byte of ids.
  const profile = withoutEmulationPrevention(sps).subarray(3, 15)
  return box(
    'hvcC',
    u8(1),
    profile,
    u8(0xf0, 0, 0xfc, 0xfd, 0xf8, 0xf8, 0, 0, 0x0f, parameterSets.length),
    ...parameterSets.map((nal) => Buffer.concat([u8(0x80 | nalType(nal)), u16(1), u16(nal.length), nal])),
  )
}

function nalType(nal: Buffer): number {
  return (nal.readUInt8(0) >> 1) & 0x3f
}

function splitNals(stream: Buffer): Buffer[] {
  // latin1 maps bytes to characters one to one. A start code can have an extra zero before it, and no NAL ends in one.
  return stream
    .toString('latin1')
    .split('\0\0\x01')
    .map((nal) => Buffer.from(nal.replace(/\0+$/, ''), 'latin1'))
    .filter((nal) => nal.length > 0)
}

function withoutEmulationPrevention(nal: Buffer): Buffer {
  return Buffer.from(nal.toString('latin1').replaceAll('\0\0\x03', '\0\0'), 'latin1')
}

function box(type: string, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  return Buffer.concat([u32(body.length + 8), ascii(type), body])
}

function fullBox(type: string, version: number, ...content: Buffer[]): Buffer {
  return box(type, u32(version << 24), ...content)
}

const ascii = (text: string) => Buffer.from(text, 'latin1')
const u8 = (...values: number[]) => Buffer.from(values)
function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2)
  buffer.writeUInt16BE(value)
  return buffer
}
function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

const BITS_PER_CHANNEL = fullBox('pixi', 0, u8(3, 8, 8, 8))
