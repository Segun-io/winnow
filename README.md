# Winnow

Cull a photo library before it goes into [Immich](https://immich.app). Point Winnow at extracted Google Takeout,
iCloud or plain-folder exports, review everything in a folder view or a swipe view, and export curated copies
of each source, ready for [immich-go](https://github.com/simulot/immich-go).

Status: you can create projects and add sources to them, and they are scanned in the background, with the dates, albums
and flags of Google Takeout and iCloud exports. In the folder view and the swipe view you go through the photos and
videos, and stage or discard them. The export writes a copy of each source with only what you staged, and an `IMPORT.md`
with the immich-go commands. See the spec in [docs/specs/winnow.md](docs/specs/winnow.md).

## Development

Needs Node 24 or later and pnpm.

```bash
pnpm install
pnpm dev        # run the app with hot reload
pnpm verify     # lint, typecheck, unit tests and end-to-end tests
pnpm fixtures   # write synthetic sources of each kind into fixtures/
```

`fixtures/expected.json` lists every item in those sources with its date, albums, flags, group and locations. Tests
get the same files from `generateFixtures()` in [scripts/fixtures/generate.ts](scripts/fixtures/generate.ts). Never
commit real photos. `pnpm fixtures` replaces what it wrote before, and stops if `fixtures/` has any other file in it.

The `takeout-names` source has files for every way Google Takeout names the JSON of a photo, listed in
[scripts/fixtures/takeout-names.ts](scripts/fixtures/takeout-names.ts). Each of its locations in `expected.json` says
which rule leads to its JSON (`sidecarRule`), so a matcher can be tested rule by rule.

To see how much of a real export gets a date and albums, scan an extracted one (or a part of it) with
`WINNOW_TAKEOUT_SAMPLE=<folder> pnpm sample:takeout` or `WINNOW_ICLOUD_SAMPLE=<folder> pnpm sample:icloud`. They only
read the folder, and print counts only: no file names and no metadata.

`pnpm install` also downloads ffmpeg into `vendor/`, and fails if it isn't the exact build recorded in
[scripts/ffmpeg/install.ts](scripts/ffmpeg/install.ts). There are builds for macOS (Apple silicon), Windows (x64) and
Linux (x64). In development and tests, `FFMPEG_BIN=<path>` makes Winnow use another ffmpeg; the packaged app ignores it.

`pnpm round-trip` checks that immich-go imports what Winnow exports. It exports the fixtures, with the decisions in
[scripts/round-trip/decisions.json](scripts/round-trip/decisions.json), and runs `immich-go archive`, which needs no server,
on each source and on its export. Both must give the same dates and albums for what is staged, and nothing for the rest.
The first run downloads the release of immich-go that is recorded in
[scripts/immich-go/install.ts](scripts/immich-go/install.ts) into `vendor/`. From then on, `pnpm verify` runs the round trip
too, and until then it skips it. CI always runs it.

On Linux the end-to-end tests need a display (or `xvfb-run`) and Electron's system libraries (`libnss3`, `libasound2`).

Pushing a `v*` tag builds the macOS (Apple silicon) and Windows (x64) installers, tests that each installed app starts,
and attaches them to a draft GitHub Release, together with the source code of the GPL and LGPL parts (see below). The
version comes from the tag. The apps have no developer signature, so
both systems warn before opening them.

## License

Winnow is under the [MIT License](LICENSE).

The app also contains software under other licenses, among them ffmpeg (GPL-3.0), libheif and libvips (LGPL-3.0).
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) lists it all and says how to replace the libraries, and
[licenses/](licenses) has the license texts. The app shows both under "Licenses" on its start screen.

Whoever publishes the app has to offer the source code of the GPL and LGPL parts with it.
[scripts/sources/sources.ts](scripts/sources/sources.ts) records where that comes from, with checksums or commits, and
the release workflow attaches all of it to the release as `winnow-source-*.tar`. It fails if any of it can't be had, for
example because a site is gone. Don't publish a release without these files, and keep them for as long as its installers.

When ffmpeg, sharp, libheif-js, Electron or another package in the app gets a new version, a unit test fails until the
sources and notices match:

1. Record the new sources in `sources.ts`, going by the scripts that the new build was made with.
2. Run `pnpm sources <name>` for what changed. It writes to `dist/source`, and needs Linux, and Docker for Windows' ffmpeg.
3. Run `pnpm notices`, which writes `licenses/` anew from that and from `node_modules`.
4. Update the versions in `THIRD-PARTY-NOTICES.txt`.
