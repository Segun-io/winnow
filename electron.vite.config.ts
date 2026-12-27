import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

/** `winnow:` is where photos and videos come from. */
const POLICY = "default-src 'self'; img-src 'self' winnow:; media-src winnow:; connect-src 'self' winnow:"

/** Build only: the dev server needs inline scripts and a websocket for hot reload. */
const contentSecurityPolicy: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: POLICY },
      injectTo: 'head-prepend',
    },
  ],
}

export default defineConfig(({ command }) => {
  // electron-vite starts Electron with the CLI's environment, including on restarts.
  if (command === 'serve') delete process.env.ELECTRON_RUN_AS_NODE

  return {
    main: {
      build: {
        rollupOptions: {
          // The workers are loaded by their file names, so each needs a file of its own.
          input: ['src/main/index.ts', 'src/main/hash-worker.ts', 'src/main/picture-worker.ts'],
          // Next to index.js, not in a folder below: src/main/ffmpeg.ts finds ffmpeg from the folder it is in.
          output: { chunkFileNames: '[name]-[hash].js' },
        },
      },
    },
    preload: {
      build: {
        // A sandboxed preload script has to be CommonJS.
        rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
      },
    },
    renderer: { plugins: [react(), contentSecurityPolicy] },
  }
})
