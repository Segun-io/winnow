import { join } from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import testImagePath from '../../resources/diagnostics.jpg?asset'
import { DIAGNOSTICS_CHANNEL } from '../shared/api'
import { runDiagnostics } from './diagnostics'

const diagnose = () => runDiagnostics({
  userDataDir: app.getPath('userData'),
  testImagePath,
  packagedResourcesPath: app.isPackaged ? process.resourcesPath : undefined,
})

/** `--smoke`: run the diagnostics without a window, and exit 0 only if all of them pass. */
async function smoke(): Promise<void> {
  const results = await diagnose()
  for (const result of results) {
    console.log(`${result.name}: ${result.ok ? `OK (${result.detail})` : `FAILED: ${result.error}`}`)
  }
  app.exit(results.every((result) => result.ok) ? 0 : 1)
}

async function openWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    await window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

async function start(): Promise<void> {
  await app.whenReady()
  if (process.argv.includes('--smoke')) return smoke()
  ipcMain.handle(DIAGNOSTICS_CHANNEL, diagnose)
  app.on('window-all-closed', () => app.quit())
  await openWindow()
}

start().catch((error: unknown) => {
  console.error(error)
  app.exit(1)
})
