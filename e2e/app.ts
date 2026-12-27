import { join } from 'node:path'
import { _electron, test as base, type ElectronApplication, type Page } from '@playwright/test'

export const appDir = join(import.meta.dirname, '..')

export interface RunningApp {
  page: Page
  /** Answers the next folder dialogs with this path. */
  willPick: (path: string) => Promise<void>
  close: () => Promise<void>
}

interface Fixtures {
  appEnv: Record<string, string>
  userDataDir: string
  /** Starts the app. Each start in a test has the same user data, so a second one is a restart. */
  launch: () => Promise<RunningApp>
}

export const test = base.extend<Fixtures>({
  appEnv: [{}, { option: true }],
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring
  userDataDir: async ({}, use, testInfo) => use(testInfo.outputPath('user-data')),
  launch: async ({ appEnv, userDataDir }, use) => {
    const running = new Set<ElectronApplication>()
    await use(async () => {
      const app = await _electron.launch({
        args: [appDir, `--user-data-dir=${userDataDir}`],
        env: { ...(process.env as Record<string, string>), ...appEnv },
      })
      running.add(app)
      return {
        page: await app.firstWindow(),
        willPick: (path) =>
          app.evaluate(({ dialog }, filePath) => {
            dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [filePath] })
          }, path),
        close: async () => {
          running.delete(app)
          await app.close()
        },
      }
    })
    for (const app of running) await app.close()
  },
  page: async ({ launch }, use) => use((await launch()).page),
})
