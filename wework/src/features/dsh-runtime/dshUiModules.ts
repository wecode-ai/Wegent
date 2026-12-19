const modulePromises = new Map<string, Promise<unknown>>()
const loadedModules = new Map<string, unknown>()

declare global {
  interface Window {
    __WEWORK_DSH_UI_MODULES__?: Record<string, unknown | (() => Promise<unknown>)>
  }
}

export function dshUiModuleUrl(module: string): string {
  const appBase = new URL(import.meta.env.BASE_URL, window.location.origin)
  const url = new URL(module, appBase)
  // Older builds marked stable plugin URLs immutable, including across app upgrades.
  url.searchParams.set('wework-build', __WEWORK_COMMIT_SHA__)
  return url.href
}

export function importDshUiModule<T>(module: string): Promise<T> {
  const url = dshUiModuleUrl(module)
  const existing = modulePromises.get(url)
  if (existing) return existing as Promise<T>
  const injected = window.__WEWORK_DSH_UI_MODULES__?.[module]
  const loading: Promise<unknown> = injected
    ? typeof injected === 'function'
      ? injected()
      : Promise.resolve(injected)
    : import(/* @vite-ignore */ url)
  const loaded = loading.then(value => {
    loadedModules.set(url, value)
    return value
  })
  modulePromises.set(url, loaded)
  return loaded as Promise<T>
}

export function retryUnloadedDshUiModule(module: string): void {
  const url = dshUiModuleUrl(module)
  if (!loadedModules.has(url)) modulePromises.delete(url)
}

export function getLoadedDshUiModule<T>(module: string): T | null {
  return (loadedModules.get(dshUiModuleUrl(module)) as T | undefined) ?? null
}

export function clearDshUiModuleCache(): void {
  modulePromises.clear()
  loadedModules.clear()
}
