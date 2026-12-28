import { gitRelativePath, selectedGitPatch } from '@/domain/mobileWorkspaceGit'
import { takeGitPreview } from './mobileWorkspaceGit'
import { copyWorkspaceFileChunks } from './mobileRemoteFiles'
export { copyWorkspaceFileChunks } from './mobileRemoteFiles'
import {
  isLikelyTextContent,
  mimeTypeForFileName,
  workspaceFilePreviewKind,
} from '../../../packages/chat-core/src/workspace-file-types'
import { resolveWorkspaceFilePath } from '../../../packages/chat-core/src/workspace-file-paths'
import { parseUnifiedDiff } from '../../../packages/collaboration/src/conversation/parseUnifiedDiff'
import {
  localAttachmentPath,
  mobileFileKey,
  mobileFileName,
  workspaceAttachmentRequest,
} from '@/domain/mobileFiles'
import type { LoadedMobileFile, MobileFileRequest } from '@/types/files'
import type { RuntimeApi } from './runtimeApi'
import { mobileAbortError, throwIfAborted } from './mobileAbort'

export interface FileLoadOptions {
  signal: AbortSignal
  complete?: boolean
  image?: boolean
  onProgress?: (loaded: number, total: number) => void
}

const TEXT_PREVIEW_BYTES = 256 * 1024
const CACHE_FILE_COUNT = 30
const CACHE_TARGET_BYTES = 256 * 1024 * 1024

interface ImageReader {
  resolve: (file: NativeFileRead) => void
  reject: (error: unknown) => void
  options: FileLoadOptions
  cancel: () => void
}

interface CachedMobileFile {
  preview?: NativeFileRead
  complete?: NativeFileRead
}

interface NativeFileRead {
  document: LoadedMobileFile
  complete: boolean
  directory: import('expo-file-system').Directory
  cached: boolean
  leases: number
  bytes: number
}

export interface MobileFileLease {
  document: LoadedMobileFile
  release: () => void
  invalidate: () => void
}

type FileReadResult = Pick<NativeFileRead, 'document' | 'complete'>

function selectFileDiff(
  text: string,
  request: Extract<MobileFileRequest, { kind: 'diff' | 'git-diff' }>
): string {
  if (request.path === undefined) return text
  if (request.kind === 'git-diff') {
    const patch = selectedGitPatch(text, gitRelativePath(request.target.path, request.path))
    return patch.endsWith('\n') ? patch : patch + '\n'
  }
  const target = { path: request.summary.workspace_path }
  const path = resolveWorkspaceFilePath(target, request.path)
  if (!path) throw new Error('文件差异路径无效')
  const sections = parseUnifiedDiff(text)
  const section =
    sections.find(file => resolveWorkspaceFilePath(target, file.path) === path) ??
    sections.find(file => file.oldPath && resolveWorkspaceFilePath(target, file.oldPath) === path)
  if (!section) throw new Error('当前更改中没有该文件的差异')
  const patch = section.lines.join('\n')
  return patch.endsWith('\n') ? patch : `${patch}\n`
}

export class MobileFileStore {
  private readonly cache = new Map<string, CachedMobileFile>()
  private readonly cacheListeners = new Map<string, Set<() => void>>()
  private readonly files = new Set<NativeFileRead>()
  private readonly pending = new Map<string, Set<AbortController>>()
  private readonly imageReads = new Map<
    string,
    { controller: AbortController; readers: Set<ImageReader> }
  >()
  private readonly requests = new Map<string, MobileFileRequest>()
  private directory: import('expo-file-system').Directory | null = null
  private disposed = false

  constructor(private readonly api: RuntimeApi) {}

  async acquire(request: MobileFileRequest, options: FileLoadOptions): Promise<MobileFileLease> {
    const file = await this.loadNative(request, options)
    try {
      this.assertActive(options.signal)
    } catch (error) {
      this.releaseFile(file)
      throw error
    }
    let released = false
    return {
      document: this.withLineTarget(file.document, request, options.complete),
      invalidate: () => this.invalidate(request, file.document.uri),
      release: () => {
        if (released) return
        released = true
        this.releaseFile(file)
      },
    }
  }

