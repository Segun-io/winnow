import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['{src,scripts}/**/*.test.ts'],
    // Vitest's 5 seconds are too few on Windows CI, where a test that opens a database or scans files can take ten
    // times as long as on a Mac. A test that hangs still fails. This is no check of speed: a test of how fast
    // something is measures it and compares.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
