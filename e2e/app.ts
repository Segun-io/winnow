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
      if (process.platform === 'darwin') {
        await app.evaluate(({ BrowserWindow, screen }) => {
          const window = BrowserWindow.getAllWindows()[0]!
          // The tests don't go through the window for theirs.
          window.setIgnoreMouseEvents(true)
          // Still, if the window came up with its edge under the real one, macOS says where that is as soon as a test's
          // changes the cursor.
          window.webContents.on('before-mouse-event', (event, { globalX, globalY }) => {
            const { x, y } = screen.getCursorScreenPoint()
            if (Math.abs(globalX! - x) <= 1 && Math.abs(globalY! - y) <= 1) event.preventDefault()
          })
        })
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
