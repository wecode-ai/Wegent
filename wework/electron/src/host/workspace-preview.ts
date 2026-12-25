import { randomUUID } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import type { MessagePortMain } from 'electron'

export const PREVIEW_SCHEME = 'wework-preview'
const BLOCK = 512 * 1024

interface Source {
  size: number
  read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array>
  progress?(bytes: number): void
  failed?(): void
  close(): void
}

async function localSource(path: string, modifiedAt?: string): Promise<Source> {
  // Match the local executor's single-file scope, including symlink containment.
  if (!isAbsolute(path)) throw new Error('Expected an absolute workspace path')
  const [parent, target] = await Promise.all([realpath(dirname(path)), realpath(path)])
  const child = relative(parent, target)
  if (
    isAbsolute(child) ||
    child === '..' ||
    child.startsWith('..' + sep) ||
    !(await stat(target)).isFile()
  )
    throw new Error('Invalid workspace file')
  const file = await open(target, 'r')
  try {
    const initial = await file.stat()
    if (modifiedAt && Math.trunc(initial.mtimeMs) !== Date.parse(modifiedAt))
      throw new Error('Workspace file changed')
    if (!initial.isFile()) throw new Error('Expected a regular file')
    return {
      size: initial.size,
      async read(offset, length) {
        const current = await file.stat()
        if (initial.size !== current.size || initial.mtimeMs !== current.mtimeMs)
          throw new Error('Workspace file changed')
        const { buffer, bytesRead } = await file.read(
          Buffer.allocUnsafeSlow(length),
          0,
          length,
          offset
        )
        return buffer.subarray(0, bytesRead)
      },
      close: () => void file.close(),
    }
  } catch (error) {
    await file.close()
    throw error
  }
}

function remoteSource(port: MessagePortMain, size: number): Source {
  let sequence = 0
  const pending = new Map<number, (chunk?: Uint8Array) => void>()
  port.on('message', ({ data }) =>
    pending.get(data.id)?.(
      typeof data.content === 'string' ? Buffer.from(data.content, 'base64') : undefined
    )
  )
  return {
    size,
    read(offset, _length, signal) {
      if (pending.size >= 8) throw new Error('Too many simultaneous preview reads')
      return new Promise((resolve, reject) => {
        const id = ++sequence
        const cancel = () => finish()
        signal.addEventListener('abort', cancel, { once: true })
        const timer = setTimeout(() => finish(), 35_000)
        function finish(bytes?: Uint8Array) {
          signal.removeEventListener('abort', cancel)
          clearTimeout(timer)
          pending.delete(id)
          if (bytes instanceof Uint8Array && bytes.length <= BLOCK) resolve(bytes)
          else reject(new Error('Workspace read failed'))
        }
        pending.set(id, finish)
        port.postMessage({ id, offset })
      })
    },
    close: () => pending.forEach(finish => finish()),
  }
}

export function previewResponse(request: Request, source: Source, type: string, origin: string) {
  const { size } = source
  const range = request.headers.get('range')
  const match = range?.match(/^bytes=(\d*)-(\d*)$/)
  const start = match && !match[1] ? Math.max(0, size - Number(match[2])) : Number(match?.[1] || 0)
  const end = match?.[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': origin,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  if (range && (!match || start >= end)) {
    headers.set('Content-Range', 'bytes */' + size)
    return new Response(null, { status: 416, headers })
  }
  if (range) headers.set('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + size)
  headers.set('Content-Length', String(end - start))
  const cancellation = new AbortController()
  const signal = AbortSignal.any([request.signal, cancellation.signal])
  let offset = start
  const body =
    request.method === 'HEAD'
      ? null
      : new ReadableStream({
          cancel() {
            cancellation.abort()
          },
          async pull(controller) {
            if (offset === end || signal.aborted) return controller.close()
            const length = Math.min(BLOCK, end - offset)
            let bytes: Uint8Array
            try {
              bytes = await source.read(offset, length, signal)
              if (!bytes.length) throw new Error('Unexpected end of workspace file')
            } catch (error) {
              if (!signal.aborted) source.failed?.()
              throw error
            }
            const part = bytes.subarray(0, length)
            offset += part.length
            source.progress?.(offset)
            controller.enqueue(part)
            if (offset === end) controller.close()
          },
        })
  return new Response(body, { status: range ? 206 : 200, headers })
}

// One port owns one unguessable URL. Requests can never supply a filesystem path.
const sources = new Map<string, (request: Request) => Response | Promise<Response>>()

async function htmlResponse(request: Request, file: Source, origin: string, failed: () => void) {
  const signal = request.signal
  let first: Uint8Array | undefined
  try {
    signal.throwIfAborted()
    first = await file.read(0, Math.min(file.size, BLOCK), signal)
  } catch (error) {
    if (!signal.aborted) failed()
    throw error
  }
  let charset = 'utf-8'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(first, { stream: first.length < file.size })
  } catch {
    charset = 'gb18030'
  }
  return previewResponse(
    request,
    {
      ...file,
      failed,
      async read(offset, length, abort) {
        if (!first) return file.read(offset, length, abort)
        const bytes = first
        first = undefined
        return bytes
      },
    },
    'text/html; charset=' + charset,
    origin
  )
}

export function serveWorkspacePreview(request: Request) {
  return sources.get(request.url)?.(request) ?? new Response(null, { status: 404 })
}

export async function registerWorkspacePreview(
  port: MessagePortMain,
  origin: string,
  input: {
    path?: string
    size?: number
    type: string
    progress?: boolean
    modifiedAt?: string
  }
) {
  const url = PREVIEW_SCHEME + '://' + randomUUID() + '/content'
  let closed = false
  let source: Source | undefined
  port.once('close', () => {
    closed = true
    sources.delete(url)
    source?.close()
  })
  port.start()
  try {
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(input.type)) throw new Error('Invalid preview type')
    source = input.path
      ? await localSource(input.path, input.modifiedAt)
      : remoteSource(port, Number(input.size))
    if (closed) return source.close()
    const file = source
    if (
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      (input.size !== undefined && file.size !== input.size)
    )
      throw new Error('Invalid file size')
    if (input.progress) {
      let previous = 0
      file.progress = bytes => {
        const progress = Math.floor((bytes * 100) / file.size)
        if (!closed && previous !== progress) {
          previous = progress
          port.postMessage({ progress })
        }
      }
    }
    sources.set(url, request => {
      if (
        input.type === 'text/html' &&
        file.size &&
        request.method === 'GET' &&
        !request.headers.has('range')
      )
        return htmlResponse(request, file, origin, () => {
          if (!closed) port.postMessage({ streamFailed: true })
        })
      return previewResponse(request, file, input.type, origin)
    })
    port.postMessage({ url, size: file.size })
  } catch {
    if (closed) return
    source?.close()
    source = undefined
    port.postMessage({ error: true })
    port.close()
  }
}
