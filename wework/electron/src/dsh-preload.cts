import { contextBridge, ipcRenderer, webUtils } from 'electron'

if (process.env.VITE_WEWORK_E2E === 'true' && process.env.WEWORK_E2E_CONTROL_URL) {
  contextBridge.exposeInMainWorld('weworkElectronVerification', {
    requestRuntime: (input: unknown) => ipcRenderer.invoke('e2e:runtime-request', input),
  })
}

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('weworkElectron', {
    getRuntimeState: () => ipcRenderer.invoke('runtime:get-state'),
    onRuntimeChanged: (listener: () => void) => {
      const handler = () => listener()
      ipcRenderer.on('runtime:changed', handler)
      return () => ipcRenderer.off('runtime:changed', handler)
    },
    reloadDsh: () => ipcRenderer.invoke('runtime:reload-dsh'),
  })
}

contextBridge.exposeInMainWorld('weworkElectronFiles', {
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
})

// Keep password operations off the executor-accessible desktop capability router.
contextBridge.exposeInMainWorld('weworkBrowserPasswords', {
  request: (input: { action: string }) => {
    if (
      !['list', 'excluded', 'cancel-search'].includes(input.action) &&
      !navigator.userActivation.isActive
    )
      return Promise.resolve({ error: 'failed' })
    return ipcRenderer.invoke('browser-password:request', input)
  },
  subscribe: (listener: (data: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: unknown) => listener(data)
    ipcRenderer.on('browser-password:event', handler)
    return () => ipcRenderer.off('browser-password:event', handler)
  },
})

contextBridge.exposeInMainWorld('weworkElectronClipboard', {
  writeText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
})

type SmartAppWindowTabs = [installationId: string, tabIds: string[]][]
type CleanupProgress = (completed: string[], stopped: string[]) => void
const cleanups = new Map<string, CleanupProgress>()
ipcRenderer.on(
  'window:smart-apps-cleaned',
  (_event, batch: string, completed: string[], stopped: string[]) => {
    cleanups.get(batch)?.(completed, stopped)
  }
)

