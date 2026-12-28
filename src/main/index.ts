import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from 'electron'
import testImagePath from '../../resources/diagnostics.jpg?asset'
import { API_CHANNELS, MEDIA_SCHEME, type WinnowApi } from '../shared/api'
import { Api, type FolderPrompt } from './api'
import { runDiagnostics } from './diagnostics'
import { RecentProjects } from './recent-projects'

const packagedResourcesPath = app.isPackaged ? process.resourcesPath : undefined
const diagnose = () => runDiagnostics({ userDataDir: app.getPath('userData'), testImagePath, packagedResourcesPath })

/** `--smoke`: run the diagnostics without a window, and exit 0 only if all of them pass. */
async function smoke(): Promise<void> {
  const results = await diagnose()
  for (const result of results) {
    console.log(`${result.name}: ${result.ok ? `OK (${result.detail})` : `FAILED: ${result.error}`}`)
  }
  app.exit(results.every((result) => result.ok) ? 0 : 1)
}

async function pickFolder({ title, button, defaultPath }: FolderPrompt): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title,
    // macOS doesn't show the title.
    message: title,
    buttonLabel: button,
    defaultPath,
    properties: ['openDirectory', 'createDirectory'],
  }
  const window = BrowserWindow.getAllWindows()[0]
  const { filePaths } = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
  return filePaths[0] ?? null
}

async function openLicenses(): Promise<void> {
  // Match the extraResources in electron-builder.yml.
  const folder = join(packagedResourcesPath ?? app.getAppPath(), 'licenses')
  const error = await shell.openPath(folder)
  if (error) throw new Error(`Could not open ${folder}: ${error}`)
}

function handleRequests(api: WinnowApi): void {
  for (const method of Object.keys(API_CHANNELS) as (keyof WinnowApi)[]) {
    const handler = api[method].bind(api) as (...args: unknown[]) => Promise<unknown>
    ipcMain.handle(API_CHANNELS[method], (_event, ...args: unknown[]) => handler(...args))
  }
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

// Only possible before the app is ready. `stream` is for videos.
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
])

async function start(): Promise<void> {
  await app.whenReady()
  if (process.argv.includes('--smoke')) return smoke()

  const recentProjects = new RecentProjects(join(app.getPath('userData'), 'projects.json'))
  const api = new Api({
    recentProjects,
    runDiagnostics: diagnose,
    openLicenses,
    pickFolder,
    projectOptions: { packagedResourcesPath },
  })
  await api.reopenLastProject()
  handleRequests(api)
  protocol.handle(MEDIA_SCHEME, (request) => api.serve(request))
  let isDisposed = false
  let disposing: Promise<void> | undefined
  app.on('will-quit', (event) => {
    if (isDisposed) return
    event.preventDefault()
    disposing ??= api
      .dispose()
      .catch((error: unknown) => console.error(error))
      .then(() => {
        isDisposed = true
        // Electron ignores it while it still handles the event, as it does if there was nothing to wait for.
        setImmediate(() => app.quit())
      })
  })
  app.on('window-all-closed', () => app.quit())
  await openWindow()
}

start().catch((error: unknown) => {
  console.error(error)
  app.exit(1)
})
