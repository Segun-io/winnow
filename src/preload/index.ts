import { contextBridge, ipcRenderer } from 'electron'
import { DIAGNOSTICS_CHANNEL, type Diagnostic, type WinnowApi } from '../shared/api'

const api: WinnowApi = {
  runDiagnostics: () => ipcRenderer.invoke(DIAGNOSTICS_CHANNEL) as Promise<Diagnostic[]>,
}

contextBridge.exposeInMainWorld('winnow', api)