contextBridge.exposeInMainWorld('weworkElectronLifecycle', {
  restoreSmartAppWindows: (apps: SmartAppWindowTabs, activeTab: string | null) =>
    ipcRenderer.invoke('window:smart-app', 'restore', apps, activeTab),
  forgetSmartAppTabs: (tabs: SmartAppWindowTabs) =>
    ipcRenderer.invoke('window:smart-app', 'forget-tabs', tabs),
  stopUnusedSmartApps: async (ids: string[], releaseTabs = false, onProgress?: CleanupProgress) => {
    const batch = ids.length > 1 && onProgress ? crypto.randomUUID() : undefined
    if (batch && onProgress) cleanups.set(batch, onProgress)
    try {
      return await ipcRenderer.invoke(
        'window:smart-app',
        releaseTabs ? 'release-tabs' : 'unused',
        ids,
        batch
      )
    } finally {
      if (batch) cleanups.delete(batch)
    }
  },
  smartAppWindow: (action: string, installationId: string, viewId?: string) =>
    ipcRenderer.invoke('window:smart-app', action, installationId, viewId),
  onSmartAppStopped: (listener: (id: string, previewIds: string[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string, previewIds: string[]) =>
      listener(id, previewIds)
    ipcRenderer.on('window:smart-app-stopped', handler)
    return () => ipcRenderer.off('window:smart-app-stopped', handler)
  },
  onSmartAppsUnused: (listener: (ids: string[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ids: string[]) => listener(ids)
    ipcRenderer.on('window:smart-apps-unused', handler)
    return () => ipcRenderer.off('window:smart-apps-unused', handler)
  },
  setBrowserOpenTarget: (id: string, target: unknown) =>
    ipcRenderer.send('window:browser-open-target', id, target),
  getWorkbenchActivity: () => ipcRenderer.invoke('window:get-workbench-activity'),
  onWorkbenchActivityChanged: (listener: (activity: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, activity: unknown) => listener(activity)
    ipcRenderer.on('window:workbench-activity', handler)
    return () => ipcRenderer.off('window:workbench-activity', handler)
  },
  onSystemResume: (listener: () => void) => {
    const handler = () => listener()
    ipcRenderer.on('system:resume', handler)
    return () => ipcRenderer.off('system:resume', handler)
  },
  onWindowFocusChanged: (listener: (focused: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, focused: boolean) => listener(focused)
    ipcRenderer.on('window:focus-changed', handler)
    return () => ipcRenderer.off('window:focus-changed', handler)
  },
})

contextBridge.exposeInMainWorld('weworkElectronCloudCredentials', {
  prepareAuthorization: (apiBaseUrl: string) =>
    ipcRenderer.invoke('cloud-credentials:prepare-authorization', apiBaseUrl),
  claimAuthorization: (input: { authorizationId: string; sessionId: string; pollToken: string }) =>
    ipcRenderer.invoke('cloud-credentials:claim-authorization', input),
  commitAuthorization: (authorizationId: string, ownerUserId: number) =>
    ipcRenderer.invoke('cloud-credentials:commit-authorization', authorizationId, ownerUserId),
  discardAuthorization: (authorizationId: string) =>
    ipcRenderer.invoke('cloud-credentials:discard-authorization', authorizationId),
  refreshAccessToken: (apiBaseUrl: string, expectedUserId: number) =>
    ipcRenderer.invoke('cloud-credentials:refresh-access-token', apiBaseUrl, expectedUserId),
  clear: () => ipcRenderer.invoke('cloud-credentials:clear'),
})

contextBridge.exposeInMainWorld('weworkElectronPortableHistory', {
  list: (input: unknown) => ipcRenderer.invoke('portable-history:list', input),
  read: (input: unknown) => ipcRenderer.invoke('portable-history:read', input),
})

contextBridge.exposeInMainWorld('weworkElectronPluginAuth', {
  configure: (apiBaseUrl: string, accountToken: string) =>
    ipcRenderer.invoke('plugin-auth:configure', apiBaseUrl, accountToken),
})

contextBridge.exposeInMainWorld('weworkElectronExecutionEnvironments', {
  list: () => ipcRenderer.invoke('runtime:list-execution-environments'),
  ensurePython: () => ipcRenderer.invoke('runtime:ensure-python'),
  chooseNodeExecutable: () => ipcRenderer.invoke('runtime:choose-node-executable'),
  useBuiltinNode: () => ipcRenderer.invoke('runtime:use-builtin-node'),
})

contextBridge.exposeInMainWorld('weworkElectronNetwork', {
  resolveProxy: (targetUrl: string) => ipcRenderer.invoke('runtime:resolve-proxy', targetUrl),
})

contextBridge.exposeInMainWorld('weworkPreview', {
  open: (
    input: Record<string, unknown>,
    progress?: (value: number) => void,
    read?: (offset: number) => Promise<string>,
    failed?: () => void
  ) => {
    const { port1, port2 } = new MessageChannel()
    return new Promise((resolve, reject) => {
      const close = () => port1.close()
      const timeout = setTimeout(() => {
        close()
        reject(new Error('Preview open timed out'))
      }, 15000)
      port1.onmessage = async ({ data }) => {
        if (data.streamFailed) return failed?.()
        if (data.progress !== undefined) return progress?.(data.progress)
        if (data.id !== undefined) {
          try {
            const content = await read?.(data.offset)
            port1.postMessage({ id: data.id, content })
          } catch {
            port1.postMessage({ id: data.id })
          }
          return
        }
        clearTimeout(timeout)
        if (data.error) {
          close()
          reject(new Error('Cannot open workspace preview'))
        } else resolve({ url: data.url, size: data.size, close })
      }
      ipcRenderer.postMessage('workspace:preview', { ...input, progress: Boolean(progress) }, [
        port2,
      ])
    })
  },
})
