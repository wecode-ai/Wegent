import { collectWorkspaceFileBytes, MAX_WORKSPACE_FILE_BYTES } from '@/lib/workspace-file-bytes'
import { getErrorMessage } from '@/lib/error-message'
import { formatOperationError } from '@/lib/operation-error'
import { flushSync } from 'react-dom'
import type { TFunction } from 'i18next'
import { resolveWorkspaceFilePath, workspaceParentPath } from './workspaceFilePaths'
import { createWorkspaceDirectoryState } from './workspaceDirectoryState'
import {
  createFilePreviewTraceId,
  filePreviewElapsedMs,
  filePreviewPathMetadata,
  logFilePreviewDiagnostic,
  scheduleFilePreviewMainThreadProbe,
} from '@/lib/file-preview-diagnostics'
import { publishSelectedTextSelection } from '@/lib/selected-text-drag'
import { track } from '@/telemetry/client'
import type {
  WorkspaceFileApi,
  WorkspaceFileEntry,
  WorkspaceFileOpenOptions,
  WorkspaceFileOpenRequest,
  WorkspaceTextFileResponse,
  WorkspaceFileChunkResponse,
  WorkspaceTarget,
} from '@/types/workspace-files'
import type { FileWorkspacePanelProps } from './FileWorkspacePanel'
import {
  isHtmlFile,
  isLikelyTextContent,
  isPreviewableTextFile,
  mimeTypeForFileName,
  workspaceFilePreviewKind,
} from './workspaceFileTypes'
import {
  forgetUnsavedWorkspaceFile,
  readUnsavedWorkspaceFile,
  saveClosingWorkspaceFile,
  type UnsavedWorkspaceFile,
} from './unsavedWorkspaceFiles'

// Keep the retained preview observable across slower Windows IPC control round trips.
const ELECTRON_E2E_FILE_TRANSITION_MS = 1_000
const WORKSPACE_FILE_AUTOSAVE_DELAY_MS = 3_000

async function preserveElectronE2EFileTransition(): Promise<void> {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return
  await new Promise(resolve => window.setTimeout(resolve, ELECTRON_E2E_FILE_TRANSITION_MS))
}

interface PreviewLineTarget {
  filePath: string
  lineStart: number
  lineEnd?: number
}

interface FileReadOptions extends WorkspaceFileOpenOptions {
  preserveView?: boolean
}

interface WorkspaceBinaryPreview {
  path: string
  name: string
  size: number
  modifiedAt?: string | null
  file: File
  traceId: string
}

interface FilePreviewLoadingProgress {
  loadedBytes: number
  totalBytes: number | null
}

function decodeBase64(value: string): Uint8Array {
  const decoded = atob(value)
  return Uint8Array.from(decoded, character => character.charCodeAt(0))
}

function createPreviewLineTarget(
  filePath: string,
  options?: WorkspaceFileOpenOptions
): PreviewLineTarget | null {
  if (typeof options?.lineStart !== 'number') return null
  return {
    filePath,
    lineStart: options.lineStart,
    lineEnd: options.lineEnd,
  }
}

export type FileWorkspaceCallbacks = Pick<
  FileWorkspacePanelProps,
  'onDirtyChange' | 'onSelectionChange' | 'initialSelection' | 'openFileRequest'
> & { t: TFunction<'common'> }

interface FileWorkspaceState {
  selectedFilePath: string | null
  selectedPathIsDirectory: boolean
  attachmentPreview: WorkspaceFileOpenRequest['attachment']
  preview: (WorkspaceTextFileResponse & { htmlContent?: string }) | null
  editedContent: string
  loadVersion: number | undefined
  binaryPreview: WorkspaceBinaryPreview | null
  previewLineTarget: PreviewLineTarget | null
  previewLoading: boolean
  previewTransitionVisible: boolean
  previewLoadingProgress: FilePreviewLoadingProgress | null
  previewError: string | null
  editing: boolean
  previewMode: 'preview' | 'source'
  saving: boolean
  saveError: string | null
  /** The save was refused because the file changed on disk. */
  saveConflict: boolean
  directoryTreeVisible: boolean
  dirty: boolean
  directory: ReturnType<ReturnType<typeof createWorkspaceDirectoryState>['getSnapshot']>
}
const dirtyOwners = new WeakMap<NonNullable<FileWorkspaceCallbacks['onDirtyChange']>, object>()

