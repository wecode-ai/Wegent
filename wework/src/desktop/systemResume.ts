import type { BrowserOpenTarget } from '../../electron/src/shared/browser-open-target'

declare global {
  interface Window {
    weworkElectronLifecycle?: {
      restoreSmartAppWindows?(ids: string[]): Promise<void>
      smartAppWindow?(
        action: 'retain' | 'release' | 'unused' | 'stopped' | 'confirm-stop',
        installationId: string
      ): Promise<boolean>
      onSmartAppsUnused?(listener: (ids: string[]) => void): () => void
      onSmartAppStopped?(listener: (id: string) => void): () => void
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
