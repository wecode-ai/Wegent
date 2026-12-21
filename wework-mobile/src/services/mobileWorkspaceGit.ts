import { workspaceGitDiffCommand } from '../../../packages/chat-core/src/workspace-git'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileWorkspaceChanges, WorkspaceGitSelection } from '@/types/workspaceGit'
import type { RuntimeApi } from './runtimeApi'
import { throwIfAborted } from './mobileAbort'

type WorkspaceGitApi = Pick<RuntimeApi, 'getWorkspaceGitSummary' | 'isWorkspaceGitRepository'>

export class WorkspaceNotGitRepositoryError extends Error {
  constructor() {
    super('此目录不是 Git 仓库')
    this.name = 'WorkspaceNotGitRepositoryError'
  }
}

export async function loadMobileWorkspaceChanges(
  api: WorkspaceGitApi,
  target: MobileWorkspaceFileTarget,
  selection: WorkspaceGitSelection,
  signal?: AbortSignal
): Promise<MobileWorkspaceChanges> {
  throwIfAborted(signal)
  const normalized: WorkspaceGitSelection = { mode: selection.mode }
  workspaceGitDiffCommand(normalized)
  const files = await readGitSnapshot(api, target, normalized, signal)
  throwIfAborted(signal)
  return {
    target: { ...target },
    selection: normalized,
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  }
}

async function readGitSnapshot(
  api: WorkspaceGitApi,
  target: MobileWorkspaceFileTarget,
  selection: WorkspaceGitSelection,
  signal?: AbortSignal
): Promise<MobileWorkspaceChanges['files']> {
  try {
    return await api.getWorkspaceGitSummary(
      target.deviceId,
      target.path,
      selection,
      signal,
      target.taskId
    )
  } catch (error) {
    throwIfAborted(signal)
    // Match PC environment loading: probe a failed Git read before classifying it as non-Git.
    let isGitRepository: boolean | undefined
    try {
      isGitRepository = await api.isWorkspaceGitRepository(
        target.deviceId,
        target.path,
        signal,
        target.taskId
      )
    } catch {
      throwIfAborted(signal)
      throw error
    }
    if (isGitRepository === false) throw new WorkspaceNotGitRepositoryError()
    throw error
  }
}

type FileSummary = MobileWorkspaceChanges['files'][number]
type FileRead = { controller: AbortController; value: Promise<string> }

// Hand off one in-flight read without retaining the patch in recent file history.
const previews = new WeakMap<object, FileRead>()
export async function takeGitPreview(
  request: object,
  signal: AbortSignal
): Promise<string | undefined> {
  const read = previews.get(request)
  if (!read) return
  previews.delete(request)
  const cancel = () => read.controller.abort()
  signal.addEventListener('abort', cancel)
  try {
    return await read.value
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

/** One cache per loaded comparison. Virtualized rows may unmount while scrolling. */
export class WorkspaceDiffReads {
  private readonly reads = new Map<string, FileRead>()

  constructor(private readonly api: Pick<RuntimeApi, 'getWorkspaceGitDiff'>) {}

  load(changes: MobileWorkspaceChanges, file: FileSummary) {
    const cached = this.reads.get(file.path)
    if (cached) return cached.value
    const { target, selection } = changes
    const controller = new AbortController()
    const value = this.api
      .getWorkspaceGitDiff(
        target.deviceId,
        target.path,
        selection,
        controller.signal,
        target.taskId,
        file.path,
        file.oldPath
      )
      .then(text => {
        if (!text) throw new Error('当前更改中没有该文件的差异')
        return text
      })
    const entry = { controller, value }
    this.reads.set(file.path, entry)
    value.catch(() => {
      if (this.reads.get(file.path) === entry) this.reads.delete(file.path)
    })
    if (this.reads.size > 8) {
      const oldest = this.reads.keys().next().value!
      this.reads.delete(oldest)
    }
    return value
  }

  transfer(path: string, request: object) {
    const read = this.reads.get(path)
    if (!read) return
    this.reads.delete(path)
    previews.set(request, read)
  }

  dispose() {
    for (const read of this.reads.values()) read.controller.abort()
    this.reads.clear()
  }
}
