import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { WorkspaceFileChunkResponse } from '../../../packages/chat-core/src/workspace-files'
import { normalizeTaskAttachmentChunk } from '../../../packages/chat-core/src/workspace-file-contract'
import type { RuntimeDeviceCommandResponse } from '@/types/runtimeCommand'
import type { RuntimeProjectDirectoryBrowseResponse } from './runtimeApi'
import type { FileLoadOptions } from './mobileFileStore'
import { throwIfAborted } from './mobileAbort'

export function localAttachmentPath(attachment: {
  local_path?: string | null
  local_preview_url?: string | null
}): string | null {
  for (const candidate of [attachment.local_path, attachment.local_preview_url]) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (!trimmed || trimmed.includes('\0')) continue
    if (/^(?:https?:|data:|blob:|file:|content:)/i.test(trimmed)) continue
    if (trimmed.split(/[\\/]/).includes('..')) continue
    if (trimmed.startsWith('/') || /^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith('\\\\')) {
      return trimmed
    }
  }
  return null
}

type Request<T> = (method: string, params: Record<string, unknown>, deviceId: string) => Promise<T>

export function browseProjectDirectory(
  request: Request<RuntimeProjectDirectoryBrowseResponse>,
  deviceId: string,
  path?: string,
  options?: { scope: 'filesystem'; showHidden: boolean }
) {
  return request(
    'runtime.projects.browse_directories',
    {
      deviceId,
      ...(path !== undefined && { path }),
      ...(options && { scope: options.scope, showHidden: options.showHidden }),
    },
    deviceId
  )
}

export async function readRecordedAttachment(
  request: Request<RuntimeDeviceCommandResponse>,
  deviceId: string,
  taskId: string,
  attachmentId: number,
  offset: number,
  attachmentPath?: string
) {
  if (!deviceId.trim()) throw new Error('设备标识不能为空')
  if (!taskId.trim()) throw new Error('会话标识不能为空')
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('文件偏移量必须是非负整数')
  }
  const params = {
    commandKey: 'task_attachment_read_file_chunk',
    taskId,
    ...(Number.isSafeInteger(attachmentId) ? { attachmentId } : {}),
    ...(attachmentPath?.trim() ? { attachmentPath: attachmentPath.trim() } : {}),
    args: [String(offset)],
  }

  const response = await request('runtime.workspace.read', params, deviceId)
  assertDeviceCommandSucceeded(response, '无法读取桌面端附件')
  const chunk = normalizeTaskAttachmentChunk(response.stdout, params.attachmentPath, offset)
  if (offset !== 0 || chunk.eof) return chunk
  const digest = (response.stdout as Record<string, unknown>).attachment_sha256
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))
    throw new Error('设备未提供有效的附件校验值，请更新桌面端后重试')
  return { ...chunk, attachmentSha256: digest }
}

export function assertDeviceCommandSucceeded(
  response: RuntimeDeviceCommandResponse,
  message: string
) {
  const stdout =
    response.stdout && typeof response.stdout === 'object' && !Array.isArray(response.stdout)
      ? response.stdout
      : null
  if (!response.success || stdout?.success === false) {
    throw new Error(
      (typeof stdout?.error === 'string' && stdout.error) ||
        response.error ||
        response.stderr ||
        message
    )
  }
}

/** Streams verified chunks to the native file handle without buffering a whole file in JS. */
export async function copyWorkspaceFileChunks(
  read: (offset: number) => Promise<WorkspaceFileChunkResponse & { attachmentSha256?: string }>,
  write: (bytes: Uint8Array) => void,
  options: FileLoadOptions
): Promise<number> {
  let offset = 0
  let total: number | undefined
  let modifiedAt: string | null | undefined
  let path: string | undefined
  let expected: string | undefined
  let digest: ReturnType<typeof sha256.create> | undefined
  while (true) {
    throwIfAborted(options.signal)
    const chunk = await read(offset)
    throwIfAborted(options.signal)
    if (
      !Number.isSafeInteger(chunk.size) ||
      chunk.size < 0 ||
      chunk.offset !== offset ||
      typeof chunk.eof !== 'boolean' ||
      typeof chunk.contentBase64 !== 'string' ||
      (total !== undefined &&
        (total !== chunk.size || modifiedAt !== chunk.modifiedAt || path !== chunk.path))
    )
      throw new Error('设备返回了无效的文件分片')
    total = chunk.size
    modifiedAt = chunk.modifiedAt
    path = chunk.path
    const decoded = atob(chunk.contentBase64)
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    if (offset + bytes.length > total || (!bytes.length && !chunk.eof))
      throw new Error('设备返回了无效的文件分片长度')
    if (offset === 0 && chunk.attachmentSha256) {
      expected = chunk.attachmentSha256
      digest = sha256.create()
    }
    digest?.update(bytes)
    if (chunk.eof && digest && bytesToHex(digest.digest()) !== expected)
      throw new Error('附件内容已经变化，请重新打开')
    write(bytes)
    offset += bytes.length
    options.onProgress?.(offset, total)
    if (chunk.eof) {
      if (offset !== total) throw new Error('文件下载未完成')
      return total
    }
    if (offset >= total) throw new Error('文件分片缺少结束标记')
  }
}
