import { join } from 'node:path'
import { _electron, expect, test as base, type ElectronApplication, type Mouse, type Page } from '@playwright/test'

export const appDir = join(import.meta.dirname, '..')

const ignorePointer = process.platform === 'darwin' ? ['-r', join(import.meta.dirname, 'ignore-pointer.ts')] : []

type UncheckedMouse = Pick<Mouse, 'down' | 'up'>

export interface RunningApp {
  /** Its `mouse` fails if the page doesn't receive a press or a release. */
  page: Page
  /** For presses that the page isn't told about, such as on the controls of a video. */
  uncheckedMouse: UncheckedMouse
  /** Answers the next folder dialogs with this path. */
  willPick: (path: string) => Promise<void>
  /** Lets folders not open anymore. The result tells which ones would have. */
  catchOpened: () => Promise<() => Promise<string[]>>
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

/**
 * From now on, `page.mouse` fails if the page doesn't receive a press or a release. Many tests expect that one does
 * nothing, which would also be true of one that never arrived. Returns what doesn't check this.
 */
async function expectPresses(page: Page): Promise<UncheckedMouse> {
  const { mouse } = page
  const unchecked = { down: mouse.down.bind(mouse), up: mouse.up.bind(mouse) }
  await page.waitForURL('file://**', { waitUntil: 'commit' })
  const received = await page.evaluateHandle(() => {
    const presses = { count: 0 }
    let buttons = 0
    for (const type of ['pointerdown', 'pointermove', 'pointerup'] as const) {
      const listener = (event: PointerEvent) => {
        // While another button is down, one that is pressed or let go only counts as a move.
        if (event.buttons !== buttons) presses.count++
        buttons = event.buttons
      }
      window.addEventListener(type, listener, { capture: true })
    }
    return presses
  })
  const expecting =
    <Args extends unknown[]>(act: (...args: Args) => Promise<void>, expected: number) =>
    async (...args: Args) => {
      const { count } = await received.jsonValue()
      await act(...args)
      expect((await received.jsonValue()).count - count, 'presses and releases that the page received').toBe(expected)
    }
  mouse.down = expecting(unchecked.down, 1)
  mouse.up = expecting(unchecked.up, 1)
  mouse.click = expecting(mouse.click.bind(mouse), 2)
  return unchecked
}

export const test = base.extend<Fixtures>({
  appEnv: [{}, { option: true }],
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring
  userDataDir: async ({}, use, testInfo) => use(testInfo.outputPath('user-data')),
  launch: async ({ appEnv, userDataDir }, use) => {
    const running = new Set<ElectronApplication>()
    await use(async () => {
      const app = await _electron.launch({
        args: [...ignorePointer, appDir, `--user-data-dir=${userDataDir}`],
        env: { ...(process.env as Record<string, string>), ...appEnv },
      })
      running.add(app)
      const page = await app.firstWindow()
      const uncheckedMouse = await expectPresses(page)
      return {
        page,
        uncheckedMouse,
        willPick: (path) =>
          app.evaluate(({ dialog }, filePath) => {
            dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [filePath] })
          }, path),
        catchOpened: async () => {
          await app.evaluate(({ shell }) => {
            const opened: string[] = []
            ;(globalThis as unknown as Record<string, string[]>)['opened'] = opened
            shell.openPath = (path) => {
              opened.push(path)
              return Promise.resolve('')
            }
          })
          return () => app.evaluate(() => (globalThis as unknown as Record<string, string[]>)['opened']!)
        },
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
