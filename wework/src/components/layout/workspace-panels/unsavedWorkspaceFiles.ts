import type { WorkspaceTextFileResponse } from '@/types/workspace-files'

export interface UnsavedWorkspaceFile {
  file: WorkspaceTextFileResponse
  content: string
  /** Set when the save failed, so the edits exist only here. */
  error?: unknown
  /** Resolves once the save has finished, whether or not it succeeded. */
  settled: Promise<void>
}

const unsavedFiles = new Map<string, UnsavedWorkspaceFile>()

const fileKey = (deviceId: string, path: string) => `${deviceId}\0${path.replaceAll('\\', '/')}`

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
): void {
  const key = fileKey(deviceId, file.path)
  const save = async () => {
    // The running save may hold older content; continue from the revision it produces.
    const saved = await activeSave?.catch(() => null)
    if (saved) unsaved.file = saved
    try {
      if (unsaved.file.content !== content) await write(content, unsaved.file.revision)
      if (unsavedFiles.get(key) === unsaved) unsavedFiles.delete(key)
    } catch (error) {
      unsaved.error = error
    }
  }
  const unsaved: UnsavedWorkspaceFile = { file, content, settled: Promise.resolve() }
  unsavedFiles.set(key, unsaved)
  unsaved.settled = save()
}

/** Waits for a closing editor's save and returns its edits if they could not be saved. */
export async function readUnsavedWorkspaceFile(
  deviceId: string,
  path: string
): Promise<UnsavedWorkspaceFile | null> {
  const key = fileKey(deviceId, path)
  await unsavedFiles.get(key)?.settled
  return unsavedFiles.get(key) ?? null
}

export function forgetUnsavedWorkspaceFile(deviceId: string, path: string): void {
  unsavedFiles.delete(fileKey(deviceId, path))
}
