// The smallest HEIC (ISO/IEC 23008-12) that holds one HEVC picture and its EXIF.

interface HeicParts {
  /** One HEVC frame as an Annex B stream, as ffmpeg's `hevc` format writes it. */
  hevc: Buffer
  /** Starts with `Exif\0\0`, as in a JPEG. */
  exif: Buffer
  width: number
  height: number
}

export function wrapHeic({ hevc, exif, width, height }: HeicParts): Buffer {
  const nals = splitNals(hevc)
  const parameterSets = nals.filter((nal) => nalType(nal) >= 32 && nalType(nal) <= 34) // VPS, SPS, PPS
  const image = Buffer.concat(nals.filter((nal) => nalType(nal) < 32).map((nal) => Buffer.concat([u32(nal.length), nal])))
  // The item starts with the offset of the TIFF header, which follows `Exif\0\0`.
  const exifItem = Buffer.concat([u32(6), exif])

  const ftyp = box('ftyp', ascii('heic'), u32(0), ascii('mif1heic'))
  const meta = (dataStart: number) =>
    fullBox(
      'meta',
      0,
      fullBox('hdlr', 0, u32(0), ascii('pict'), Buffer.alloc(13)),
      fullBox('pitm', 0, u16(1)),
      fullBox('iinf', 0, u16(2), itemInfo(1, 'hvc1'), itemInfo(2, 'Exif', 1)),
      // Item 2 describes item 1.
      fullBox('iref', 0, box('cdsc', u16(2), u16(1), u16(1))),
      box(
        'iprp',
        box(
          'ipco',
          decoderConfig(parameterSets),
          fullBox('ispe', 0, u32(width), u32(height)),
          fullBox('pixi', 0, u8(3, 8, 8, 8)),
        ),
        // Item 1 has properties 1 (marked essential), 2 and 3.
        fullBox('ipma', 0, u32(1), u16(1), u8(3, 0x81, 2, 3)),
      ),
      fullBox(
        'iloc',
        0,
        u8(0x44, 0),
        u16(2),
        itemLocation(1, dataStart, image.length),
        itemLocation(2, dataStart + image.length, exifItem.length),
      ),
    )
  const dataStart = ftyp.length + meta(0).length + 8
  return Buffer.concat([ftyp, meta(dataStart), box('mdat', image, exifItem)])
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
