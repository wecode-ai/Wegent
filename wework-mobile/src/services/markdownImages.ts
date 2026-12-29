import { getMarkdownAttachmentId } from '../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import { mobileAttachmentRequest, mobileFileKey, resolveMobileFileLink } from '@/domain/mobileFiles'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileFileRequest } from '@/types/files'
import { throwIfAborted } from './mobileAbort'
import type { MobileFileLease, MobileFileStore } from './mobileFileStore'
import { createMarkdownReadQueue } from './markdownReadQueue'

export function resolveMarkdownResource(
  href: string,
  owner: MobileWorkspaceFileTarget | null,
  apiBaseUrl: string
) {
  const attachment = mobileAttachmentRequest(href, apiBaseUrl)
  if (attachment) return attachment
  if (getMarkdownAttachmentId(href) !== null) throw new Error('无法定位图片所属的设备文件')
  const resolved = resolveMobileFileLink(href, owner)
  if (resolved.kind !== 'file') throw new Error('无法定位图片所属的设备文件')
  return resolved.request
}

// Timeline attachments, Markdown images and visualizations share one queue.
export function createBoundedImageLoader(
  store: MobileFileStore,
  enqueue = createMarkdownReadQueue()
) {
  const pending = new Map<string, ReturnType<typeof start>>()

  function start(key: string, request: MobileFileRequest) {
    const controller = new AbortController()
    const readers = { count: 0, lease: undefined as MobileFileLease | undefined }
    const read = enqueue(controller.signal, async () => {
      const lease = await store.acquire(request, {
        signal: controller.signal,
        complete: true,
        image: true,
      })
      if (!lease.document.mimeType.startsWith('image/') || !lease.document.size) {
        lease.invalidate()
        lease.release()
        throw new Error('无法预览此图片')
      }
      readers.lease = lease
      if (!readers.count) lease.release()
      return lease
    }).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key)
    })
    const entry = { controller, read, readers }
    pending.set(key, entry)
    return entry
  }

  // Markdown and tool output can subscribe to the same file in one render.
  return async (request: MobileFileRequest, signal: AbortSignal): Promise<MobileFileLease> => {
    throwIfAborted(signal)
    const key = mobileFileKey(request)
    const entry = pending.get(key) ?? start(key, request)
    entry.readers.count++
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--entry.readers.count) return
      if (pending.get(key) === entry) {
        pending.delete(key)
        entry.controller.abort()
      }
      entry.readers.lease?.release()
    }
    signal.addEventListener('abort', release, { once: true })
    try {
      const lease = await entry.read
      throwIfAborted(signal)
      return { ...lease, release }
    } finally {
      signal.removeEventListener('abort', release)
    }
  }
}

export function createMarkdownImageLoader(
  store: MobileFileStore,
  loadRequest = createBoundedImageLoader(store)
) {
  return async (
    source: string | MobileFileRequest,
    owner: MobileWorkspaceFileTarget | null,
    apiBaseUrl: string,
    signal: AbortSignal
  ) => {
    throwIfAborted(signal)
    const request =
      typeof source === 'string' ? resolveMarkdownResource(source, owner, apiBaseUrl) : source
    return loadRequest(request, signal)
  }
}
