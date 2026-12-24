import { getMarkdownAttachmentId } from '../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import { mobileAttachmentRequest, resolveMobileFileLink } from '@/domain/mobileFiles'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileFileRequest } from '@/types/files'
import type { MobileFileStore } from './mobileFileStore'
import { mobileAbortError, throwIfAborted } from './mobileAbort'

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

// Bound automatic device reads across all mounted messages, leaving manual previews independent.
export function createBoundedImageLoader(store: MobileFileStore) {
  const waiting = new Set<() => void>()
  let active = 0
  return async (request: MobileFileRequest, signal: AbortSignal) => {
    throwIfAborted(signal)
    if (active >= 2) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          waiting.delete(resume)
          reject(mobileAbortError())
        }
        const resume = () => {
          waiting.delete(resume)
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        signal.addEventListener('abort', cancel, { once: true })
        waiting.add(resume)
      })
    } else active++
    try {
      throwIfAborted(signal)
      const lease = await store.acquire(request, { signal, complete: true, image: true })
      if (!lease.document.mimeType.startsWith('image/') || !lease.document.size) {
        store.invalidate(request, lease.document.uri)
        lease.release()
        throw new Error('无法预览此图片')
      }
      return lease
    } finally {
      const next = waiting.values().next().value
      if (next) next()
      else active--
    }
  }
}

export function createMarkdownImageLoader(
  store: MobileFileStore,
  loadRequest = createBoundedImageLoader(store)
) {
  return async (
    href: string,
    owner: MobileWorkspaceFileTarget | null,
    apiBaseUrl: string,
    signal: AbortSignal
  ) => {
    throwIfAborted(signal)
    const request = resolveMarkdownResource(href, owner, apiBaseUrl)
    return loadRequest(request, signal)
  }
}
