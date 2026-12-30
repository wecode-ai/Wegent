import type { BrowserOpenTarget } from '../../electron/src/shared/browser-open-target'

declare global {
  interface Window {
    weworkElectronLifecycle?: {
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
