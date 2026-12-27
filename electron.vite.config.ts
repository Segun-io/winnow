import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

/** Build only: the dev server needs inline scripts and a websocket for hot reload. */
const contentSecurityPolicy: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: "default-src 'self'" },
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
          // The worker is loaded by its file name, so it needs a file of its own.
          input: ['src/main/index.ts', 'src/main/hash-worker.ts'],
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
