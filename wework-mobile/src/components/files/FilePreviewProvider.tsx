import { createBoundedImageLoader, createMarkdownImageLoader } from '@/services/markdownImages'
import { showErrorAlert } from '@/services/errorAlerts'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Keyboard, Linking } from 'react-native'
import {
  isAbsoluteWorkspacePath,
  normalizeAbsoluteWorkspacePath,
} from '../../../../packages/chat-core/src/workspace-file-contract'
import { workspaceParentPath } from '../../../../packages/chat-core/src/workspace-file-paths'
import { createMarkdownReadQueue } from '@/services/markdownReadQueue'
import {
  createVisualizationResources,
  readMobileVisualization,
} from '@/services/mobileVisualization'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import {
  isPhoneLocalFile,
  localAttachmentPath,
  mobileAttachmentRequest,
  mobileFileKey,
  mobileFileDevice,
  resolveMobileFileLink,
  workspaceAttachmentRequest,
} from '@/domain/mobileFiles'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import { MobileFileStore } from '@/services/mobileFileStore'
import { loadMobileWorkspaceChanges } from '@/services/mobileWorkspaceGit'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { Attachment, RuntimeTaskAddress } from '@/types/runtime'
import type { LoadedMobileFile, MobileFileRequest, RecentMobileFile } from '@/types/files'
import {
  FilePreviewContext,
  type AttachmentGallery,
  type AttachmentPreviewActions,
  type MobileFilePreviewActions,
} from './FilePreviewContext'
import { FilePreviewPresentation } from './FilePreviewPresentation'
import { FileBrowserModal, type FileLocation } from './FileBrowserModal'

type OpenLocation = FileLocation & {
  gallery?: AttachmentGallery & {
    messageId?: string
    owner: (image: Attachment) => MobileFileRequest
    backendSession: symbol
    requestImage: (image: Attachment) => MobileFileRequest
  }
}

