import type { BrowserOpenTarget } from '../../electron/src/shared/browser-open-target'

declare global {
  interface Window {
    weworkElectronLifecycle?: {
      restoreSmartAppWindows?(ids: string[]): Promise<void>
      stopUnusedSmartApps?(
        ids: string[],
        releaseTabs?: boolean,
        onProgress?: (completed: string[], stopped: string[]) => void
      ): Promise<{ stopped: string[]; failed: string[] }>
      smartAppWindow?(
        action:
          | 'retain'
          | 'release'
          | 'cleaned'
          | 'confirm-stop'
          | 'can-start'
          | 'retain-preview'
          | 'release-preview',
        installationId: string,
        previewId?: string
      ): Promise<boolean>
      onSmartAppsUnused?(listener: (ids: string[]) => void): () => void
      onSmartAppStopped?(listener: (id: string, previewIds: string[]) => void): () => void
      onSystemResume(listener: () => void): () => void
      setBrowserOpenTarget?(id: string, target: BrowserOpenTarget | null): void
      onWindowFocusChanged?(listener: (focused: boolean) => void): () => void
      getWorkbenchActivity?(): Promise<unknown>
      onWorkbenchActivityChanged?(listener: (activity: unknown) => void): () => void
    }
  }
}

export function subscribeSystemResume(listener: () => void): () => void {
  return window.weworkElectronLifecycle?.onSystemResume(listener) ?? (() => undefined)
}
