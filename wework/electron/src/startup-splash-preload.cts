const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron')

// Keep the structured host result intact across context isolation. The splash
// renderer reconstructs the timeout Error so custom error properties survive.
const invokeRecovery = (action: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(`startup-recovery:${action}`, ...args)

contextBridge.exposeInMainWorld('weworkStartupRecovery', {
  retry: () => invokeRecovery('retry'),
  recoverWorkbench: () => invokeRecovery('recover-workbench'),
  resetAppState: () => invokeRecovery('reset-app-state'),
  disablePlugin: (name: string) => invokeRecovery('disable-plugin', name),
})

contextBridge.exposeInMainWorld('weworkStartupProgress', {
  onUpdate: (listener: (update: unknown) => void) => {
    ipcRenderer.on('startup-progress:update', (_event: unknown, update: unknown) =>
      listener(update)
    )
  },
})

contextBridge.exposeInMainWorld('weworkStartupDiagnostics', {
  copy: () => ipcRenderer.invoke('startup-diagnostics:copy'),
  openLogs: () => ipcRenderer.invoke('startup-diagnostics:open-logs'),
})
