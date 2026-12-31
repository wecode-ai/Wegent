import type { BrowserOpenTarget } from '../../electron/src/shared/browser-open-target'

type SmartAppWindowTabs = [installationId: string, tabIds: string[]][]

declare global {
  interface Window {
    weworkElectronLifecycle?: {
      restoreSmartAppWindows?(apps: SmartAppWindowTabs, activeTab: string | null): Promise<void>
      forgetSmartAppTabs?(tabs: SmartAppWindowTabs): Promise<void>
      stopUnusedSmartApps?(
        ids: string[],
        releaseTabs?: boolean,
        onProgress?: (completed: string[], stopped: string[]) => void
      ): Promise<{ stopped: string[]; failed: string[] }>
      smartAppWindow?(
        action: 'confirm-stop',
        installationId: string
      ): Promise<'stopped' | 'restarted' | null>
      smartAppWindow?(
        action: 'retain',
        installationId: string,
        tabId?: string
      ): Promise<'owned' | 'acquired' | null>
      smartAppWindow?(action: 'abandon-launch', installationId: string): Promise<void>
      smartAppWindow?(
        action: 'release' | 'cleaned' | 'retain-preview' | 'release-preview',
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