  private async loadNative(
    request: MobileFileRequest,
    options: FileLoadOptions
  ): Promise<NativeFileRead> {
    this.assertActive(options.signal)
    const key = mobileFileKey(request)
    this.requests.set(key, request)
    const entry = this.cache.get(key)
    const cached = options.complete ? entry?.complete : entry?.preview
    if (cached) {
      cached.leases += 1
      this.cache.delete(key)
      this.cache.set(key, entry!)
      return cached
    }
    const name = mobileFileName(request)
    const mime = request.kind === 'attachment' ? request.attachment.mime_type : undefined
    // Markdown links know only the attachment ID until download headers arrive.
    if (
      request.kind === 'attachment' &&
      !request.attachment.workspace_file &&
      (options.image || !options.complete)
    ) {
      return this.acquireImage(key, request, options)
    }
    if (
      (request.kind === 'attachment' || request.kind === 'workspace') &&
      (mime?.startsWith('image/') || mimeTypeForFileName(name).startsWith('image/')) &&
      workspaceFilePreviewKind(name, mime) === 'binary'
    ) {
      return this.acquireImage(key, request, options)
    }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    options.signal.addEventListener('abort', cancel, { once: true })
    try {
      return await this.startRead(key, request, controller, options)
    } finally {
      options.signal.removeEventListener('abort', cancel)
    }
  }

