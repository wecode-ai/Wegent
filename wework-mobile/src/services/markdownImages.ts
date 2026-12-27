import { getMarkdownAttachmentId } from '../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import { mobileAttachmentRequest, resolveMobileFileLink } from '@/domain/mobileFiles'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileFileStore } from './mobileFileStore'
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

export function createMarkdownImageLoader(
  store: MobileFileStore,
  enqueue = createMarkdownReadQueue()
) {
  return (
    href: string,
    owner: MobileWorkspaceFileTarget | null,
    apiBaseUrl: string,
    signal: AbortSignal
  ) =>
    enqueue(signal, async () => {
      const request = resolveMarkdownResource(href, owner, apiBaseUrl)
      const lease = await store.acquire(request, { signal, complete: true })
      if (!lease.document.mimeType.startsWith('image/') || !lease.document.size) {
        store.invalidate(request, lease.document.uri)
        lease.release()
        throw new Error('无法预览此图片')
      }
      return lease
    })
}
