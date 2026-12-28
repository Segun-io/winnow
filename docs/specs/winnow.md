# Winnow

A desktop app to cull photo exports (Google Takeout, Apple) before importing them into Immich.

## Problem

Moving a large photo library from Google Photos or Apple Photos into Immich imports everything, junk included:
screenshots, memes, blurry shots, receipts, near-identical bursts. The import tool (immich-go) reads the export
formats correctly but has no way to look at the photos. Culling after import means the junk gets uploaded,
indexed for faces and search, and has to be found again inside Immich. Culling the raw export by hand means fighting
Google's layout, where one photo appears in several folders and its metadata lives in a separate JSON file.

## Who it is for

One person migrating several exports into one Immich library: about 80,000 photos and videos
across three Google Takeouts from different accounts and two Apple exports. They review in short sessions over
days or weeks.

## What it does

1. The user creates a **project** (a folder that will hold Winnow's state and thumbnails) and adds **sources**, each
   an extracted export folder of one kind: Google Takeout, iCloud data export (privacy.apple.com), or plain folder
   (Photos.app export, osxphotos, anything else).
2. Winnow scans every source in the background: it lists media, hashes each file, reads dates and album membership,
   and makes thumbnails. The UI is usable while this runs. Identical files (same content hash) become one **item**,
   no matter how many folders or sources they appear in.
3. The user reviews items in two views, switching freely:
   - **Folder view**: a tree of sources, their date folders and albums, beside a thumbnail grid. Click, shift-click
     and Cmd/Ctrl-click to select; select all in a folder; Stage, Discard or Reset the selection.
   - **Swipe view**: one item at a time, full size. Right / → stages, left / ← discards, ↓ skips, Z undoes. Works
     on whatever the current folder and filter are.
   - A filter shows All, Unreviewed, Staged or Discarded in either view, with counts.
4. Progress is saved after every decision. Closing and reopening the app continues where the user left off.
5. When done, the user exports. For each source, Winnow writes a copy of that source's folder layout containing
   only the staged media plus all of the source's metadata files, and prints a ready-to-run immich-go command for
   each output folder. The user runs those commands against their Immich server.

## Must

- **Add sources of three kinds** (Google Takeout, iCloud export, plain folder) to a project, and remove them.
  Check: e2e test adds one fixture of each kind and sees each listed with its media count.
- **Scan into a local database**: every media file listed, SHA-1 hashed (the checksum Immich itself uses),
  with a best-known capture date (Takeout JSON `photoTakenTime` → iCloud CSV `originalCreationDate` → EXIF →
  the date in an MP4, MOV, M4V or 3GP → file time), dimensions, and album membership. Scanning runs in the
  background, shows progress, and resumes after a restart without rehashing finished files. Check: unit tests on
  fixtures assert dates and albums per item; a test kills the scan midway and asserts the restart skips already-hashed
  files.
- **One item per unique content.** The same bytes in `Photos from 2019/`, in an album folder and in another source
  are one item, carrying every album from every source. Check: fixture with a photo in 2 folders of one Takeout and
  in a second Takeout yields one item with 3 locations and the union of albums.
- **Pairs travel together.** A Live Photo (still + short video) and a Google `-edited` copy are reviewed as one item
  with their original; a decision applies to every file in the group. Check: fixture with a HEIC+MOV pair and a
  `-edited` JPEG; discarding the item excludes all files from export.
- **Source-excluded media hidden by default**: Google trashed and partner-shared items, Apple items marked deleted or
  hidden, are left out of review and export, with a project setting to include them. Check: fixture with each flag;
  default export excludes them, export with the setting on includes them.
- **Thumbnails for photos and videos**, including HEIC, generated in the background in a worker pool, visible items
  first, cached in the project folder. No separate ffmpeg install: it is bundled. Check: unit test makes thumbnails
  for JPEG, PNG, HEIC, MP4 and MOV fixtures; e2e asserts grid images load.
- **Folder view** with the tree, a virtualized grid that stays smooth at 80,000 items, multi-select (click,
  shift-range, Cmd/Ctrl toggle, select all) and Stage / Discard / Reset. Check: e2e selects a range and stages it;
  a performance test with 80,000 synthetic rows asserts scroll frames stay under budget.
- **Swipe view** with keyboard and mouse/trackpad drag, undo, skip, preloading of the next items, and video
  playback. Check: e2e stages, discards, skips and undoes with the keyboard and asserts the stored decisions.
- **Filter and counts**: All / Unreviewed / Staged / Discarded, overall and per folder. Check: e2e asserts counts
  after a set of decisions.
- **Progress persists** after every decision. Check: e2e makes decisions, restarts the app, asserts they are there.
- **Export** per source into an output folder: staged media at their original relative paths, plus every
  non-media file of the source (Takeout JSON sidecars and metadata.json, iCloud CSVs, XMP files) unchanged.
  Hard-links when output and source share a drive, copies otherwise. Copies preserve each file's modification time
  because immich-go uses it as a fallback on upload when it finds no capture date in metadata or the filename.
  Never touches the source. Also writes a
  decisions manifest (CSV) and a text file with the immich-go command per source. Check: export test compares the
  output tree against the expected file list; a test asserts source folders are byte-identical before and after; a
  test asserts copied files keep their modification times.
- **The export imports correctly.** immich-go, run on each output folder, sees exactly the staged items with the
  same dates and albums it reports for the full source. Check: CI downloads a pinned immich-go release (v0.32.0)
  and runs `immich-go archive`, which needs no server, on full and curated fixtures, then compares what it wrote for
  each file, matched by content hash, including any dates `archive` reports. `archive` leaves out iCloud albums and
  can omit the full capture date for files without a source JSON or CSV entry, though it can report a date parsed
  from the filename. To cover the gaps, CI checks that the exported metadata files are byte-identical to the
  source's and that exported media keep their modification times.
- **Builds for macOS (Apple silicon) and Windows (x64)**, unsigned, from CI. Check: CI produces a DMG and an MSI
  as artifacts and launches each packaged app in a smoke test.

## Later

- Running the immich-go upload from inside the app (server URL and API key, progress, retry).
- Reading Takeout and iCloud zips directly instead of extracted folders.
- Smart flags: screenshots, near-duplicates (perceptual hash, also across sources where Google recompressed a copy),
  blurry shots, bursts; "select all flagged" in the folder view.
- Search by content (CLIP) inside the app.
- Signed and notarized builds, auto-update, a Linux build.
- RAW previews (DNG, CR2...). The first version shows a placeholder and still exports them.
- Intel Mac build.

## Never

- **Modifying, moving or deleting anything in a source.** The sources are the user's only copy of some photos.
- **Writing metadata into image files.** immich-go reads the export's own metadata files; doing it twice risks
  disagreeing with it.
- **Accounts, cloud sync, telemetry or any network use.** The library is private photos; the app is offline. The one
  exception is a script outside the app, `scripts/immich-missing.ts`: it lists the staged files that the user's own Immich
  doesn't have after an import, runs only when the user starts it, and only reads.
- **Editing photos, or becoming a general photo manager.** Immich is the photo manager; Winnow exists for one pass.

## Stack

**Electron + TypeScript**, built with electron-vite, React in the renderer, pnpm (as in other Segun-io repos).

- Main process: scanning and hashing (Node `crypto` SHA-1, streamed), SQLite through better-sqlite3 for all state,
  worker threads for hashing and thumbnails.
- Thumbnails: the image's embedded EXIF thumbnail when present and large enough (read with exifr, very fast), else
  sharp for JPEG/PNG/WebP/AVIF/TIFF. HEIC goes through libheif-js (libheif compiled to WebAssembly) in the worker
  threads. Use the embedded HEIF thumbnail item (`thmb`) when its long edge is at least 256 px and decode the
  full image otherwise. Resize the decoded pixels with sharp. The swipe view uses the full decode to make a
  ~2048 px JPEG, with the next few items preloaded. On both machines in [#6](https://github.com/Segun-io/winnow/issues/6), libheif-js
  decoded all 12 HEIC samples correctly. The ffmpeg builds that `ffmpeg-static` 5.3.0 has and stock sharp 0.35.6 each
  decoded 0 of 12, and `exifr.thumbnail` (7.1.3) extracted an EXIF thumbnail from 0 of 12. The bundled ffmpeg
  generates video thumbnails and previews.
- ffmpeg: the same pinned release for every platform, downloaded by `pnpm install` and checked against a recorded
  sha256. The app ships it as a separate program and only runs it. Each shipped build has to be GPL or LGPL: a
  "nonfree" one can't be redistributed, and the diagnostics fail on it. Each release comes with the source code of the
  shipped builds and of every library in them, so a build has to say exactly what it was made from. No build may have
  libdvdcss, which breaks the copy protection of DVDs; a test checks that. So Windows gets an LGPL build, without x264 and
  x265, and previews are encoded with OpenH264, which every build has. The one for Windows has shared libraries, because
  each start of a static one takes about ten times longer.
- Video: Electron's `<video>` plays H.264 directly. For HEVC, probe with `canPlayType` using `video/mp4` and
  an `hvc1` codec, including for MOV files. Use the bundled ffmpeg to make a low-resolution H.264 preview on
  demand if the probe returns an empty string or if `videoWidth === 0` after `loadedmetadata`.
- Renderer: React, TanStack Virtual for the grid, no Node access (context isolation); thumbnails and media served
  through a custom `winnow://` protocol from the main process.
- Tests: Vitest for parsers, dedup, grouping and export; Playwright's Electron support for end-to-end; `tsc` and
  ESLint. All run from the command line.
- CI: GitHub Actions on macOS and Windows (and Linux for unit tests): lint, typecheck, unit, e2e. electron-builder
  makes an arm64 DMG and an x64 MSI, unsigned, as artifacts on tags. Not NSIS: electron-builder's NSIS
  installers run plug-ins under the LGPL, whose source would have to come with each release.

Chosen by the user over the alternatives:
- *Go program serving a browser UI*: one small binary and no native-module packaging, but HEIC can't be shown in
  Chrome/Edge without conversion either way, and a real app window was preferred.
- *Tauri*: smaller binaries, but Rust for the backend, and the HEIC and video story is the same work in another
  language.

## Key decisions

- **A project** is a folder holding `winnow.db` (SQLite) and a thumbnail cache (about 2–3 GB for 80,000 items).
  Sources are referenced by absolute path; moving a source folder means re-pointing it in the app.
- **Data model.** A *source* (kind, path, label, scan state). A *file* (source, relative path, size, mtime, hash,
  role: media / metadata / other). An *item*: one unique media content, keyed by hash, with capture date, type,
  dimensions, flags from its sources, and the *decision* (unreviewed, staged, discarded) with its time. A *group*
  ties files that are decided together (Live Photo halves, `-edited` copies). *Album memberships* link items to
  (source, album name).
- **Export copies all metadata files, filters only media.** Takeout JSON sidecars, `metadata.json`, iCloud CSVs and
  XMP files are small, so every one is copied. Export correctness then never depends on Winnow's own sidecar
  matching being perfect; Winnow's matching only feeds dates and albums for display. The spike
  ([#5](https://github.com/Segun-io/winnow/issues/5)) confirmed on fixtures that immich-go ignores metadata whose
  media is absent and gives the remaining files the same dates and albums.
- **The export only creates files.** It never deletes, replaces, moves or empties one, in a source or in the output folder,
  not even what it wrote itself. No check can tell for certain that a file is not the last copy of something: sizes and
  times can match, folders can be swapped for links, and originals can go. ESLint keeps such functions out of
  `src/main/export.ts`. Files are written right to where they belong, because moving them there could replace another one.
  Every folder is looked at again right before something is created in it. Node can't create a file in an open folder, only
  by its path, so if a folder is swapped at that very moment, a new file can end up in the wrong place. Nothing is lost by
  that, and the export stops.
- **The output folder** is a new or empty one, or has a part of exactly this export. Anything else in it, such as a file
  that is no longer staged, an edited `IMPORT.md` or a file of the user, is an obstacle, and the user picks an empty folder.
  So the same export again changes nothing, and one that was interrupted goes on. If it was interrupted by a crash in the
  middle of a copy, that file is in the way, and the user has to delete it. The folder can't be in a source or in the
  project, nor contain one. The path that counts, also for immich-go, is the one that the folder really has.
- **The export is exact, or says that it isn't.** It first compares every source with its last scan, by the names, sizes
  and times of all files, and stops if one is missing, has changed, or has a scan that didn't finish. What the scan
  couldn't read has to be accepted by the user. Then every photo and video is read again, whether it is to be linked, to be
  copied or there already, and has to have the hash that was reviewed: a file can be replaced by one with the same size and
  time. That takes about as long as the first scan did. The metadata has no hash from the scan, so there the size and time
  have to do, and a copy has to equal the original. A link is read back once it is two seconds old: linking a file hides a
  change just before, and two changes within one step of the drive's clock look like one. At the end the output is listed
  and compared with the plan, what was touched since or not read back yet is read again, and only then is `IMPORT.md`
  written.
- **Files that Finder and Explorer add** (`.DS_Store`, `Thumbs.db`, `desktop.ini`) are not exported. They change whenever
  someone looks at a folder, and as a hard link that would change the one in the source.
- **immich-go does the import.** Winnow writes folders in each format's native layout and the immich-go commands
  (`upload from-google-photos`, `upload from-icloud`, `upload from-folder`) to run on them. It does not call Immich.
- **Decisions are made on items, not files.** Discarding an item drops all of its files from all sources' exports;
  staging it keeps all of them, so every source's albums survive. A group has one decision, which also holds for an item
  that joins it later. If items that were decided differently turn out to be a group, it counts as unreviewed.
  Files are only grouped by their names, so a group holds as long as no source dates any two of its files differently.
  If one does and it isn't clear which name is wrong, all of them are decided apart.
  A decision is about what the user saw: if a scan has changed the group of a selected item since, nothing is decided.
- **Left out by its source** is a whole group, and only if that is what the sources say of all of its files. A photo that
  is in the trash of one account and in the library of another, or in a plain folder too, is reviewed as usual: hiding a
  wanted photo is the worse mistake. While the project setting is off, such a group is neither shown nor decided about,
  and the export skips it whatever its decision is (`left_out` in the view `item_decisions`). It keeps that decision.
  While something isn't known yet or is about to change, one rule holds: that never shows anything. The video of a hidden
  Live Photo stays left out while its still can't be read. Flags are kept while the metadata file they are from can't be
  read, but only for the content they were about. From the moment a source is removed or re-pointed, nothing its files
  led to makes an item look wanted. Until that is all worked out again, a few wanted items can be left out too. The views
  in `src/main/database.ts` apply this, for review and export alike.
- **The swipe view's queue** starts with what the folder and filter have, by default the unreviewed items. What is on
  the screen changes only when the user acts, whatever a scan finds. Each time an item comes up, also after an undo,
  nothing is decided before all of its group is visible, nor by a key or button that was pressed before that. Whatever is
  held down when another item comes up, or the same one anew, does nothing when it is let go. A skipped item goes to the
  end and doesn't count in the position. Undo takes back a skip as well, which isn't part of the project's history.
- **Undo** is a per-project history of decisions, so the swipe view's undo and a future "undo bulk action" share it.

## How it is verified

- `pnpm verify` runs lint, typecheck, Vitest and Playwright e2e, locally and in CI on macOS and Windows.
- Fixtures are generated by a script in the repo (small images with EXIF, Takeout JSON sidecars with Google's
  truncated and `(1)` names, album copies, Live Photo pairs, `-edited` files, iCloud CSVs, trashed/partner/hidden
  flags). No real photos are ever committed.
- The immich-go round trip (see Must) is `scripts/round-trip`. It runs in CI against a pinned immich-go release, with the
  commands of `IMPORT.md` and `archive` for `upload`. What must be left out comes from `expected.json`, not from Winnow.
- Release check: the CI-built DMG and MSI launch, open a fixture project and show the grid (packaged smoke
  test).

## Only a person can do

- [x] Repo: `Segun-io/winnow`, public.
- [x] Choose a license: MIT, copyright holder `segun.io`.
- [ ] Request Google Takeout (Google Photos only, zip) for each of the 3 accounts, and extract each.
- [ ] Request the iCloud Photos export at privacy.apple.com (Advanced Data Protection must be off for the export),
      and/or export from Photos.app, for the 2 Apple sources.
- [ ] Provide a small real sample of each source kind (a few hundred items) on the dev machine, outside the repo,
      for the spikes. Never committed.
- [ ] At import time: install immich-go and create an Immich API key (kept in a password manager, never in the repo).
- [ ] Later, only if Winnow is given to others: an Apple Developer ID and a Windows code-signing certificate.

## Unknowns to settle first

1. **immich-go on curated output.** Does each `from-*` mode accept a source with media removed but all metadata files
   present, without errors, keeping dates and albums? And which no-server mode (archive to folder, dry run) lets CI
   check it? Settled on generated fixtures in [#5](https://github.com/Segun-io/winnow/issues/5): yes for all three
   modes, and `immich-go archive` is the no-server mode. Real samples are checked in
   [#33](https://github.com/Segun-io/winnow/issues/33).
2. **HEIC thumbnails** on macOS and Windows. The target is to thumbnail the full 80,000-item library in under an
   hour in the background. [#6](https://github.com/Segun-io/winnow/issues/6) selected libheif-js using public
   samples. The benchmark used seven 12 MP HEICs, five with a usable HEIF `thmb` item (long edge at least
   256 px). At 10 macOS workers and 16 Windows workers, it projects under 2 minutes on either machine for 80,000
   12 MP HEICs with usable items. If all require a full decode, it projects 57 minutes on macOS and 73 minutes
   on Windows. [#33](https://github.com/Segun-io/winnow/issues/33) checks the share of real photos with usable
   HEIF thumbnail items.
3. **HEVC video in Electron.** In [#6](https://github.com/Segun-io/winnow/issues/6), Electron 45.8.2 played all five
   HEVC clips on an Apple M4 Mac and on Windows 11 with an RTX 4080 SUPER and Microsoft's HEVC Video Extension,
   with GPU acceleration enabled. With acceleration disabled, the HEVC clips showed no picture on either machine,
   while the H.264 sample still played directly. Windows playback without the extension is untested. Use the
   on-demand H.264 preview if the HEVC support probe returns an empty string or playback yields no picture.
4. **Hashing time** for the real library on the drives it will live on (internal SSD vs external disk), to set the
   first-scan expectation and decide whether hashing should be lazy.
5. **Native modules in packaging**: better-sqlite3 and sharp built for Electron on arm64 macOS and x64 Windows in CI.
6. **Real Takeout quirks**: how many media files in a real Takeout get a date and album from Winnow's matching,
   compared with what immich-go reports.

## Destination

- All Musts pass their checks in CI on macOS and Windows.
- The immich-go round trip on fixtures of all three kinds matches exactly.
- The real library (3 Takeouts and 2 Apple exports, about 80,000 items) is scanned, reviewed, exported and imported
  into Immich, and the Immich asset count equals Winnow's staged count, minus duplicates Immich reports skipping.
