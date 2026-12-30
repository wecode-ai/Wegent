import { normalizeWorkspaceSeparators } from '@/lib/workspace-file-contract'
import type { WorkspaceTextFileResponse } from '@/types/workspace-files'

export interface UnsavedWorkspaceFile {
  key: string
  /** The latest version known to be on disk. */
  file: WorkspaceTextFileResponse
  content: string
  /** Set when the save failed, so the edits exist only here. */
  error?: unknown
  /** Resolves once the save has finished, whether or not it succeeded. */
  settled: Promise<void>
}

const unsavedFiles = new Map<string, UnsavedWorkspaceFile>()

const fileKey = (deviceId: string, path: string) =>
  `${deviceId}\0${normalizeWorkspaceSeparators(path)}`

/**
 * Saves the edits of an editor that is closing. If the save fails, the edits stay
 * here until the file is opened again.
 */
export function saveClosingWorkspaceFile(
  deviceId: string,
  file: WorkspaceTextFileResponse,
  content: string,
  activeSave: Promise<WorkspaceTextFileResponse> | null,
  write: (content: string, expectedRevision: string) => Promise<WorkspaceTextFileResponse>
): UnsavedWorkspaceFile {
  const key = fileKey(deviceId, file.path)
  const save = async () => {
    // The running save may hold older content; continue from the revision it produces.
    const saved = await activeSave?.catch(() => null)
    if (saved) unsaved.file = saved
    try {
      if (unsaved.file.content !== content)
        unsaved.file = await write(content, unsaved.file.revision)
      if (unsavedFiles.get(key) === unsaved) unsavedFiles.delete(key)
    } catch (error) {
      unsaved.error = error
    }
  }
  const unsaved: UnsavedWorkspaceFile = { key, file, content, settled: Promise.resolve() }
  unsavedFiles.set(key, unsaved)
  unsaved.settled = save()
  return unsaved
}

/** Waits for a closing editor's save and returns its edits if they could not be saved. */
export async function readUnsavedWorkspaceFile(
  deviceId: string,
  path: string
): Promise<UnsavedWorkspaceFile | null> {
  const key = fileKey(deviceId, path)
  let unsaved = unsavedFiles.get(key)
  while (unsaved) {
    await unsaved.settled
    const latest = unsavedFiles.get(key)
    if (latest === unsaved) return unsaved
    // Another editor of this file closed in the meantime; wait for its save too.
    unsaved = latest
  }
  return null
}

export function forgetUnsavedWorkspaceFile(unsaved: UnsavedWorkspaceFile): void {
  if (unsavedFiles.get(unsaved.key) === unsaved) unsavedFiles.delete(unsaved.key)
}
