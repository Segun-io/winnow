# Spike #5: immich-go on curated exports (throwaway)

Code behind the findings on [#5](https://github.com/Segun-io/winnow/issues/5). It is not part of Winnow and is never
merged. It only ever reads the generated fixtures (`pnpm fixtures`).

Setup used: immich-go **v0.32.0** (Linux x86_64, SHA-256 `6e2ad86bafdadb9466d6515de7cb882726c0aea1a21d51164dff361d7d480a97`),
Node 26, fixtures from `main` at 58332d3.

```bash
W=/tmp/winnow-spike5                       # work folder, outside the repo
pnpm fixtures $W/fixtures
gh release download v0.32.0 --repo simulot/immich-go --pattern immich-go_Linux_x86_64.tar.gz --dir $W/dl
mkdir -p $W/bin && tar -xzf $W/dl/immich-go_Linux_x86_64.tar.gz -C $W/bin immich-go
```

## Without a server

- `node spike/immich-go/archive-roundtrip.ts $W/fixtures $W/bin/immich-go $W/rt` runs `immich-go archive` on each full
  source and on curated copies of it (every item left out once, then `SUBSETS` random sets, default 40), and compares
  what immich-go reports per file. `ICLOUD_RACE=1` runs the iCloud source with 12 tasks, which sometimes loses a date.
- `node spike/immich-go/broken-exports.ts $W/fixtures $W/bin/immich-go $W/rt` breaks an export on purpose and shows
  which breaks that comparison catches.

## With a throwaway Immich

`upload-roundtrip.sh` imports the full sources as one user and the curated copies (`make-curated.ts`) as another, then
`immich-dump.ts` and `immich-compare.ts` compare what the server holds. It needs an Immich server with nothing else on
it, an API key per user in `$W/immich/keys/<user>.key`, and an admin key in `admin.key`. The servers used were
`ghcr.io/immich-app/immich-server` v4.0.1 and v3.4.3 in Docker, bound to localhost, removed with their volumes after.
