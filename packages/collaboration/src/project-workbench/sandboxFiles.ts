import { parse } from 'es-module-lexer/js'
import { maxAssets, maxBytes } from './bundle'
import type { WorkbenchFiles } from './client'

const types = new Map(
  Object.entries({
    html: 'text/html',
    js: 'text/javascript',
    mjs: 'text/javascript',
    json: 'application/json',
    css: 'text/css',
    svg: 'image/svg+xml',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    woff: 'font/woff',
    woff2: 'font/woff2',
  }),
)

interface Asset {
  type: string
  data: Uint8Array<ArrayBuffer>
  alias: string
}

function invalid(): never {
  throw new Error('INVALID_BUNDLE')
}

function bytes(encoded: string) {
  const binary = atob(encoded)
  const data = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i)
  return data
}

// Blob URLs have no directory. Resolve static and literal dynamic imports against
// the original package path and use an import map, including for cyclic imports.
// The module lexer only returns source offsets. The host never evaluates code.
function moduleBytes(path: string, file: Asset, files: Map<string, Asset>) {
  const code = new TextDecoder('utf-8', { fatal: true }).decode(file.data)
  const [imports] = parse(code)
  if (!imports.length) return file.data
  const parts: string[] = []
  let offset = 0
  for (const { n, s, e, d } of imports) {
    if (!n || !/^\.{0,2}\//.test(n) || n.startsWith('//')) continue
    const url = new URL(n, 'bundle:///' + path)
    const target = files.get(url.pathname.slice(1))
    if (!target) continue
    parts.push(code.slice(offset, s), d === -1 ? target.alias : JSON.stringify(target.alias))
    offset = e
  }
  if (!parts.length) return file.data
  parts.push(code.slice(offset))
  return new TextEncoder().encode(parts.join(''))
}

export function prepareFiles(bundle: WorkbenchFiles | undefined, entry: string) {
  if (
    !bundle ||
    bundle.entry !== entry ||
    !entry.endsWith('.html') ||
    !bundle.files ||
    typeof bundle.files !== 'object' ||
    Array.isArray(bundle.files)
  )
    return invalid()
  const files = new Map<string, Asset>()
  let size = 0
  for (const [path, encoded] of Object.entries(bundle.files)) {
    const type = types.get(path.slice(path.lastIndexOf('.') + 1))
    if (
      !type ||
      path.length > 255 ||
      !/^dist\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/){0,2}[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(path) ||
      files.size >= maxAssets ||
      typeof encoded !== 'string'
    )
      return invalid()
    size += encoded.length
    if (size > maxBytes) return invalid()
    files.set(path, { type, data: bytes(encoded), alias: '@wb/' + files.size })
  }
  if (!files.get(entry)?.data.length) return invalid()
  const buffers: ArrayBuffer[] = []
  for (const [path, file] of files) {
    if (file.type === 'text/javascript') file.data = moduleBytes(path, file, files)
    buffers.push(file.data.buffer)
  }
  return { message: { entry, files }, buffers }
}
