import type { FileHandle } from 'node:fs/promises'

/** Real files need a few dozen. A damaged or hostile one can have millions, each of which takes a read. */
const MAX_BOXES = 1000

/** Where the content of a box is in the file. */
export interface Range {
  start: number
  end: number
}

/** Reads the nested boxes that MP4, MOV and the formats made from them consist of: a size, a type and the content. */
export class Boxes {
  readonly #handle: FileHandle
  #visited = 0

  constructor(handle: FileHandle) {
    this.#handle = handle
  }

  /** Up to so many bytes from the start of a range. Fewer if it or the file ends before that. */
  async read({ start, end }: Range, length: number): Promise<Buffer> {
    const bytes = Buffer.alloc(Math.max(0, Math.min(length, end - start)))
    const { bytesRead } = await this.#handle.read(bytes, 0, bytes.length, start)
    return bytes.subarray(0, bytesRead)
  }

  /** The content of the first box of this type directly in the range. */
  async find(range: Range, type: string): Promise<Range | null> {
    for (let start = range.start; this.#visited < MAX_BOXES; ) {
      this.#visited += 1
      const header = await this.read({ start, end: range.end }, 16)
      if (header.length < 8) return null
      let headerSize = 8
      let size = header.readUInt32BE(0)
      if (size === 1 && header.length === 16) {
        headerSize = 16
        size = Number(header.readBigUInt64BE(8))
      } else if (size === 0) size = range.end - start // It is the last one.
      if (size < headerSize) return null
      const end = Math.min(start + size, range.end)
      if (header.toString('latin1', 4, 8) === type) return { start: start + headerSize, end }
      start = end
    }
    return null
  }
}