export function FilePreviewProvider({
  api,
  apiBaseUrl,
  target: targetSnapshot,
  taskAddress,
  backendSession: backendIdentity = apiBaseUrl,
  subscribeRevocations,
  children,
}: {
  api: RuntimeApi
  apiBaseUrl: string
  target: MobileWorkspaceFileTarget | null
  taskAddress?: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'> | null
  backendSession?: string | null
  subscribeRevocations?: (listener: (ids: ReadonlySet<string>) => void) => () => void
  children: ReactNode
}) {
  // Work-list refreshes may create a new object for the same file owner.
  // Consumers must observe ownership changes, not snapshot object identity.
  const deviceId = targetSnapshot?.deviceId
  const path = targetSnapshot?.path
  const taskId = targetSnapshot?.taskId
  const workspaceSource = targetSnapshot?.workspaceSource
  // A task can run on a different device from its workspace storage.
  const attachmentOwner = taskAddress ?? targetSnapshot
  const attachmentDeviceId = attachmentOwner?.deviceId
  const attachmentTaskId = attachmentOwner?.taskId
  const attachmentScopeKey = JSON.stringify([attachmentDeviceId, attachmentTaskId])
  const target = useMemo<MobileWorkspaceFileTarget | null>(
    () =>
      deviceId !== undefined && path !== undefined
        ? {
            deviceId,
            path,
            ...(taskId !== undefined && { taskId }),
            ...(workspaceSource !== undefined && { workspaceSource }),
          }
        : null,
    [deviceId, path, taskId, workspaceSource]
  )
  const store = useMemo(() => new MobileFileStore(api), [api])
  const enqueue = useMemo(createMarkdownReadQueue, [])
  const revision = useRef(0)
  const revokedAt = useRef(new Map<string, number>())
  // Returning to an account must not reauthorize reads from its previous session.
  const backendSession = useMemo(() => Symbol(), [backendIdentity])
  const currentBackend = useRef(backendSession)
  currentBackend.current = backendSession
  const imageAccessRevision = useCallback(
    (request: MobileFileRequest) => {
      if (backendSession !== currentBackend.current && !isPhoneLocalFile(request))
        throw new Error('账号已变化，请重新打开图片')
      const id = mobileFileDevice(request)
      return id === undefined ? 0 : (revokedAt.current.get(id) ?? 0)
    },
    [backendSession]
  )
  const loadImageRequest = useMemo(
    () => createBoundedImageLoader(store, enqueue, imageAccessRevision),
    [store, enqueue, imageAccessRevision]
  )
  const loadImage = useMemo(
    () => createMarkdownImageLoader(store, loadImageRequest),
    [loadImageRequest, store]
  )
  const [locations, setLocations] = useState<OpenLocation[]>([])
  const [recent, setRecent] = useState<RecentMobileFile[]>([])
  const opening = useRef(0)
  useLayoutEffect(
    () =>
      subscribeRevocations?.(ids => {
        revision.current += 1
        for (const id of ids) revokedAt.current.set(id, revision.current)
        const retain = (request: MobileFileRequest) => {
          const id = mobileFileDevice(request)
          return id === undefined || !ids.has(id)
        }
        store.retain(retain)
        setRecent(current => current.filter(item => retain(item.request)))
        setLocations(current =>
          current.filter(location =>
            location.kind === 'file' ? retain(location.request) : !ids.has(location.target.deviceId)
          )
        )
      }),
    [subscribeRevocations, store]
  )
  const remoteSession = isPhoneLocalDeviceId(deviceId) ? undefined : backendSession
  const visualizationResource = useMemo(
    () =>
      createVisualizationResources((path, signal) =>
        enqueue(signal, () => {
          if (!target || (remoteSession !== undefined && remoteSession !== currentBackend.current))
            throw new Error('当前会话尚无可访问的文件目录')
          return readMobileVisualization(api, target, path, signal)
        })
      ),
    [api, target, remoteSession, enqueue]
  )
  const previousBackend = useRef(backendSession)
  useLayoutEffect(() => {
    if (previousBackend.current === backendSession) return
    previousBackend.current = backendSession
    store.retain(isPhoneLocalFile)
    setRecent(current => current.filter(item => isPhoneLocalFile(item.request)))
    setLocations(current =>
      current.filter(location =>
        location.kind === 'file'
          ? isPhoneLocalFile(location.request)
          : isPhoneLocalDeviceId(location.target.deviceId)
      )
    )
  }, [backendSession, store])
  useEffect(
    () => () => {
      opening.current += 1
      store.dispose()
    },
    [store]
  )
  useEffect(
    () => () => {
      opening.current += 1
    },
    [target?.deviceId, target?.path]
  )
  const close = useCallback(() => {
    opening.current += 1
    setLocations([])
  }, [])
  const showError = useCallback((cause: unknown) => {
    showErrorAlert(cause, { title: '无法打开文件' })
  }, [])
  const openFile = useCallback(
    (request: MobileFileRequest, gallery?: OpenLocation['gallery']) => {
      Keyboard.dismiss()
      opening.current += 1
      if (request.kind === 'git-diff') store.invalidate(request)
      setLocations([{ kind: 'file', request, ...(gallery && { gallery }) }])
    },
    [store]
  )
  const openLinkWithTarget = useCallback(
    async (href: string, owner: MobileWorkspaceFileTarget | null, withinBrowser = false) => {
      const sequence = ++opening.current
      const started = revision.current
      const stillOwned = () =>
        (currentBackend.current === backendSession || isPhoneLocalDeviceId(owner?.deviceId)) &&
        (!owner || (revokedAt.current.get(owner.deviceId) ?? 0) <= started)
      try {
        const attachment = mobileAttachmentRequest(href, apiBaseUrl)
        if (attachment) {
          Keyboard.dismiss()
          setLocations(previous => [
            ...(withinBrowser ? previous : []),
            { kind: 'file', request: attachment },
          ])
          return
        }
        // Browser input and preview callbacks already carry paths, not raw Markdown destinations.
        const resolved = resolveMobileFileLink(href, owner, withinBrowser ? 'reference' : 'open')
        if (resolved.kind === 'external') {
          await Linking.openURL(resolved.url)
          return
        }
        if (resolved.kind === 'none') return
        let location: FileLocation
        if (resolved.kind === 'directory') location = { kind: 'directory', target: resolved.target }
        else {
          const request = resolved.request
          location = { kind: 'file', request }
          if (request.kind === 'workspace' && !request.lineStart) {
            const listing = await api.listWorkspaceDirectory(
              request.target.deviceId,
              workspaceParentPath(request.path),
              request.target.path,
              request.target.taskId
            )
            if (listing.entries.some(entry => entry.path === request.path && entry.isDirectory))
              location = { kind: 'directory', target: { ...request.target, path: request.path } }
          }
        }
        if (sequence !== opening.current || !stillOwned()) return
        Keyboard.dismiss()
        setLocations(previous => [...(withinBrowser ? previous : []), location])
      } catch (cause) {
        if (sequence === opening.current && stillOwned()) showError(cause)
      }
    },
    [api, apiBaseUrl, backendSession, showError]
  )
  const canReadRemoteTaskAttachment = typeof api.readTaskAttachmentFileChunk === 'function'
  const routeAttachment = useCallback(
    (attachment: Attachment): MobileFileRequest => {
      const ref = attachment.workspace_file
      if (ref) {
        if (isPhoneLocalDeviceId(ref.device_id) && !isPhoneLocalDeviceId(target?.deviceId))
          throw new Error('当前会话不能访问手机本地文件')
        const route = api.resolveFileDeviceId(ref.device_id, target?.deviceId)
        return workspaceAttachmentRequest(ref, route, target)
      }
      if (
        canReadRemoteTaskAttachment &&
        !isPhoneLocalDeviceId(attachmentDeviceId) &&
        (!Number.isSafeInteger(attachment.id) || attachment.id <= 0) &&
        attachmentDeviceId &&
        attachmentTaskId &&
        localAttachmentPath(attachment)
      ) {
        return {
          kind: 'attachment',
          attachment,
          deviceId: attachmentDeviceId,
          taskId: attachmentTaskId,
        }
      }
      const qualified = qualifyAttachmentForTarget(attachment, target)
      if (qualified.workspace_file) {
        return {
          kind: 'attachment',
          attachment: qualified,
          ...(qualified.workspace_file.device_id === target?.deviceId && target.taskId
            ? { taskId: target.taskId }
            : {}),
        }
      }
      return {
        kind: 'attachment',
        attachment: qualified,
      }
    },
    [api, attachmentDeviceId, attachmentTaskId, canReadRemoteTaskAttachment, target]
  )
  // The transcript retains gallery identities while recycling cells. Pruned history must
  // not keep the original device directories alive for the rest of the task.
  const groups = useMemo(() => new WeakMap<object, typeof routeAttachment>(), [routeAttachment])
  const activeGallery = useRef<OpenLocation['gallery']>(undefined)
  const attachments = useMemo(() => {
    // A replacement row must not restart an in-flight thumbnail read. Keep
    // callbacks stable for a route only within this backend session.
    const previews = new WeakMap<typeof routeAttachment, AttachmentPreviewActions>()
    // Pin an inventory version, not the bytes or a resolved path for every sibling.
    // A refreshed transcript can replace both the array and its attachment objects.
    function captureRoute() {
      const resolve = api.fileDeviceResolver()
      const openedAt = revision.current
      return (image: Attachment) => {
        const request = routeAttachment(image)
        const ref = image.workspace_file
        if (
          imageAccessRevision(request) > openedAt ||
          (ref && resolve(ref.device_id, target?.deviceId) !== mobileFileDevice(request))
        )
          throw new Error('此设备的文件访问权限已失效')
        return request
      }
    }
    function create(
      requestImage: typeof routeAttachment,
      messageId?: string
    ): AttachmentPreviewActions {
      // Cache probes fail closed. On explicit opens report the routing error.
      function previewRequest(image: Attachment) {
        try {
          const request = requestImage(image)
          if (
            request.kind === 'attachment' &&
            !request.attachment.workspace_file &&
            !request.deviceId &&
            (!Number.isSafeInteger(image.id) || image.id <= 0)
          )
            return null
          return request
        } catch {
          return null
        }
      }
      return {
        openAttachment(attachment, gallery) {
          try {
            const grouped =
              gallery && gallery.images[gallery.index] === attachment && gallery.images.length > 1
            const read = grouped && requestImage === routeAttachment ? captureRoute() : requestImage
            openFile(
              read(attachment),
              grouped
                ? {
                    ...gallery,
                    messageId,
                    owner: routeAttachment,
                    backendSession,
                    requestImage: read,
                  }
                : undefined
            )
          } catch (cause) {
            showError(cause)
          }
        },
        isAttachmentPreviewable: image => previewRequest(image) !== null,
        cachedAttachmentUri(image) {
          const request = previewRequest(image)
          return request ? store.cachedUri(request) : null
        },
        subscribeAttachmentCache(image, listener) {
          const request = previewRequest(image)
          return request ? store.subscribeCached(request, listener) : () => {}
        },
        acquireCachedAttachment(image) {
          const request = previewRequest(image)
          return request ? store.acquireCached(request) : null
        },
        acquireAttachmentImage: async (image, signal) =>
          loadImageRequest(requestImage(image), signal),
        invalidateAttachmentCache(image, uri) {
          const request = previewRequest(image)
          if (request) store.invalidate(request, uri)
        },
      }
    }
    return {
      ...create(routeAttachment),
      forGallery(row: { id: string }, grouped: boolean, previous?: { id: string }) {
        const active = activeGallery.current
        const existing =
          groups.get(row) ??
          (previous?.id === row.id ? groups.get(previous) : undefined) ??
          (active?.messageId === row.id && active.owner === routeAttachment
            ? active.requestImage
            : undefined)
        if (!existing && !grouped) return
        const read = existing ?? captureRoute()
        groups.set(row, read)
        let preview = previews.get(read)
        if (!preview) {
          preview = create(read, row.id)
          previews.set(read, preview)
        }
        return preview
      },
    }
  }, [
    api,
    backendSession,
    groups,
    imageAccessRevision,
    loadImageRequest,
    openFile,
    routeAttachment,
    showError,
    store,
    target,
  ])
  const actions = useMemo<MobileFilePreviewActions>(
    () => ({
      target,
      openFile,
      isCurrentFileDevice: device => {
        if (!target) return false
        try {
          return api.resolveFileDeviceId(device, target.deviceId) === target.deviceId
        } catch {
          // Ambiguous references must not hide a Markdown image on the selected device.
          return false
        }
      },
      visualizationResource,
      openVisualization: location => {
        Keyboard.dismiss()
        opening.current += 1
        setLocations([location])
      },
      acquireImage: async (source, signal) =>
        loadImage(
          typeof source === 'string' ? source : routeAttachment(source),
          target,
          apiBaseUrl,
          signal
        ),
      loadChanges: (selection, signal) => {
        if (!target) return Promise.reject(new Error('当前会话尚无可访问的文件目录'))
        return loadMobileWorkspaceChanges(api, target, selection, signal)
      },
      openBrowser: () => {
        Keyboard.dismiss()
        opening.current += 1
        if (!target) {
          showError(new Error('当前会话尚无可访问的文件目录'))
          return
        }
        setLocations([{ kind: 'directory', target }])
      },
      openChangesBrowser: (selection = { mode: 'branch' }) => {
        Keyboard.dismiss()
        opening.current += 1
        if (!target) {
          showError(new Error('当前会话尚无可访问的文件目录'))
          return
        }
        setLocations([{ kind: 'changes', target, selection }])
      },
      openLink: href => {
        void openLinkWithTarget(href, target)
      },
      openWorkspaceFile: (path, lineStart, lineEnd) => {
        try {
          const resolved = resolveMobileFileLink(path, target)
          if (resolved.kind !== 'file' || resolved.request.kind !== 'workspace') return
          openFile({
            ...resolved.request,
            lineStart: lineStart ?? resolved.request.lineStart,
            lineEnd: lineEnd ?? resolved.request.lineEnd,
          })
        } catch (cause) {
          showError(cause)
        }
      },
      ...attachments,
      attachmentScopeKey,
      openChanges: (summary, path) =>
        openFile({ kind: 'diff', summary, path, taskId: target?.taskId }),
    }),
    [
      api,
      apiBaseUrl,
      attachmentScopeKey,
      attachments,
      routeAttachment,
      loadImage,
      visualizationResource,
      target,
      openFile,
      openLinkWithTarget,
      showError,
    ]
  )

  // Only revoking this file's owner should invalidate the modal's load callback.
  const location = locations.at(-1)
  // Never resolve a sibling against a different task, workspace or backend.
  const gallery =
    location?.gallery?.owner === routeAttachment &&
    (location.gallery.backendSession === backendSession ||
      (location.kind === 'file' && isPhoneLocalFile(location.request)))
      ? location.gallery
      : undefined
  const loadedGallery = useRef<typeof gallery>(undefined)
  // Closing a pending or failed page must not restart its read in the chat.
  useLayoutEffect(
    () => () => {
      const last = activeGallery.current
      activeGallery.current = undefined
      if (last && last === loadedGallery.current) last.onSelect(last.index)
      loadedGallery.current = undefined
    },
    [gallery?.onSelect]
  )
  useLayoutEffect(() => {
    activeGallery.current = gallery
  }, [gallery])
  const stepImage = (delta: -1 | 1) => {
    if (!gallery || gallery !== activeGallery.current || (delta !== -1 && delta !== 1)) return
    const count = gallery.images.length
    const index = (gallery.index + delta + count) % count
    const image = gallery.images[index]
    if (!image) return
    try {
      const request = gallery.requestImage(image)
      opening.current += 1
      setLocations(current =>
        current.at(-1) === location
          ? [...current.slice(0, -1), { kind: 'file', request, gallery: { ...gallery, index } }]
          : current
      )
    } catch (cause) {
      showError(cause)
    }
  }
  const previewDevice = location?.kind === 'file' ? mobileFileDevice(location.request) : undefined
  const previewRevision = previewDevice && revokedAt.current.get(previewDevice)
  const previewBackend =
    location?.kind === 'file' && isPhoneLocalFile(location.request) ? undefined : backendSession
  const remember = useCallback(
    (request: MobileFileRequest, document: LoadedMobileFile) => {
      if (previewBackend !== currentBackend.current && !isPhoneLocalFile(request)) return
      const id = mobileFileDevice(request)
      if (id !== previewDevice || (id && revokedAt.current.get(id) !== previewRevision)) return
      const key = mobileFileKey(request)
      setRecent(previous =>
        [
          {
            key,
            request,
            name: document.name,
            path: document.path,
            position: previous.find(item => item.key === key)?.position ?? 0,
          },
          ...previous.filter(item => item.key !== key),
        ].slice(0, 30)
      )
    },
    [previewBackend, previewDevice, previewRevision]
  )
  const position = useCallback(
    (request: MobileFileRequest, value: number) => {
      if (backendSession !== currentBackend.current && !isPhoneLocalFile(request)) return
      const key = mobileFileKey(request)
      setRecent(previous =>
        previous.map(item => (item.key === key ? { ...item, position: value } : item))
      )
    },
    [backendSession]
  )

  return (
    <FilePreviewContext.Provider value={actions}>
      <FilePreviewPresentation
        onDismiss={close}
        preview={
          location ? (
            <FileBrowserModal
              api={api}
              apiBaseUrl={apiBaseUrl}
              store={store}
              location={location}
              gallery={
                gallery && {
                  index: gallery.index,
                  count: gallery.images.length,
                  onStep: stepImage,
                  onDisplayChange: displayed => {
                    if (activeGallery.current === gallery)
                      loadedGallery.current = displayed ? gallery : undefined
                  },
                }
              }
              recent={recent}
              onClose={close}
              onBack={() => {
                opening.current += 1
                setLocations(current => current.slice(0, -1))
              }}
              onNavigate={location => {
                opening.current += 1
                if (location.kind === 'file' && location.request.kind === 'git-diff')
                  store.invalidate(location.request)
                setLocations(current => [...current, location])
              }}
              onLoaded={remember}
              onPositionChange={position}
              onLink={(href, owner) => {
                void openLinkWithTarget(href, owner, true)
              }}
            />
          ) : null
        }
      >
        {children}
      </FilePreviewPresentation>
    </FilePreviewContext.Provider>
  )
}

