import { getRuntimeConfig, getRuntimeDesktopHost } from '@/config/runtime'

export function isElectronRuntime(): boolean {
  return getRuntimeDesktopHost() === 'electron'
}

export function isDesktopRuntime(): boolean {
  return isElectronRuntime()
}

export function getDesktopWindowLabel(): string {
  if (isElectronRuntime()) return getRuntimeConfig().desktopWindowLabel
  return 'main'
}

/** A webview guest that owns an isolated application surface, not the workbench chrome. */
export function isIsolatedSurfaceWindow(): boolean {
  return isElectronRuntime() && getDesktopWindowLabel() === 'isolated-surface'
}
