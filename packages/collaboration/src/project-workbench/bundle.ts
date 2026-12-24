import type { Manifest } from './client'

export interface ProjectBundle {
  name: string
  manifest: Manifest
  files: Record<string, string>
}

interface SourceFile {
  path: string
  size: number
  read(): Promise<Uint8Array>
}

export const maxBytes = 8 * 1024 * 1024
function encode(bytes: Uint8Array) {
  let value = ''
  for (let start = 0; start < bytes.length; start += 8192) {
    value += String.fromCharCode(...bytes.subarray(start, start + 8192))
  }
  return btoa(value)
}

export const maxAssets = 512

async function readFile(file: File, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const bytes = new Uint8Array(file.size)
  let offset = 0
  await file.stream().pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes.set(chunk, offset)
        offset += chunk.length
      },
    }),
    { signal },
  )
  return bytes
}

function directoryFiles(files: File[], signal?: AbortSignal) {
  return files.map((file) => ({
    path: file.webkitRelativePath,
    size: file.size,
    read: () => readFile(file, signal),
  }))
}

export async function readBundle(input: FileList, signal?: AbortSignal) {
  signal?.throwIfAborted()
  return packageFiles(directoryFiles(Array.from(input), signal), signal)
}

function isPermissionList(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

export async function packageFiles(
  input: SourceFile[],
  signal?: AbortSignal,
): Promise<ProjectBundle> {
  signal?.throwIfAborted()
  const manifestFile = input.find((file) =>
    /^[^/]+\/project-app\.json$/.test(file.path),
  )
  if (!manifestFile || manifestFile.size > 65536) throw new Error('NO_MANIFEST')
  const root = manifestFile.path.slice(0, -'project-app.json'.length)
  const assets: SourceFile[] = []
  for (const file of input) {
    if (!file.path.startsWith(root + 'dist/')) continue
    if (assets.length >= maxAssets) throw new Error('TOO_MANY_FILES')
    assets.push(file)
  }
  const contents = await manifestFile.read()
  signal?.throwIfAborted()
  const manifest = JSON.parse(new TextDecoder().decode(contents)) as Manifest
  if (
    manifest?.schemaVersion !== 1 ||
    manifest.protocolMajor !== 1 ||
    manifest.surface !== 'project' ||
    manifest.runtime !== 'web' ||
    typeof manifest.version !== 'string' ||
    !manifest.version ||
    (manifest.name !== undefined && typeof manifest.name !== 'string') ||
    !isPermissionList(manifest.required) ||
    (manifest.optional !== undefined && !isPermissionList(manifest.optional))
  )
    throw new Error('INVALID_MANIFEST')
  const fields = manifest.settingsSchema?.properties
  if (
    fields &&
    typeof fields === 'object' &&
    (Object.hasOwn(fields, 'connectors') || Object.hasOwn(fields, 'agentIds'))
  )
    throw new Error('RESERVED_SETTING')
  const files: Record<string, string> = {}
  let size = 0
  for (const file of assets) {
    const path = file.path.slice(root.length)
    if (
      path
        .split('/')
        .some((part) => !part || part.startsWith('.') || part.includes('\\')) ||
      Object.hasOwn(files, path)
    )
      throw new Error('UNSAFE_PATH')
    size += 4 * Math.ceil(file.size / 3)
    if (size > maxBytes) throw new Error('TOO_LARGE')
    const bytes = await file.read()
    signal?.throwIfAborted()
    files[path] = encode(bytes)
  }
  if (!Object.hasOwn(files, manifest.entry)) throw new Error('NO_ENTRY')
  return { manifest, files, name: manifest.name ?? root.slice(0, -1) }
}

// JSZip exposes internalStream at runtime but omits it on the entry type.
// Cap actual decoded chunks, since the ZIP's declared sizes are untrusted.
interface ZipStream {
  on(event: 'data', handler: (bytes: Uint8Array) => void): ZipStream
  on(event: 'error', handler: (error: unknown) => void): ZipStream
  on(event: 'end', handler: () => void): ZipStream
  pause(): void
  resume(): void
}

function decompress(
  entry: import('jszip').JSZipObject,
  limit: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    const stream = (
      entry as typeof entry & { internalStream(type: 'uint8array'): ZipStream }
    ).internalStream('uint8array')
    let stopped = false
    const abort = () => stop(signal?.reason)
    function stop(reason: unknown) {
      if (stopped) return
      stopped = true
      signal?.removeEventListener('abort', abort)
      stream.pause()
      chunks.length = 0
      reject(reason)
    }
    signal?.addEventListener('abort', abort)
    stream
      .on('data', (chunk) => {
        if (stopped) return
        size += chunk.byteLength
        if (size > limit) {
          stop(new Error('TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })
      .on('error', stop)
      .on('end', () => {
        if (stopped) return
        signal?.removeEventListener('abort', abort)
        const data = new Uint8Array(size)
        let pos = 0
        for (const chunk of chunks) {
          data.set(chunk, pos)
          pos += chunk.byteLength
        }
        resolve(data)
      })
      .resume()
  })
}

export async function readZip(file: File, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (file.size > maxBytes) throw new Error('TOO_LARGE')
  const { default: JSZip } = await import('jszip')
  const bytes = await readFile(file, signal)
  signal?.throwIfAborted()
  const archive = await JSZip.loadAsync(bytes)
  signal?.throwIfAborted()
  const entries = Object.values(archive.files)
  if (entries.length > 1024) throw new Error('TOO_MANY_ENTRIES')
  const source: SourceFile[] = []
  let remaining = maxBytes
  for (const entry of entries) {
    const path = entry.name
    const mode = Number(entry.unixPermissions) & 0o170000
    if (mode && mode !== (entry.dir ? 0o040000 : 0o100000))
      throw new Error('UNSAFE_TYPE')
    if (entry.dir) continue
    if (
      entry.unsafeOriginalName !== path ||
      (path !== 'project-app.json' &&
        !/^dist\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/){0,2}[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(
          path,
        ))
    )
      throw new Error('UNSAFE_PATH')
    if (source.length >= maxAssets + 1) throw new Error('TOO_MANY_FILES')
    const data = await decompress(
      entry,
      path === 'project-app.json' ? Math.min(65536, remaining) : remaining,
      signal,
    )
    remaining -= data.byteLength
    source.push({
      path: 'app/' + path,
      size: data.byteLength,
      read: async () => data,
    })
  }
  const bundle = await packageFiles(source, signal)
  return {
    ...bundle,
    name: bundle.manifest.name || file.name.replace(/\.zip$/i, ''),
  }
}
