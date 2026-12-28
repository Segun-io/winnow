# Winnow

Cull a photo library before it goes into [Immich](https://immich.app). Point Winnow at extracted Google Takeout,
iCloud or plain-folder exports, review everything in a folder view or a swipe view, and export curated copies
of each source, ready for [immich-go](https://github.com/simulot/immich-go).

Status: you can create projects and add sources to them, and they are scanned in the background, with the dates, albums
and flags of Google Takeout and iCloud exports. In the folder view and the swipe view you go through the photos and
videos, and stage or discard them. The export writes a copy of each source with only what you staged, and an `IMPORT.md`
with the immich-go commands. See the spec in [docs/specs/winnow.md](docs/specs/winnow.md).

## After an import

immich-go can leave out a staged file, or move it to Immich's trash. This lists every such file, once the commands in
`IMPORT.md` have run:

```bash
export IMMICH_URL=https://immich.example.com
read -rs IMMICH_API_KEY && export IMMICH_API_KEY   # paste the key, then press Enter
pnpm immich-missing <export folder>
```

In PowerShell 7.1 or later:

```powershell
$env:IMMICH_URL = 'https://immich.example.com'
$env:IMMICH_API_KEY = Read-Host 'API key' -MaskInput
pnpm immich-missing 'C:\path\to\export folder'
```

It is not in the app, so it needs this repository, set up as described under [Development](#development). Use an API key
of the user who imported the photos, and give it only the permissions `asset.read` and `user.read`. The script asks
Immich for the SHA-1 of each staged photo and video, and changes nothing there.

It prints how many are in Immich, missing, and in the trash. The paths of the last two go to `not-in-immich.txt` in the
export folder, which replaces the list of an earlier run. What you moved to the locked folder of Immich counts as missing,
because an API key can't see it. If a path to report contains a line break, the command stops with an error so each path
in the list occupies one line.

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
version comes from the tag. The apps have no developer signature, so both systems warn before opening them.

## License

Winnow is under the [MIT License](LICENSE).

The app also contains software under other licenses, among them ffmpeg (GPL-3.0 on macOS, LGPL-3.0 on
Windows), libheif and libvips (LGPL-3.0) and Chromium's Blink (LGPL-2.0 or later).
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) lists it all and says how to replace the libraries, and
[licenses/](licenses) has the license texts. The app shows both under "Licenses" on its start screen.

Whoever publishes the app has to offer the source code of the GPL and LGPL parts with it.
[scripts/sources/sources.ts](scripts/sources/sources.ts) records where that comes from, with checksums or commits, and
the release workflow attaches all of it to the release as `winnow-source-*.tar`. It runs nothing of what it downloads, and
fails if any of it can't be had or isn't what was recorded. Don't publish a release without these files, and keep them for
as long as its installers.

When ffmpeg, sharp, libheif-js, Electron or another package in the app gets a new version, a unit test fails until the
sources and notices match:

1. Record the new sources in `sources.ts`, going by the scripts that the new build was made with. Those of the ffmpeg for
   Windows are in [btbn.ts](scripts/sources/btbn.ts).
2. Run `pnpm sources <name>` for what changed. It writes to `dist/source`, and needs Linux.
3. Run `pnpm notices`, which writes `licenses/` anew from that and from `node_modules`. It writes `copyrights.txt` only if
   all sources are there.
4. Update the versions and copyright notices in `THIRD-PARTY-NOTICES.txt`.
