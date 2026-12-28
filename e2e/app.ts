import { join } from 'node:path'
import { _electron, test as base, type ElectronApplication, type Page } from '@playwright/test'

export const appDir = join(import.meta.dirname, '..')

export interface RunningApp {
  page: Page
  /** Answers the next folder dialogs with this path. */
  willPick: (path: string) => Promise<void>
  /** Keeps the answers to these requests from the window, though they are carried out, until the result is called. */
  hold: (channel: string) => Promise<() => Promise<void>>
  /** Nothing covers the window from now on. Windows doesn't play videos in one that is covered. */
  keepOnTop: () => Promise<void>
  /** Lets the window wait for all pictures and videos that it asks for, until the result is called. */
  holdMedia: () => Promise<() => Promise<void>>
  /** Lets each renaming of a file wait this long, as on a slow disk. The result tells whether one was started. */
  slowDownRenames: (ms: number) => Promise<() => Promise<boolean>>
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
      const page = await app.firstWindow()
      // On macOS, the real pointer over the window would come between what a test does with the mouse, and end its drags.
      // The tests don't go through the window for theirs.
      if (process.platform === 'darwin') {
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setIgnoreMouseEvents(true))
      }
      return {
        page,
        willPick: (path) =>
          app.evaluate(({ dialog }, filePath) => {
            dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [filePath] })
          }, path),
        hold: async (channel) => {
          await app.evaluate(({ ipcMain }, channel) => {
            type Handler = Parameters<typeof ipcMain.handle>[1]
            // Electron has no public way to get at it.
            const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
            const handler = handlers.get(channel)!
            let release = () => {}
            const released = new Promise<void>((resolve) => (release = resolve))
            handlers.set(channel, async (...args) => {
              const [answer] = await Promise.allSettled([handler(...args) as unknown])
              await released
              if (answer.status === 'rejected') throw answer.reason
              return answer.value
            })
            ;(globalThis as unknown as Record<string, () => void>)[`release ${channel}`] = () => {
              handlers.set(channel, handler)
              release()
            }
          }, channel)
          return () =>
            app.evaluate((_, channel) => {
              ;(globalThis as unknown as Record<string, () => void>)[`release ${channel}`]!()
            }, channel)
        },
        keepOnTop: () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setAlwaysOnTop(true)),
        holdMedia: async () => {
          await app.evaluate(({ session }) => {
            const held: (() => void)[] = []
            session.defaultSession.webRequest.onBeforeRequest({ urls: ['winnow://*/*'] }, (_, answer) => {
              held.push(() => answer({}))
            })
            ;(globalThis as unknown as Record<string, () => void>)['release media'] = () => {
              session.defaultSession.webRequest.onBeforeRequest(null)
              for (const release of held) release()
            }
          })
          return () => app.evaluate(() => (globalThis as unknown as Record<string, () => void>)['release media']!())
        },
        slowDownRenames: async (ms) => {
          await app.evaluate((_, ms) => {
            const files = process.getBuiltinModule('node:fs/promises')
            const { rename } = files
            files.rename = async (...paths) => {
              ;(globalThis as unknown as Record<string, boolean>)['is renaming'] = true
              await new Promise((resolve) => setTimeout(resolve, ms))
              return rename(...paths)
            }
            // For what the app has imported already.
            process.getBuiltinModule('node:module').syncBuiltinESMExports()
          }, ms)
          return () => app.evaluate(() => Boolean((globalThis as unknown as Record<string, boolean>)['is renaming']))
        },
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
