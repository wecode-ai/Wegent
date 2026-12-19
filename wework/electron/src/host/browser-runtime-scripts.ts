import { readFile } from 'node:fs/promises'

const scripts = new Map<string, Promise<string>>()

export function loadBrowserRuntimeScript(filename: string): Promise<string> {
  const cached = scripts.get(filename)
  if (cached) return cached
  const loading = readFile(new URL(`./browser-runtime/${filename}`, import.meta.url), 'utf8')
    .then(async script => {
      if (!script.includes('__WEWORK_VISIBILITY_HELPER__')) return script
      const helper = await loadBrowserRuntimeScript('embedded_browser_visibility.js')
      return script.replace('__WEWORK_VISIBILITY_HELPER__', () => helper)
    })
    .catch(error => {
      scripts.delete(filename)
      throw error
    })
  scripts.set(filename, loading)
  return loading
}
