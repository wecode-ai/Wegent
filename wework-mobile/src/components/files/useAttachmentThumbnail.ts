import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { uploadedImagePreview } from '@/domain/mobileUploadPreview'
import { mobileFileKey } from '@/domain/mobileFiles'
import type { Attachment } from '@/types/runtime'
import type { MobileFilePreviewActions } from './FilePreviewContext'

export function attachmentKey(attachment: Attachment) {
  return `${attachment.id}:${mobileFileKey({ kind: 'attachment', attachment })}:${attachment.filename}`
}

export function useAttachmentThumbnail(
  attachment: Attachment,
  preview: MobileFilePreviewActions | null,
  load: boolean | 'retain' = true
) {
  const current = useRef(attachment)
  current.current = attachment
  const [failedUri, setFailedUri] = useState<string>()
  const [leasedUri, setLeasedUri] = useState<string | null>(null)
  const [failedLoad, setFailedLoad] = useState(false)
  const [loading, setLoading] = useState(false)
  const cachedAttachmentUri = preview?.cachedAttachmentUri
  const subscribeAttachmentCache = preview?.subscribeAttachmentCache
  const acquireCachedAttachment = preview?.acquireCachedAttachment
  const acquireAttachmentImage =
    load === true || (load === 'retain' && loading) ? preview?.acquireAttachmentImage : undefined
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeAttachmentCache?.(current.current, onStoreChange) ?? (() => {}),
    [subscribeAttachmentCache]
  )
  const getSnapshot = useCallback(
    () => cachedAttachmentUri?.(current.current) ?? null,
    [cachedAttachmentUri]
  )
  const snapshotUri = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const uploaded = uploadedImagePreview(attachment)
  const previewable = preview?.isAttachmentPreviewable?.(attachment)
  useLayoutEffect(() => {
    if (!acquireCachedAttachment || !snapshotUri || failedUri === snapshotUri) {
      setLeasedUri(null)
      return
    }
    const lease = acquireCachedAttachment(current.current)
    setLeasedUri(lease?.document.uri ?? null)
    return () => lease?.release()
  }, [acquireCachedAttachment, failedUri, snapshotUri])
  useEffect(() => {
    if (uploaded || !acquireAttachmentImage || !previewable || snapshotUri || failedLoad) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let lease: { release: () => void } | undefined
    setLoading(true)
    void acquireAttachmentImage(current.current, controller.signal)
      .then(acquired => {
        if (controller.signal.aborted) {
          acquired.release()
          return
        }
        lease = acquired
        setLoading(false)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setFailedLoad(true)
        setLoading(false)
      })
    return () => {
      controller.abort()
      lease?.release()
    }
  }, [acquireAttachmentImage, failedLoad, uploaded, previewable, snapshotUri])
  const cached = !acquireCachedAttachment || leasedUri === snapshotUri ? snapshotUri : null
  const uri = cached && cached !== failedUri ? cached : uploaded !== failedUri ? uploaded : null
  const status = !cachedAttachmentUri
    ? undefined
    : uri
      ? '已缓存'
      : previewable === false
        ? '仅桌面端可见'
        : loading
          ? '加载中'
          : '未加载'
  const onError = () => {
    if (!uri) return
    setFailedUri(uri)
    if (uri === uploaded) return
    setFailedLoad(true)
    preview?.invalidateAttachmentCache?.(attachment, uri)
  }
  return { uri, onError, loading, status }
}
