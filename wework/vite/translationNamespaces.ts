import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizePath, type Plugin } from 'vite'

const locales = path.resolve(import.meta.dirname, '../src/i18n/locales')
const suffix = '?raw&namespace'

// Keep each dictionary literal inside a lazy function. Switching languages
// stays synchronous without allocating every language's strings at startup.
export const translationNamespaces: Plugin = {
  name: 'wework-translation-namespaces',
  enforce: 'pre',
  async load(id) {
    if (!id.endsWith(suffix)) return
    const file = id.slice(0, -suffix.length)
    const relative = normalizePath(path.relative(locales, file))
    if (!/^[\w-]+\/[\w-]+\.json$/.test(relative)) return
    const compact = JSON.stringify(JSON.parse(await readFile(file, 'utf8')))
    return `export default () => JSON.parse(${JSON.stringify(compact)})`
  },
}
