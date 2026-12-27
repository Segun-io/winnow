import { contextBridge, ipcRenderer } from 'electron'
import { API_CHANNELS } from '../shared/api'

const api = Object.fromEntries(
  Object.entries(API_CHANNELS).map(([method, channel]) => [
    method,
    (...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  ]),
)

contextBridge.exposeInMainWorld('winnow', api)