  // Share the native download. The response filename and MIME determine its preview.
  private acquireImage(key: string, request: MobileFileRequest, options: FileLoadOptions) {
    let shared = this.imageReads.get(key)
    if (!shared || shared.controller.signal.aborted) {
      const controller = new AbortController()
      const readers = new Set<ImageReader>()
      shared = { controller, readers }
      this.imageReads.set(key, shared)
      const finish = (file: NativeFileRead | null, error?: unknown) => {
        if (this.imageReads.get(key)?.controller === controller) this.imageReads.delete(key)
        // Transfer the original lease plus one independent lease per additional reader.
        if (file) file.leases += readers.size - 1
        for (const reader of readers) {
          reader.options.signal.removeEventListener('abort', reader.cancel)
          if (file) reader.resolve(file)
          else reader.reject(error)
        }
        readers.clear()
      }
      void this.startRead(key, request, controller, {
        signal: controller.signal,
        onProgress: (loaded, total) => {
          for (const reader of readers) reader.options.onProgress?.(loaded, total)
        },
      }).then(
        file => finish(file),
        error => finish(null, error)
      )
    }
    const { readers, controller } = shared
    return new Promise<NativeFileRead>((resolve, reject) => {
      const cancel = () => {
        if (readers.size === 1) controller.abort()
        else {
          readers.delete(reader)
          reject(mobileAbortError())
        }
      }
      const reader = { options, resolve, reject, cancel }
      readers.add(reader)
      options.signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private async startRead(
    key: string,
    request: MobileFileRequest,
    controller: AbortController,
    options: FileLoadOptions
  ) {
    const pending = this.pending.get(key) ?? new Set<AbortController>()
    pending.add(controller)
    this.pending.set(key, pending)
    try {
      return await this.readNativeFile(key, request, { ...options, signal: controller.signal })
    } finally {
      pending.delete(controller)
      if (pending.size === 0) {
        this.pending.delete(key)
        if (!this.cache.has(key)) this.requests.delete(key)
      }
    }
  }

  private async readNativeFile(
    key: string,
    request: MobileFileRequest,
    options: FileLoadOptions
  ): Promise<NativeFileRead> {
    const { Directory, File, Paths } = await import('expo-file-system')
    this.assertActive(options.signal)
    if (!this.directory) {
      this.directory = new Directory(
        Paths.cache,
        `wework-files-${Date.now()}-${Math.random().toString(36).slice(2)}`
      )
      this.directory.create({ intermediates: true })
    }
    const directory = new Directory(
      this.directory,
      `${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    directory.create()
    const displayName = mobileFileName(request)
    const name =
      (request.kind === 'diff' || request.kind === 'git-diff') && !displayName.endsWith('.diff')
        ? `${displayName}.diff`
        : displayName
    const file = new File(directory, name.replace(/[\\/\0]/g, '_') || 'file')
    try {
      const result = await this.read(request, file, options)
      this.assertActive(options.signal)
      const loaded: NativeFileRead = {
        ...result,
        directory,
        cached: true,
        leases: 1,
        bytes: file.size,
      }
      this.files.add(loaded)
      this.cacheFile(key, loaded, !!options.complete)
      return loaded
    } catch (error) {
      if (directory.exists) directory.delete()
      throw error
    }
  }

  cachedUri(request: MobileFileRequest): string | null {
    const entry = this.cache.get(mobileFileKey(request))
    return entry?.complete?.document.uri ?? null
  }

  acquireCached(request: MobileFileRequest): MobileFileLease | null {
    if (this.disposed) return null
    const key = mobileFileKey(request)
    const entry = this.cache.get(key)
    const cached = entry?.complete
    if (!entry || !cached) return null
    cached.leases += 1
    this.cache.delete(key)
    this.cache.set(key, entry)
    let released = false
    return {
      document: this.withLineTarget(cached.document, request, true),
      invalidate: () => this.invalidate(request, cached.document.uri),
      release: () => {
        if (released) return
        released = true
        this.releaseFile(cached)
      },
    }
  }

  subscribeCached(request: MobileFileRequest, listener: () => void): () => void {
    const key = mobileFileKey(request)
    const listeners = this.cacheListeners.get(key) ?? new Set<() => void>()
    listeners.add(listener)
    this.cacheListeners.set(key, listeners)
    return () => {
      const current = this.cacheListeners.get(key)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.cacheListeners.delete(key)
    }
  }

  private notifyKey(key: string) {
    const listeners = this.cacheListeners.get(key)
    if (!listeners) return
    for (const listener of [...listeners]) listener()
  }

  private notifyAllKeys() {
    for (const listeners of [...this.cacheListeners.values()]) {
      for (const listener of [...listeners]) listener()
    }
  }

  invalidate(request: MobileFileRequest, completedUri?: string) {
    const key = mobileFileKey(request)
    if (completedUri !== undefined) {
      // A rejected image must not evict a newer download or abort a different reader.
      if (this.cache.get(key)?.complete?.document.uri !== completedUri) return
    } else {
      for (const controller of this.pending.get(key) ?? []) controller.abort()
    }
    this.removeCached(key)
  }

  retain(predicate: (request: MobileFileRequest) => boolean): void {
    for (const [key, request] of this.requests) {
      if (predicate(request)) continue
      this.invalidate(request)
      this.requests.delete(key)
    }
  }

  dispose() {
    this.disposed = true
    this.requests.clear()
    for (const pending of this.pending.values())
      for (const controller of pending) controller.abort()
    this.cache.clear()
    for (const file of this.files) {
      file.cached = false
      this.deleteUnused(file)
    }
    this.deleteDisposedDirectory()
    this.notifyAllKeys()
  }

  private assertActive(signal: AbortSignal) {
    if (this.disposed) throw new Error('文件预览会话已关闭')
    throwIfAborted(signal)
  }

  private releaseFile(file: NativeFileRead) {
    file.leases -= 1
    this.deleteUnused(file)
    this.prune()
  }

  private cacheFile(key: string, loaded: NativeFileRead, complete: boolean) {
    const previous = this.cache.get(key)
    const current = { ...previous }
    if (complete) {
      current.complete = loaded
      if (
        loaded.document.mimeType.startsWith('image/') &&
        workspaceFilePreviewKind(loaded.document.name, loaded.document.mimeType) === 'binary'
      )
        current.preview = loaded
    } else {
      current.preview = loaded
      if (loaded.complete) current.complete = loaded
    }
    this.cache.delete(key)
    this.cache.set(key, current)
    for (const file of new Set([previous?.preview, previous?.complete])) {
      if (file && file !== current.preview && file !== current.complete) {
        file.cached = false
        this.deleteUnused(file)
      }
    }
    this.prune()
    this.notifyKey(key)
  }

  private prune() {
    let bytes = [...this.files].reduce((total, file) => total + file.bytes, 0)
    const newest = [...this.cache.keys()].at(-1)
    for (const [key, entry] of this.cache) {
      if (this.cache.size <= CACHE_FILE_COUNT && bytes <= CACHE_TARGET_BYTES) break
      if (key === newest || entry.preview?.leases || entry.complete?.leases) continue
      const removed = new Set([entry.preview, entry.complete])
      this.removeCached(key)
      for (const file of removed) if (file) bytes -= file.bytes
    }
  }

  private removeCached(key: string) {
    const entry = this.cache.get(key)
    this.cache.delete(key)
    if (!this.pending.get(key)?.size) this.requests.delete(key)
    for (const file of new Set([entry?.preview, entry?.complete])) {
      if (!file) continue
      file.cached = false
      this.deleteUnused(file)
    }
    if (entry) this.notifyKey(key)
  }

  private deleteUnused(file: NativeFileRead) {
    if (file.cached || file.leases) return
    if (file.directory.exists) file.directory.delete()
    this.files.delete(file)
    this.deleteDisposedDirectory()
  }

  private deleteDisposedDirectory() {
    if (this.disposed && this.files.size === 0 && this.directory?.exists) this.directory.delete()
  }

  private withLineTarget(
    file: LoadedMobileFile,
    request: MobileFileRequest,
    complete = false
  ): LoadedMobileFile {
    return {
      ...file,
      ...(complete && file.truncated ? { text: undefined, truncated: false } : {}),
      lineStart: request.kind === 'workspace' ? request.lineStart : undefined,
      lineEnd: request.kind === 'workspace' ? request.lineEnd : undefined,
    }
  }

  private async read(
    request: MobileFileRequest,
    file: import('expo-file-system').File,
    options: FileLoadOptions
  ): Promise<FileReadResult> {
    let name = mobileFileName(request)
    if (request.kind === 'diff' || request.kind === 'git-diff') {
      const preview =
        request.kind === 'git-diff' ? await takeGitPreview(request, options.signal) : undefined
      const patch =
        request.kind === 'diff'
          ? await this.api.readFileChangesDiff(request.summary, request.taskId)
          : (preview ??
            (await this.api.getWorkspaceGitDiff(
              request.target.deviceId,
              request.target.path,
              request.selection,
              options.signal,
              request.target.taskId,
              request.path,
              request.oldPath
            )))
      throwIfAborted(options.signal)
      const text =
        preview === undefined
          ? selectFileDiff(patch, request)
          : preview.endsWith('\n')
            ? preview
            : preview + '\n'
      file.write(text)
      return {
        complete: true,
        document: {
          name,
          path: request.path ?? '',
          mimeType: 'text/x-diff',
          size: file.size,
          uri: file.uri,
          text,
          kind: 'diff',
        },
      }
    }
    if (request.kind === 'attachment' && request.attachment.workspace_file) {
      const ref = request.attachment.workspace_file
      const owner = { deviceId: ref.device_id, path: ref.workspace_path, taskId: request.taskId }
      return this.read(workspaceAttachmentRequest(ref, ref.device_id, owner), file, options)
    }
    if (request.kind === 'workspace') return this.readWorkspace(request, file, options)
    if (request.kind === 'image') {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(request.dataUri)
      if (!match) throw new Error('图片数据格式无效')
      const bytes = Uint8Array.from(atob(match[2]!), value => value.charCodeAt(0))
      if (!bytes.length) throw new Error('图片数据为空')
      file.write(bytes)
      return {
        complete: true,
        document: {
          name,
          path: name,
          mimeType: match[1]!.toLowerCase(),
          size: file.size,
          uri: file.uri,
          kind: 'binary',
        },
      }
    }
    let mimeType = request.kind === 'attachment' ? request.attachment.mime_type : request.mimeType
    if (request.kind === 'local') {
      if (!/^(?:file:\/\/\/|content:\/\/[^/])/i.test(request.uri)) {
        throw new Error('本机文件地址无效')
      }
      const { File } = await import('expo-file-system')
      throwIfAborted(options.signal)
      await new File(request.uri).copy(file)
    } else {
      if (
        request.kind === 'attachment' &&
        (!Number.isSafeInteger(request.attachment.id) || request.attachment.id <= 0)
      ) {
        const localPath = localAttachmentPath(request.attachment)
        if (
          localPath &&
          request.deviceId &&
          request.taskId &&
          typeof this.api.readTaskAttachmentFileChunk === 'function'
        ) {
          file.create()
          const handle = file.open()
          try {
            await copyWorkspaceFileChunks(
              offset =>
                this.api.readTaskAttachmentFileChunk(
                  request.deviceId!,
                  request.taskId!,
                  request.attachment.id,
                  offset,
                  localPath,
                  options.signal
                ),
              bytes => handle.writeBytes(bytes),
              options
            )
          } finally {
            handle.close()
          }
          throwIfAborted(options.signal)
          if (!mimeType || mimeType === 'application/octet-stream') {
            mimeType = mimeTypeForFileName(name)
          }
          return {
            complete: true,
            document: await this.describe(file, name, name, mimeType, options.complete),
          }
        }
        if (request.attachment.local_path?.trim() || localPath) {
          throw new Error('该附件仅保存在桌面端本地目录，暂不支持在手机端直接预览')
        }
      }
      const id =
        request.kind === 'issue-attachment'
          ? { issueAttachmentId: request.id }
          : request.attachment.id
      const downloaded = await this.api.downloadAttachment(id, file.uri, {
        signal: options.signal,
      })
      name = downloaded.filename ?? name
      if (downloaded.filename && downloaded.filename !== file.name) file.rename(downloaded.filename)
      if (downloaded.mimeType && downloaded.mimeType !== 'application/octet-stream')
        mimeType = downloaded.mimeType
    }
    throwIfAborted(options.signal)
    return {
      complete: true,
      document: await this.describe(file, name, name, mimeType, options.complete),
    }
  }

  private async readWorkspace(
    request: Extract<MobileFileRequest, { kind: 'workspace' }>,
    file: import('expo-file-system').File,
    options: FileLoadOptions
  ): Promise<FileReadResult> {
    const { deviceId, path: root, taskId } = request.target
    const kind = workspaceFilePreviewKind(request.path)
    if (kind === 'text' && !options.complete) {
      const result = await this.api.readWorkspaceTextFile(deviceId, request.path, root, taskId)
      throwIfAborted(options.signal)
      file.write(result.content)
      return {
        complete: !result.truncated,
        document: {
          name: result.name,
          path: request.path,
          size: result.size,
          uri: file.uri,
          mimeType: mimeTypeForFileName(result.name),
          text: result.content,
          truncated: result.truncated,
          kind: 'text',
          lineStart: request.lineStart,
          lineEnd: request.lineEnd,
        },
      }
    }
    file.create()
    const handle = file.open()
    try {
      await copyWorkspaceFileChunks(
        offset =>
          this.api.readWorkspaceFileChunk(
            deviceId,
            request.path,
            offset,
            root,
            taskId,
            options.signal
          ),
        bytes => handle.writeBytes(bytes),
        options
      )
    } finally {
      handle.close()
    }
    const loaded = await this.describe(
      file,
      mobileFileName(request),
      request.path,
      mimeTypeForFileName(request.path),
      options.complete
    )
    return {
      complete: true,
      document: { ...loaded, lineStart: request.lineStart, lineEnd: request.lineEnd },
    }
  }

  private async describe(
    file: import('expo-file-system').File,
    name: string,
    path: string,
    mimeType: string,
    complete = false
  ): Promise<LoadedMobileFile> {
    let kind = workspaceFilePreviewKind(name, mimeType)
    // Attachments preserve PC's spreadsheet presentation for CSV and TSV.
    if (path === name && /\.(csv|tsv)$/i.test(name)) kind = 'binary'
    const metadata = { name, path, size: file.size, uri: file.uri, mimeType }
    // A complete load is a native share/download operation, never a JS text read.
    if (complete || kind === 'binary')
      return { ...metadata, kind: kind === 'text' ? 'text' : 'binary' }
    const handle = file.open()
    let bytes: Uint8Array
    try {
      bytes = handle.readBytes(Math.min(file.size, TEXT_PREVIEW_BYTES))
    } finally {
      handle.close()
    }
    const truncated = file.size > bytes.byteLength
    let text: string
    if (kind === 'unknown') {
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
      } catch {
        return { ...metadata, kind: 'binary' }
      }
      if (!isLikelyTextContent(new TextEncoder().encode(text)))
        return { ...metadata, kind: 'binary' }
    } else {
      text = new TextDecoder().decode(bytes, { stream: truncated })
    }
    return { ...metadata, kind: 'text', text, truncated }
  }
}
