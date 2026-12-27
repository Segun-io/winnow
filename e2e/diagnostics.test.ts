import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { _electron, expect, test as base } from '@playwright/test'
import electronPath from 'electron'

const appDir = join(import.meta.dirname, '..')
// ffmpeg-static takes its binary's path from this variable, which makes for an easy broken piece.
const brokenFfmpeg = { FFMPEG_BIN: join(appDir, 'no-such-ffmpeg') }

const test = base.extend<{ appEnv: Record<string, string>; userDataDir: string }>({
  appEnv: [{}, { option: true }],
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring
  userDataDir: async ({}, use, testInfo) => use(testInfo.outputPath('user-data')),
  page: async ({ appEnv, userDataDir }, use) => {
    const app = await _electron.launch({
      args: [appDir, `--user-data-dir=${userDataDir}`],
      env: { ...(process.env as Record<string, string>), ...appEnv },
    })
    await use(await app.firstWindow())
    await app.close()
  },
})

function smoke(userDataDir: string, env: Record<string, string> = {}) {
  const childEnv = { ...process.env, ...env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return spawnSync(electronPath as unknown as string, [appDir, '--smoke', `--user-data-dir=${userDataDir}`], {
    encoding: 'utf8',
    env: childEnv,
    timeout: 25_000,
  })
}

test('the diagnostics screen reports SQLite, sharp and ffmpeg OK', async ({ page }) => {
  const rows = page.getByRole('listitem')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0)).toHaveText(/^SQLite\s*OK/)
  await expect(rows.nth(1)).toHaveText(/^sharp\s*OK/)
  await expect(rows.nth(2)).toHaveText(/^ffmpeg\s*OK/)
})

test('the renderer sees only the preload API, not Node', async ({ page }) => {
  const seen = await page.evaluate(() => ({
    api: Object.keys(window.winnow),
    node: ['require', 'process', 'module', 'Buffer'].filter((name) => name in window),
  }))
  expect(seen).toEqual({ api: ['runDiagnostics'], node: [] })
})

test.describe('with a broken ffmpeg', () => {
  test.use({ appEnv: brokenFfmpeg })

  test('the diagnostics screen shows its error', async ({ page }) => {
    const rows = page.getByRole('listitem')
    await expect(rows.nth(1)).toHaveText(/^sharp\s*OK/)
    await expect(rows.nth(2)).toHaveText(/^ffmpeg\s*Failed.*ENOENT/)
  })
})

test('--smoke exits 0 when every check passes, even with Electron Node mode inherited', ({ userDataDir }) => {
  const { status, stdout } = smoke(userDataDir, { ELECTRON_RUN_AS_NODE: '1' })
  expect(stdout).toMatch(/SQLite: OK[^]*sharp: OK[^]*ffmpeg: OK/)
  expect(status).toBe(0)
})

test('--smoke exits 1 when a check fails', ({ userDataDir }) => {
  const { status, stdout } = smoke(userDataDir, brokenFfmpeg)
  expect(stdout).toMatch(/SQLite: OK[^]*sharp: OK[^]*ffmpeg: FAILED/)
  expect(status).toBe(1)
})
