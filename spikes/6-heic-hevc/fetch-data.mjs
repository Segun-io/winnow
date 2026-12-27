// Downloads the public sample files for spike #6 into a data directory OUTSIDE the repo.
// Usage: node fetch-data.mjs <dataDir>
// The files are untrusted data: nothing here runs them, and the directory holds nothing else.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Every file is pinned to a commit, so both machines time the same bytes.
export const SOURCES = [
  // repo, commit, licence, [path, local name, sha256]
  {
    repo: 'immich-app/test-assets',
    sha: 'ee92ed3e9e209a07a8a6ed5e7f78e58f73f04034',
    license: 'AGPL-3.0',
    files: [
      ['formats/heic/IMG_2682.heic', 'heic/immich-IMG_2682.heic'],
      ['formats/heic/10bit-HDR-Rec2020-HLG.hif', 'heic/immich-10bit-HDR-Rec2020-HLG.hif'],
      ['formats/motionphoto/samsung-one-ui-6.heic', 'heic/immich-samsung-one-ui-6.heic'],
      ['videos/train.mov', 'video/immich-train.mov'],
    ],
  },
  {
    repo: 'photoprism/photoprism',
    sha: '6b5bce44b3f22e43835151008ad28aa1f339e314',
    license: 'AGPL-3.0 (with PhotoPrism additional terms)',
    files: [
      ['assets/samples/iphone_15_pro.heic', 'heic/photoprism-iphone_15_pro.heic'],
      ['assets/samples/iphone_7.heic', 'heic/photoprism-iphone_7.heic'],
      ['pkg/media/video/testdata/quicktime-hvc1.mov', 'video/photoprism-quicktime-hvc1.mov'],
    ],
  },
  {
    repo: 'Exiv2/exiv2',
    sha: 'bb47d8c1adac89806402a87312189f1d43243b85',
    license: 'GPL-2.0-or-later',
    files: [
      ['test/data/IMG_3578.heic', 'heic/exiv2-IMG_3578.heic'],
      ['test/data/2021-02-13-1929.heic', 'heic/exiv2-2021-02-13-1929.heic'],
    ],
  },
  {
    repo: 'strukturag/libheif',
    sha: '12a259a5882dd99d45ec5fc77e296a3b620d1e2e',
    license: 'LGPL-3.0 (library) / MIT (examples)',
    files: [['examples/example.heic', 'heic/libheif-example.heic']],
  },
  {
    repo: 'bigcat88/pillow_heif',
    sha: '40f34d4f14516c958334044321c1472c33b4e817',
    license: 'BSD-3-Clause',
    files: [
      ['tests/images/heif_other/pug.heic', 'heic/pillowheif-pug.heic'],
      ['tests/images/heif_other/spatial_photo.heic', 'heic/pillowheif-spatial_photo.heic'],
      ['tests/images/heif_special/xiaomi.heic', 'heic/pillowheif-xiaomi.heic'],
      ['benchmarks/image_large.heic', 'heic/pillowheif-image_large.heic'],
    ],
  },
]

export function sourceUrl(repo, sha, path) {
  return `https://raw.githubusercontent.com/${repo}/${sha}/${path}`
}

async function main() {
  const dataDir = process.argv[2]
  if (!dataDir) throw new Error('usage: node fetch-data.mjs <dataDir>')
  await mkdir(join(dataDir, 'heic'), { recursive: true })
  await mkdir(join(dataDir, 'video'), { recursive: true })
  const manifest = []
  for (const source of SOURCES) {
    for (const [path, local] of source.files) {
      const url = sourceUrl(source.repo, source.sha, path)
      const target = join(dataDir, local)
      let bytes
      try {
        await stat(target)
        bytes = await readFile(target)
      } catch {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`${response.status} for ${url}`)
        bytes = Buffer.from(await response.arrayBuffer())
        await writeFile(target, bytes)
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      manifest.push({ local, bytes: bytes.length, sha256, url, license: source.license })
      console.log(`${local}\t${bytes.length}\t${sha256.slice(0, 16)}`)
    }
  }
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('fetch-data.mjs')) {
  await main()
}