/** One target and API scope owns file reads, edits, pending navigation and directory state. */
export function createFileWorkspacePanelState(
  stableTarget: WorkspaceTarget | null,
  api: WorkspaceFileApi
) {
  const {
    listWorkspaceEntries,
    readWorkspaceTextFile,
    readWorkspaceFileChunk,
    writeWorkspaceTextFile,
  } = api
  const directories = createWorkspaceDirectoryState(
    stableTarget?.path ?? '',
    stableTarget
      ? path => listWorkspaceEntries(stableTarget.deviceId, path, stableTarget.path)
      : null,
    Boolean(stableTarget)
  )
  const listeners = new Set<() => void>()
  let snapshot: FileWorkspaceState = {
    selectedFilePath: null,
    selectedPathIsDirectory: false,
    attachmentPreview: undefined,
    preview: null,
    editedContent: '',
    loadVersion: undefined,
    binaryPreview: null,
    previewLineTarget: null,
    previewLoading: false,
    previewTransitionVisible: false,
    previewLoadingProgress: null,
    previewError: null,
    editing: false,
    previewMode: 'preview',
    saving: false,
    saveError: null,
    saveConflict: false,
    directoryTreeVisible: true,
    dirty: false,
    directory: directories.getSnapshot(),
  }
  let callbacks: FileWorkspaceCallbacks | undefined
  let stopDirectories: (() => void) | undefined
  let fileRequestSequence = 0
  let editVersion = 0
  let lifetime = 0
  let saving = false
  let activeSave: Promise<WorkspaceTextFileResponse> | null = null
  let closedEdits: UnsavedWorkspaceFile | null = null
  let pendingNavigation: (() => void) | null = null
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined
  let autosaveKey = ''
  let lastDirty: { callback: FileWorkspaceCallbacks['onDirtyChange']; dirty: boolean } | undefined
  let dirtyLease: object = {}
  let handledRequest: { key: string; attachment: WorkspaceFileOpenRequest['attachment'] } | null =
    null
  let handledInitial = ''
  let inputVersion = 0
  const isDirty = () =>
    Boolean(
      snapshot.preview?.editable &&
      writeWorkspaceTextFile &&
      snapshot.editedContent !== snapshot.preview.content
    )
  const reportDirty = () => {
    if (!callbacks || !listeners.size) return
    if (
      lastDirty &&
      lastDirty.callback === callbacks.onDirtyChange &&
      lastDirty.dirty === snapshot.dirty
    )
      return
    lastDirty = { callback: callbacks.onDirtyChange, dirty: snapshot.dirty }
    callbacks.onDirtyChange?.(snapshot.dirty)
  }
  const synchronize = () => {
    directories.updateReveal({
      selectedPath: snapshot.selectedFilePath,
      visible: snapshot.directoryTreeVisible && !snapshot.selectedPathIsDirectory,
      refreshVersion: 0,
      errorMessage: callbacks?.t('workbench.workspace_file_load_failed', '加载文件失败'),
    })
    reportDirty()
    const key = JSON.stringify([
      snapshot.preview?.path,
      snapshot.preview?.revision,
      snapshot.loadVersion,
      editVersion,
      snapshot.dirty,
      snapshot.saving,
      snapshot.saveError,
    ])
    if (key !== autosaveKey) {
      autosaveKey = key
      clearTimeout(autosaveTimer)
      if (snapshot.dirty && !snapshot.saving && !snapshot.saveError)
        autosaveTimer = setTimeout(() => void saveFile(), WORKSPACE_FILE_AUTOSAVE_DELAY_MS)
    }
  }
  const publish = (patch: Partial<FileWorkspaceState>) => {
    if (!listeners.size) return
    snapshot = { ...snapshot, ...patch }
    snapshot = { ...snapshot, dirty: isDirty() }
    synchronize()
    listeners.forEach(listener => listener())
  }
  const setAttachmentPreview = (attachmentPreview: FileWorkspaceState['attachmentPreview']) =>
    publish({ attachmentPreview })
  const setBinaryPreview = (binaryPreview: FileWorkspaceState['binaryPreview']) =>
    publish({ binaryPreview })
  const setPreviewLineTarget = (previewLineTarget: FileWorkspaceState['previewLineTarget']) =>
    publish({ previewLineTarget })
  const setPreviewTransitionVisible = (
    previewTransitionVisible: FileWorkspaceState['previewTransitionVisible']
  ) => publish({ previewTransitionVisible })
  const setPreviewLoadingProgress = (
    previewLoadingProgress: FileWorkspaceState['previewLoadingProgress']
  ) => publish({ previewLoadingProgress })
  const setPreviewError = (previewError: FileWorkspaceState['previewError']) =>
    publish({ previewError })
  const setEditing = (editing: FileWorkspaceState['editing']) => publish({ editing })
  const setSaving = (saving: FileWorkspaceState['saving']) => publish({ saving })
  const clearSaveError = () => publish({ saveError: null, saveConflict: false })
  // Classify the raw executor error; the displayed message is localized.
  const saveFailure = (error: unknown, t: FileWorkspaceCallbacks['t']) => {
    const saveConflict = getErrorMessage(error, '').includes('changed on disk')
    return {
      saveConflict,
      saveError: saveConflict
        ? t('workbench.workspace_file_conflict')
        : formatOperationError(error, t('workbench.workspace_file_save_failed')),
    }
  }
  const setDirectoryTreeVisible = (
    directoryTreeVisible: FileWorkspaceState['directoryTreeVisible']
  ) => publish({ directoryTreeVisible })
  const clearTextSelection = (path: string) => {
    publishSelectedTextSelection(`workspace-editor:${path}`, null)
    publishSelectedTextSelection(`workspace-preview:${path}`, null)
  }
  const clearDocument = () => publish({ preview: null, editedContent: '', loadVersion: undefined })
  function readPreviewMode(file: WorkspaceTextFileResponse, options?: FileReadOptions) {
    if (options?.preserveView) return snapshot.previewMode
    return isHtmlFile(file.name) && options?.lineStart !== undefined ? 'source' : 'preview'
  }
  function acceptRead(
    file: NonNullable<FileWorkspaceState['preview']>,
    loadVersion: number,
    options?: FileReadOptions
  ) {
    const previous = snapshot.preview
    // Rebinding the same file would reset the viewport and re-publish a stale editor selection.
    if (
      options?.preserveView &&
      file.revision &&
      previous?.path === file.path &&
      previous.revision === file.revision &&
      previous.editable === file.editable &&
      previous.truncated === file.truncated &&
      previous.name === file.name &&
      previous.size === file.size
    ) {
      // The executor hashes only the text prefix. Refresh or invalidate the full
      // HTML separately without rebinding the unchanged source editor.
      if (previous.htmlContent !== undefined || file.htmlContent !== undefined)
        publish({ preview: file })
      return
    }

    if (options?.preserveView && previous?.path === file.path) clearTextSelection(file.path)
    const previewMode = readPreviewMode(file, options)
    publish({
      binaryPreview: null,
      preview: file,
      editedContent: file.content,
      loadVersion,
      // A jump to a line belongs to the open request, not a subsequent reload from disk.
      previewLineTarget: options?.preserveView ? null : snapshot.previewLineTarget,
      previewMode,
      editing:
        Boolean(file.editable && writeWorkspaceTextFile) &&
        (!isPreviewableTextFile(file.name) || previewMode === 'source'),
    })
  }
  const acceptSave = (
    path: string,
    version: number | undefined,
    file: WorkspaceTextFileResponse,
    content: string
  ) => {
    if (snapshot.preview?.path !== path || snapshot.loadVersion !== version) return
    publish({
      preview: file,
      editedContent: snapshot.editedContent === content ? file.content : snapshot.editedContent,
    })
  }
  const openTreeDirectory = directories.openDirectory
  function navigate(action: () => void) {
    if (!listeners.size) return
    if (isDirty() || saving) {
      pendingNavigation = action
      if (isDirty() && !saving) void saveFile()
    } else {
      pendingNavigation = null
      action()
    }
  }
  async function openFile(entry: WorkspaceFileEntry, options?: FileReadOptions): Promise<void> {
    if (!stableTarget || entry.isDirectory || !listeners.size || !callbacks) return
    const t = callbacks.t
    const traceId = options?.traceId ?? createFilePreviewTraceId()
    const pathMetadata = filePreviewPathMetadata(entry.path)
    const requestId = fileRequestSequence + 1
    const readEditVersion = editVersion
    const deferIfEdited = () => {
      if (pendingNavigation) return true
      if (editVersion === readEditVersion) return false
      navigate(() => void openFile(entry, options))
      return true
    }
    const nextLineTarget = options?.preserveView
      ? snapshot.previewLineTarget
      : createPreviewLineTarget(entry.path, options)
    fileRequestSequence = requestId
    logFilePreviewDiagnostic(traceId, 'open_file_start', {
      ...pathMetadata,
      requestId,
      workspaceSource: stableTarget.workspaceSource ?? null,
    })
    const previousPreviewPath = snapshot.preview?.path ?? null
    if (previousPreviewPath && previousPreviewPath !== entry.path)
      clearTextSelection(previousPreviewPath)
    // Same-file refresh has its own feedback inside the existing toolbar button.
    if (!options?.preserveView) flushSync(() => setPreviewTransitionVisible(true))
    publish({
      selectedFilePath: entry.path,
      selectedPathIsDirectory: false,
      previewLineTarget: nextLineTarget,
      previewLoading: true,
      previewLoadingProgress: null,
      previewError: null,
      saveError: null,
      saveConflict: false,
    })
    if (!options?.preserveView)
      callbacks.onSelectionChange?.({ path: entry.path, isDirectory: false })
    logFilePreviewDiagnostic(traceId, 'preview_loading_set', { requestId })
    scheduleFilePreviewMainThreadProbe(traceId, 'preview_loading_set')
    try {
      // Look for retained edits first: the file on disk may be gone or no longer be text.
      const unsaved = await readUnsavedWorkspaceFile(stableTarget.deviceId, entry.path)
      if (fileRequestSequence !== requestId || !listeners.size) return
      if (unsaved) {
        if (deferIfEdited()) return
        forgetUnsavedWorkspaceFile(unsaved)
        publish({
          binaryPreview: null,
          preview: unsaved.file,
          editedContent: unsaved.content,
          loadVersion: requestId,
          previewMode: 'source',
          editing: true,
          ...saveFailure(unsaved.error, t),
        })
        return
      }
      const previewKind = workspaceFilePreviewKind(entry.path)
      let firstChunk: WorkspaceFileChunkResponse | null = null
      let firstChunkBytes: Uint8Array | null = null
      let readAsText = previewKind === 'text'
      if (previewKind === 'unknown') {
        if (!readWorkspaceFileChunk) {
          throw new Error('File content detection is unavailable')
        }
        firstChunk = await readWorkspaceFileChunk(
          stableTarget.deviceId,
          entry.path,
          0,
          stableTarget.path
        )
        if (fileRequestSequence !== requestId || !listeners.size) return
        firstChunkBytes = decodeBase64(firstChunk.contentBase64)
        readAsText = isLikelyTextContent(firstChunkBytes)
      }
      if (readAsText) {
        const file = await readWorkspaceTextFile(
          stableTarget.deviceId,
          entry.path,
          stableTarget.path
        )
        if (fileRequestSequence !== requestId || !listeners.size) return
        let htmlContent: string | undefined
        if (
          file.truncated &&
          isHtmlFile(file.name) &&
          readPreviewMode(file, options) === 'preview'
        ) {
          const failure = t(
            'workbench.workspace_html_read_failed',
            '无法完整读取 HTML，请刷新重试或在浏览器中打开。'
          )
          if (!readWorkspaceFileChunk || file.size > MAX_WORKSPACE_FILE_BYTES)
            throw new Error(failure)
          const bytes = await collectWorkspaceFileBytes(async offset => {
            const chunk = await readWorkspaceFileChunk(
              stableTarget.deviceId,
              entry.path,
              offset,
              stableTarget.path
            )
            if (
              fileRequestSequence !== requestId ||
              !listeners.size ||
              chunk.size !== file.size ||
              chunk.modifiedAt !== file.modifiedAt
            )
              throw new Error(failure)
            return chunk
          }, 'html').catch(() => {
            throw new Error(failure)
          })
          htmlContent = new TextDecoder().decode(bytes)
        }
        await preserveElectronE2EFileTransition()
        if (fileRequestSequence !== requestId || !listeners.size) return
        if (deferIfEdited()) return
        acceptRead(htmlContent === undefined ? file : { ...file, htmlContent }, requestId, options)
        return
      }
      if (!readWorkspaceFileChunk) {
        throw new Error('Binary file preview is unavailable')
      }
      const chunks: Uint8Array[] = firstChunkBytes ? [firstChunkBytes] : []
      let offset = firstChunkBytes?.byteLength ?? 0
      let chunk = firstChunk
      if (chunk) {
        setPreviewLoadingProgress({
          loadedBytes: Math.min(offset, chunk.size),
          totalBytes: chunk.size > 0 ? chunk.size : null,
        })
      }
      while (!chunk?.eof) {
        const chunkStartedAt = performance.now()
        logFilePreviewDiagnostic(traceId, 'file_chunk_start', {
          requestId,
          offset,
        })
        const nextChunk = await readWorkspaceFileChunk(
          stableTarget.deviceId,
          entry.path,
          offset,
          stableTarget.path
        )
        logFilePreviewDiagnostic(traceId, 'file_chunk_end', {
          requestId,
          offset,
          durationMs: filePreviewElapsedMs(chunkStartedAt),
          responseBytes: nextChunk.contentBase64.length,
          fileSize: nextChunk.size,
          eof: nextChunk.eof,
        })
        scheduleFilePreviewMainThreadProbe(traceId, 'file_chunk_end')
        if (fileRequestSequence !== requestId || !listeners.size) return
        chunk = nextChunk
        const decodeStartedAt = performance.now()
        chunks.push(decodeBase64(chunk.contentBase64))
        logFilePreviewDiagnostic(traceId, 'base64_decode_end', {
          requestId,
          offset,
          durationMs: filePreviewElapsedMs(decodeStartedAt),
          decodedBytes: chunks[chunks.length - 1].byteLength,
        })
        offset += chunks[chunks.length - 1].byteLength
        setPreviewLoadingProgress({
          loadedBytes: Math.min(offset, chunk.size),
          totalBytes: chunk.size > 0 ? chunk.size : null,
        })
      }
      if (fileRequestSequence !== requestId || !listeners.size) return
      if (!chunk) throw new Error('Failed to read workspace file')
      const fileConstructionStartedAt = performance.now()
      const binaryFile = new File(
        chunks.map(part => {
          const copy = new Uint8Array(part.byteLength)
          copy.set(part)
          return copy.buffer
        }),
        chunk.name,
        { type: mimeTypeForFileName(chunk.name) }
      )
      logFilePreviewDiagnostic(traceId, 'file_constructed', {
        requestId,
        durationMs: filePreviewElapsedMs(fileConstructionStartedAt),
        fileSize: chunk.size,
        chunkCount: chunks.length,
      })
      if (deferIfEdited()) return
      clearDocument()
      setEditing(false)
      setBinaryPreview({
        path: chunk.path,
        name: chunk.name,
        size: chunk.size,
        modifiedAt: chunk.modifiedAt,
        file: binaryFile,
        traceId,
      })
      logFilePreviewDiagnostic(traceId, 'binary_preview_state_queued', { requestId })
      scheduleFilePreviewMainThreadProbe(traceId, 'binary_preview_state_queued')
    } catch (error) {
      if (fileRequestSequence !== requestId || !listeners.size || deferIfEdited()) return
      logFilePreviewDiagnostic(traceId, 'open_file_failed', {
        requestId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      clearDocument()
      setEditing(false)
      clearSaveError()
      setBinaryPreview(null)
      setPreviewLineTarget(null)
      setPreviewError(
        error instanceof Error
          ? error.message
          : t('workbench.workspace_file_preview_failed', '读取文件失败')
      )
    } finally {
      if (fileRequestSequence === requestId && listeners.size) {
        publish({
          previewLoading: false,
          previewTransitionVisible: false,
          previewLoadingProgress: null,
        })
        logFilePreviewDiagnostic(traceId, 'preview_loading_clear_queued', { requestId })
        scheduleFilePreviewMainThreadProbe(traceId, 'preview_loading_clear_queued')
      } else {
        logFilePreviewDiagnostic(traceId, 'preview_loading_clear_skipped', {
          requestId,
          currentRequestId: fileRequestSequence,
        })
      }
    }
  }
  function openFilePath(path: string, options?: FileReadOptions) {
    if (!stableTarget || !listeners.size) return
    const resolvedPath = resolveWorkspaceFilePath(stableTarget, path)
    if (!resolvedPath) return
    const traceId = options?.traceId ?? createFilePreviewTraceId()
    const tracedOptions = { ...options, traceId }
    const pathMetadata = filePreviewPathMetadata(resolvedPath)
    logFilePreviewDiagnostic(traceId, 'open_file_path_start', pathMetadata)
    scheduleFilePreviewMainThreadProbe(traceId, 'open_file_path_start')

    const openDirectoryPath = () => {
      fileRequestSequence += 1
      publish({
        selectedFilePath: resolvedPath,
        previewMode: 'preview',
        selectedPathIsDirectory: true,
        directoryTreeVisible: true,
        preview: null,
        editedContent: '',
        loadVersion: undefined,
        binaryPreview: null,
        previewLineTarget: null,
        previewError: null,
        previewLoading: false,
        editing: false,
        saveError: null,
        saveConflict: false,
      })
      callbacks?.onSelectionChange?.({ path: resolvedPath, isDirectory: true })
      openTreeDirectory(resolvedPath)
    }

    if (options?.isDirectory) {
      openDirectoryPath()
      return
    }

    const openAsFile = () =>
      void openFile(
        {
          name: resolvedPath.split('/').pop() ?? resolvedPath,
          path: resolvedPath,
          isDirectory: false,
          size: 0,
        },
        tracedOptions
      )

    if (options?.isDirectory === false || options?.lineStart !== undefined) {
      openAsFile()
      return
    }

    const listingRequestId = ++fileRequestSequence
    const parentListStartedAt = performance.now()
    logFilePreviewDiagnostic(traceId, 'parent_tree_start', pathMetadata)
    void listWorkspaceEntries(
      stableTarget.deviceId,
      workspaceParentPath(resolvedPath),
      stableTarget.path
    ).then(
      result => {
        if (fileRequestSequence !== listingRequestId || !listeners.size || pendingNavigation) return
        logFilePreviewDiagnostic(traceId, 'parent_tree_end', {
          ...pathMetadata,
          durationMs: filePreviewElapsedMs(parentListStartedAt),
          entryCount: result.entries.length,
        })
        scheduleFilePreviewMainThreadProbe(traceId, 'parent_tree_end')
        const entry = result.entries.find(candidate => candidate.path === resolvedPath)
        navigate(() => {
          if (entry?.isDirectory) openDirectoryPath()
          else openAsFile()
        })
      },
      error => {
        if (fileRequestSequence !== listingRequestId || !listeners.size || pendingNavigation) return
        logFilePreviewDiagnostic(traceId, 'parent_tree_failed', {
          ...pathMetadata,
          durationMs: filePreviewElapsedMs(parentListStartedAt),
          errorName: error instanceof Error ? error.name : 'UnknownError',
        })
        navigate(openAsFile)
      }
    )
  }
  async function saveFile(): Promise<boolean> {
    const { preview, editedContent, loadVersion } = snapshot
    const dirty = isDirty()
    if (!callbacks || !listeners.size) return false
    const t = callbacks.t
    if (!stableTarget || !preview || !writeWorkspaceTextFile || !dirty) return !dirty
    if (saving) return false
    const owner = lifetime
    const filePath = preview.path
    const contentToSave = editedContent
    const expectedRevision = preview.revision
    saving = true
    setSaving(true)
    clearSaveError()
    try {
      activeSave = writeWorkspaceTextFile(
        stableTarget.deviceId,
        filePath,
        contentToSave,
        expectedRevision
      )
      const saved = await activeSave
      if (!listeners.size || owner !== lifetime) return false
      const unchanged = snapshot.editedContent === contentToSave
      acceptSave(filePath, loadVersion, saved, contentToSave)
      if (unchanged && pendingNavigation !== null) {
        const action = pendingNavigation
        pendingNavigation = null
        action()
      }
      track('feature_action_completed', { domain: 'workspace_file', action: 'update' })
      return true
    } catch (error) {
      if (!listeners.size || owner !== lifetime) return false
      track('operation_failed', { operation: 'workspace_file_action' })
      publish(saveFailure(error, t))
      return false
    } finally {
      if (owner === lifetime) {
        saving = false
        activeSave = null
        setSaving(false)
      }
    }
  }
  /** Replaces the version on disk, which the user has chosen to give up. */
  async function overwriteConflict(): Promise<void> {
    const { preview } = snapshot
    if (!callbacks || !stableTarget || !preview || saving) return
    const t = callbacks.t
    const owner = lifetime
    try {
      const latest = await readWorkspaceTextFile(
        stableTarget.deviceId,
        preview.path,
        stableTarget.path
      )
      if (!listeners.size || owner !== lifetime || snapshot.preview !== preview) return
      if (!latest.editable) throw new Error('Workspace file is no longer editable')
      publish({ preview: latest, saveError: null, saveConflict: false })
      await saveFile()
    } catch (error) {
      if (listeners.size && owner === lifetime) publish(saveFailure(error, t))
    }
  }
  function saveEditsOnClose() {
    const { preview, editedContent } = snapshot
    if (!stableTarget || !writeWorkspaceTextFile || !preview || !isDirty()) return
    closedEdits = saveClosingWorkspaceFile(
      stableTarget.deviceId,
      preview,
      editedContent,
      activeSave,
      (content, revision) =>
        writeWorkspaceTextFile(stableTarget.deviceId, preview.path, content, revision)
    )
  }
  /** Continues in a panel that was hidden with edits, once the save from hiding it finishes. */
  async function resumeClosedEdits(closed: UnsavedWorkspaceFile): Promise<void> {
    const { preview, loadVersion } = snapshot
    if (!callbacks || !preview) return
    const t = callbacks.t
    const owner = lifetime
    // Another save would use the old revision and conflict with the one still running.
    saving = true
    setSaving(true)
    activeSave = closed.settled.then(() => closed.file)
    const file = await activeSave
    if (!listeners.size || owner !== lifetime) return
    saving = false
    activeSave = null
    if (closed.error) {
      // This editor still holds these edits, together with anything typed since.
      forgetUnsavedWorkspaceFile(closed)
      publish({
        preview: file,
        saving: false,
        previewLoading: false,
        ...saveFailure(closed.error, t),
      })
      return
    }
    setSaving(false)
    acceptSave(preview.path, loadVersion, file, closed.content)
    navigate(
      pendingNavigation ??
        (() =>
          openFilePath(snapshot.selectedFilePath ?? file.path, {
            isDirectory: false,
            preserveView: true,
          }))
    )
  }
  function selectFile(entry: WorkspaceFileEntry) {
    navigate(() => {
      if (entry.isDirectory) openFilePath(entry.path, { isDirectory: true })
      else void openFile(entry)
    })
  }
  const processInputs = () => {
    const request = callbacks?.openFileRequest
    const key = request?.path
      ? JSON.stringify([
          request.id,
          request.path,
          request.lineStart,
          request.lineEnd,
          request.isDirectory,
          request.traceId,
        ])
      : ''
    if (key) {
      if (handledRequest?.key === key && handledRequest.attachment === request?.attachment) return
      handledInitial = ''
      handledRequest = { key, attachment: request?.attachment }
      const version = ++inputVersion
      queueMicrotask(() => {
        if (!listeners.size || version !== inputVersion || !request) return
        const traceId = request.traceId ?? createFilePreviewTraceId()
        logFilePreviewDiagnostic(traceId, 'open_file_request_effect', {
          ...filePreviewPathMetadata(request.path),
          requestVersion: request.id,
        })
        scheduleFilePreviewMainThreadProbe(traceId, 'open_file_request_effect')
        navigate(() => {
          setAttachmentPreview(request.attachment)
          if (request.attachment) return
          setDirectoryTreeVisible(false)
          openFilePath(request.path, {
            lineStart: request.lineStart,
            lineEnd: request.lineEnd,
            isDirectory: request.isDirectory,
            traceId,
          })
        })
      })
    } else {
      if (handledRequest) {
        handledRequest = null
        inputVersion += 1
      }
      const initial = callbacks?.initialSelection
      const initialKey = JSON.stringify([initial?.path, initial?.isDirectory])
      if (handledInitial === initialKey) return
      handledInitial = initialKey
      const version = ++inputVersion
      queueMicrotask(() => {
        if (
          !listeners.size ||
          version !== inputVersion ||
          !initial?.path ||
          !stableTarget ||
          snapshot.selectedFilePath === initial.path ||
          (initial.isDirectory && snapshot.directory.activeDirectoryPath === initial.path)
        )
          return
        navigate(() => openFilePath(initial.path, { isDirectory: initial.isDirectory }))
      })
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void, next: FileWorkspaceCallbacks) {
      listeners.add(listener)
      callbacks = next
      dirtyLease = {}
      if (next.onDirtyChange) dirtyOwners.set(next.onDirtyChange, dirtyLease)
      if (!stopDirectories) {
        lifetime += 1
        stopDirectories = directories.subscribe(
          () => {
            snapshot = { ...snapshot, directory: directories.getSnapshot() }
            listeners.forEach(active => active())
          },
          {
            selectedPath: snapshot.selectedFilePath,
            visible: snapshot.directoryTreeVisible && !snapshot.selectedPathIsDirectory,
            refreshVersion: 0,
            errorMessage: next.t('workbench.workspace_file_load_failed', '加载文件失败'),
          }
        )
      }
      synchronize()
      if (closedEdits) {
        const closed = closedEdits
        closedEdits = null
        void resumeClosedEdits(closed)
      }
      processInputs()
      return () => {
        listeners.delete(listener)
        const callback = next.onDirtyChange,
          lease = dirtyLease
        queueMicrotask(() => {
          if (listeners.size) return
          saveEditsOnClose()
          saving = false
          activeSave = null
          // The running save no longer reports here, and autosave waits while this is set.
          snapshot = { ...snapshot, saving: false }
          lifetime += 1
          fileRequestSequence += 1
          inputVersion += 1
          clearTimeout(autosaveTimer)
          pendingNavigation = null
          stopDirectories?.()
          stopDirectories = undefined
          if (callback && dirtyOwners.get(callback) === lease) {
            dirtyOwners.delete(callback)
            callback(false)
          }
        })
      }
    },
    navigate,
    selectFile,
    openFilePath,
    saveFile,
    openDirectory(entry: WorkspaceFileEntry) {
      if (!entry.isDirectory || !listeners.size) return
      if (!snapshot.selectedFilePath)
        callbacks?.onSelectionChange?.({ path: entry.path, isDirectory: true })
      openTreeDirectory(entry.path)
    },
    refreshTree: () => navigate(() => void directories.refresh()),
    refreshFile() {
      const { selectedFilePath, selectedPathIsDirectory, previewLoading } = snapshot
      if (!selectedFilePath || selectedPathIsDirectory || previewLoading) return
      navigate(() => openFilePath(selectedFilePath, { isDirectory: false, preserveView: true }))
    },
    edit(content: string) {
      editVersion += 1
      publish({ editedContent: content })
    },
    toggleTree: () => setDirectoryTreeVisible(!snapshot.directoryTreeVisible),
    setPreviewMode(mode: FileWorkspaceState['previewMode']) {
      const { preview, previewLoading } = snapshot
      if (
        mode === 'preview' &&
        preview?.truncated &&
        isHtmlFile(preview.name) &&
        preview.htmlContent === undefined
      ) {
        if (!previewLoading) openFilePath(preview.path, { isDirectory: false })
        return
      }
      publish({ previewMode: mode })
    },
    setEditing,
    overwriteConflict,
    reload() {
      if (!snapshot.selectedFilePath) return
      pendingNavigation = null
      // Drop the edits first, or opening the file would try to save them again.
      publish({
        editing: false,
        editedContent: snapshot.preview?.content ?? '',
        saveError: null,
        saveConflict: false,
      })
      openFilePath(snapshot.selectedFilePath, { isDirectory: false })
    },
  }
}
