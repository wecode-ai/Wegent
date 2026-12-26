import type { RuntimeWorkspaceFileReference } from './runtime'
import type { WorkspaceFileChunkResponse } from './workspace-files'
import { joinDevicePath } from './device-workspace-path'

export const MAX_WORKSPACE_FILE_BYTES = 50 * 1024 * 1024

export type ReadWorkspaceFileChunk = (
  deviceId: string,
  filePath: string,
  offset: number,
  workspaceRoot: string
) => Promise<WorkspaceFileChunkResponse>

export function decodeBase64Chunk(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value)
  const bytes = new Uint8Array(decoded.length)
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index)
  }
  return bytes
}

export async function readWorkspaceFileBytes(
  reference: RuntimeWorkspaceFileReference,
  readWorkspaceFileChunk: ReadWorkspaceFileChunk
): Promise<Uint8Array<ArrayBuffer>> {
  const filePath = joinDevicePath(reference.workspace_path, reference.path)
  return collectWorkspaceFileBytes(
    offset =>
      readWorkspaceFileChunk(reference.device_id, filePath, offset, reference.workspace_path),
    'image'
  )
}

export async function collectWorkspaceFileBytes(
  readChunk: (offset: number) => Promise<WorkspaceFileChunkResponse>,
  kind: 'image' | 'html'
): Promise<Uint8Array<ArrayBuffer>> {
  let bytes: Uint8Array<ArrayBuffer> | null = null
  let offset = 0

  while (true) {
    const result = await readChunk(offset)
    if (
      result.offset !== offset ||
      !Number.isSafeInteger(result.size) ||
      result.size < 0 ||
      result.size > MAX_WORKSPACE_FILE_BYTES ||
      (bytes !== null && result.size !== bytes.byteLength) ||
      (result.contentBase64.length === 0 && !result.eof)
    ) {
      throw new Error(`Executor returned an invalid workspace ${kind} chunk`)
    }

    bytes ??= new Uint8Array(result.size)
    const chunk = decodeBase64Chunk(result.contentBase64)
    if (offset + chunk.byteLength > bytes.byteLength) {
      throw new Error(`Executor returned an oversized workspace ${kind} chunk`)
    }
    bytes.set(chunk, offset)
    offset += chunk.byteLength
    if (result.eof) break
    if (offset >= bytes.byteLength) {
      throw new Error(`Executor returned an incomplete workspace ${kind} chunk sequence`)
    }
  }

  if (bytes === null || offset !== bytes.byteLength) {
    throw new Error(`Workspace ${kind} read ended before the complete file was received`)
  }
  return bytes
}