function qualifyAttachmentForTarget(
  attachment: Attachment,
  target: MobileWorkspaceFileTarget | null
): Attachment {
  const candidatePath = localAttachmentPath(attachment)
  if (
    attachment.workspace_file ||
    (Number.isSafeInteger(attachment.id) && attachment.id > 0) ||
    !target?.deviceId ||
    !target.path ||
    !candidatePath ||
    candidatePath.includes('\0') ||
    candidatePath.split(/[\\/]/).includes('..') ||
    !isAbsoluteWorkspacePath(candidatePath, target.path)
  ) {
    return attachment
  }
  try {
    const normalizedRoot = normalizeAbsoluteWorkspacePath(
      target.path,
      'Workspace path must be absolute'
    )
    const normalizedFile = normalizeAbsoluteWorkspacePath(
      candidatePath,
      'Attachment path must be absolute'
    )
    const isWindows = /^[a-z]:\//i.test(normalizedRoot) || normalizedRoot.startsWith('//')
    const comparableRoot = isWindows ? normalizedRoot.toLowerCase() : normalizedRoot
    const comparableFile = isWindows ? normalizedFile.toLowerCase() : normalizedFile
    const rootPrefix = comparableRoot.endsWith('/') ? comparableRoot : `${comparableRoot}/`
    if (comparableFile === comparableRoot || !comparableFile.startsWith(rootPrefix)) {
      return attachment
    }
    return {
      ...attachment,
      workspace_file: {
        device_id: target.deviceId,
        workspace_path: normalizedRoot,
        path: normalizedFile,
      },
    }
  } catch {
    return attachment
  }
}
