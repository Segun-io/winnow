# Winnow

Cull a photo library before it goes into [Immich](https://immich.app). Point Winnow at extracted Google Takeout,
iCloud or plain-folder exports, review everything in a folder view or a swipe view, and export curated copies
of each source, ready for [immich-go](https://github.com/simulot/immich-go).

The app works offline and never changes, moves or deletes anything in your exports. The spec is in
[docs/specs/winnow.md](docs/specs/winnow.md).

## Install

Download the file for your system from [Releases](https://github.com/Segun-io/winnow/releases). You don't need the
`winnow-source-*` files. Winnow has no developer signature, so both systems block it at first. Only go on if you got it
from that page.

**macOS** 13 or later, Apple silicon only: `Winnow-<version>-arm64.dmg`

1. Open the DMG and drag Winnow to Applications.
2. Open Winnow. macOS refuses: close the message, without moving the app to the Trash.
3. Within an hour, open System Settings > Privacy & Security, scroll down to Security, and click **Open Anyway**. Confirm,
   with your password if it asks. From then on, Winnow opens like any other app.

Control-click > Open, the old way around this, [no longer works](https://developer.apple.com/news/?id=saqachfa) since
macOS 15. If the steps look different on your version, see [Apple's guide](https://support.apple.com/en-us/102445).

**Windows**, x64: `Winnow-<version>-x64.msi`

1. Open the MSI. If "Windows protected your PC" appears, click **More info**, then **Run anyway**.
2. It installs for your user only, without asking where, adds shortcuts to the desktop and the Start menu, and starts Winnow.

If Smart App Control is on in Windows 11, it can block Winnow, and it
[has no exception for a single app](https://support.microsoft.com/en-us/windows/smart-app-control-frequently-asked-questions-285ea03d-fa88-4d56-882e-6698afdb7003).

## Use

1. **Extract your exports.** Winnow doesn't read zips. If a Google Takeout came in several, extract them all into one
   folder, because a photo and its JSON file can be in different ones.
2. **Create a project** with **New project…**, and pick an empty folder for it, outside your exports.
3. **Add each export** with **Add source…**. Winnow detects whether it is a Google Takeout, an iCloud export or a plain
   folder. If it is wrong, change the kind in the list. The scan runs in the background, and goes on where it was if you
   quit.
4. **Review.** Identical files count as one item. Winnow looks for a Live Photo's still and video with the same name
   before the extension in the same folder. It groups an edited copy with its original when it can match the edit to the
   original's Google Takeout metadata. An edit in a plain folder may appear separately. If you want both the original and
   the edit, check that both are staged before exporting. Every decision is saved right away.
   - **Folders** shows a grid. Select items, then press `S` to stage, `D` to discard or `R` to reset them, and Ctrl+Z or
     Cmd+Z to undo. Space opens a larger preview.
   - **Swipe** shows one item at a time: `→` stages, `←` discards, `↓` skips and `Z` undoes. Dragging the picture right or
     left works too.

   Google's trash, photos shared by a partner, and what was hidden or deleted in Apple Photos are left out, unless you
   turn on **Include items excluded by their source** under **Sources**.
5. **Export** once all scans have finished, to an empty folder outside your exports and the project. Only staged items are
   exported. Winnow uses hard links when the source and destination are on the same filesystem and it can create them.
   Otherwise, it makes full copies, even on the same drive. Don't edit exported files. Editing a hard-linked file also
   changes the original.
6. **Import** with the commands in `IMPORT.md`, in the export folder. There is one for each source, for
   [immich-go v0.32.0](https://github.com/simulot/immich-go/releases/tag/v0.32.0), which you install yourself.
   `winnow-manifest.csv`, next to it, lists every photo and video that Winnow could read, with your decision.
7. **Check the import** with `pnpm immich-missing`, as described below, before you delete any export.

## Where your data is

| What | Where | When you uninstall Winnow |
|---|---|---|
| Decisions and scan results | `winnow.db` in the project folder | Stays |
| Thumbnails | `thumbs` in the project folder. You can delete it while Winnow is closed: they are made again | Stays |
| The list of recent projects | `~/Library/Application Support/winnow` on macOS, `%APPDATA%\winnow` on Windows | Stays |
| Curated copies | The export folder you picked | Stays |

To uninstall, quit Winnow, then move it from Applications to the Trash, or remove it under Settings > Apps on Windows. That
only deletes the app. Delete the folders above yourself once you no longer need them. Without `winnow.db`, your decisions
are gone.

A project remembers where its sources are. If you move one, click **Re-point…** next to it.

## Check an import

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
version comes from the tag. The apps have no developer signature (see [Install](#install)).

## License

Winnow is under the [MIT License](LICENSE).

The app also contains software under other licenses, among them ffmpeg (GPL-3.0 on macOS, LGPL-3.0 on
Windows), libheif and libvips (LGPL-3.0) and Chromium's Blink (LGPL-2.0 or later).
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) lists it all and says how to replace the libraries, and
[licenses/](licenses) has the license texts. In the app, **Licenses** on the start screen shows the notices and opens the
folder with the texts.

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
