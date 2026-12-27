// Spike #5, throwaway: what one user of a throwaway Immich server holds after an import, one line per asset, keyed
// by content. Run: IMMICH_URL=... IMMICH_KEY_FILE=... node spike/immich-go/immich-dump.ts > dump.json
import { readFileSync } from 'node:fs'

const url = process.env.IMMICH_URL
const keyFile = process.env.IMMICH_KEY_FILE
if (!url || !keyFile) throw new Error('IMMICH_URL and IMMICH_KEY_FILE are required')
const key = readFileSync(keyFile, 'utf8').trim()

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`${url}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return (await response.json()) as T
}

interface Asset {
  id: string
  checksum: string
  type: string
  originalFileName: string
  fileCreatedAt: string
  fileModifiedAt: string
  localDateTime: string
  isFavorite: boolean
  isTrashed: boolean
  visibility: string
  livePhotoVideoId: string | null
  exifInfo?: { dateTimeOriginal: string | null; timeZone: string | null; description: string | null }
  tags?: { value: string }[]
  stack?: { id: string; assetCount: number } | null
}

async function search(filter: object): Promise<Asset[]> {
  const found: Asset[] = []
  for (let page: string | null = '1'; page; ) {
    const result: { assets: { items: Asset[]; nextPage: string | null } } = await api('/search/metadata', {
      ...filter,
      withExif: true,
      withStacked: true,
      page: Number(page),
      size: 1000,
    })
    found.push(...result.assets.items)
    page = result.assets.nextPage
  }
  return found
}

const assets = new Map<string, Asset>()
for (const visibility of ['timeline', 'archive', 'hidden', 'locked']) {
  for (const filter of [{ visibility }, { visibility, withDeleted: true }, { visibility, trashedAfter: '1970-01-01T00:00:00Z' }]) {
    for (const asset of await search(filter).catch(() => [])) assets.set(asset.id, asset)
  }
}

const albums = new Map<string, string[]>()
for (const { id, albumName } of await api<{ id: string; albumName: string }[]>('/albums')) {
  const members = await search({ albumIds: [id] }).catch(async () => {
    const album = await api<{ assets?: { id: string }[] }>(`/albums/${id}`)
    return (album.assets ?? []) as Asset[]
  })
  for (const member of members) albums.set(member.id, [...(albums.get(member.id) ?? []), albumName].sort())
}

const sha1 = (checksum: string) => Buffer.from(checksum, 'base64').toString('hex')
const byId = new Map([...assets.values()].map((asset) => [asset.id, asset]))
const stacks = new Map<string, string[]>()
for (const stack of await api<{ id: string; assets: { id: string; checksum: string }[] }[]>('/stacks')) {
  const members = stack.assets.map((asset) => sha1(asset.checksum)).sort()
  for (const asset of stack.assets) stacks.set(asset.id, members)
}

const rows = await Promise.all(
  [...assets.values()].map(async (listed) => {
    // The search result leaves some fields out; the asset itself has them all.
    const asset = await api<Asset>(`/assets/${listed.id}`).catch(() => listed)
    const video = asset.livePhotoVideoId ? (byId.get(asset.livePhotoVideoId) ?? (await api<Asset>(`/assets/${asset.livePhotoVideoId}`))) : null
    return {
      sha1: sha1(asset.checksum),
      type: asset.type,
      name: asset.originalFileName,
      fileCreatedAt: asset.fileCreatedAt,
      localDateTime: asset.localDateTime,
      dateTimeOriginal: asset.exifInfo?.dateTimeOriginal ?? null,
      timeZone: asset.exifInfo?.timeZone ?? null,
      favorite: asset.isFavorite,
      trashed: asset.isTrashed,
      visibility: asset.visibility,
      albums: albums.get(asset.id) ?? [],
      tags: (asset.tags ?? []).map((tag) => tag.value.replace(/takeout-\d{8}T\d{6}Z/, 'takeout-<time>')).sort(),
      livePhotoVideo: video ? sha1(video.checksum) : null,
      stack: stacks.get(asset.id) ?? null,
    }
  }),
)
rows.sort((a, b) => a.sha1.localeCompare(b.sha1))
console.log(JSON.stringify(rows, null, 1))
