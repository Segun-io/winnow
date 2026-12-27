# Spike #6: HEIC thumbnails and HEVC video in Electron

Throwaway benchmark code for [issue #6](https://github.com/Segun-io/winnow/issues/6). This branch is never merged.
The findings are in a comment on the issue.

No media lives in the repo. `fetch-data.mjs` downloads public sample files (pinned to commits, licences listed in the
script) into a data directory outside the repo, and `make-videos.mjs` makes the test videos with ffmpeg.

```bash
npm install                                   # also downloads ffmpeg-static, ffmpeg-for-homebridge and Electron
npx install-electron
node fetch-data.mjs  <dataDir>                # public HEICs and two public Apple-device HEVC clips
node make-videos.mjs --out <genDir>           # 30 s HEVC 8-bit / 10-bit HLG / 4K .mov and H.264 .mp4
node heic-bench.mjs    --data <dataDir> --out <outDir> --ffmpeg-new <ffmpeg 9.1 binary>
node preview-bench.mjs --data <dataDir> --gen <genDir> --out <outDir> --ffmpeg-new <ffmpeg 9.1 binary>
npx electron electron-test/main.cjs --data <dataDir> --gen <genDir> --out <outDir>            # add --no-gpu to repeat without hardware acceleration
```

`<ffmpeg 9.1 binary>` is a portable build kept in a temp folder: martin-riedl.de (macOS arm64) or BtbN's
`ffmpeg-n9.1-latest-win64-gpl-9.1.zip` (Windows x64).

Each script prints its results and writes a JSON report into `<outDir>`.
