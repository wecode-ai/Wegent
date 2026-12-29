import { selectedGitPatch } from '@/domain/mobileWorkspaceGit'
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
    pendingFiles: files.reduce((count, file) => count + Number(!!file.pendingAdditions), 0),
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
  private readonly pending = new Map<string, FileRead>()
  private readonly completed = new Map<string, FileRead>()
  private readonly waiting = new Set<() => void>()
  private active = 0
  readonly additions = new Map<string, number>()
  extra = 0

  private async run(signal: AbortSignal, read: () => Promise<string>) {
    if (this.active >= 4) await new Promise<void>(resolve => this.waiting.add(resolve))
    else this.active++
    try {
      throwIfAborted(signal)
      return await read()
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else this.active--
    }
  }

  constructor(
    private readonly api: Pick<RuntimeApi, 'getWorkspaceGitDiff'>,
    private readonly onStats?: () => void
  ) {}

  load(changes: MobileWorkspaceChanges, file: FileSummary) {
    const cached = this.pending.get(file.path) ?? this.completed.get(file.path)
    if (cached) return cached.value
    const { target, selection } = changes
    const controller = new AbortController()
    const value = this.run(controller.signal, () =>
      this.api.getWorkspaceGitDiff(
        target.deviceId,
        target.path,
        selection,
        controller.signal,
        target.taskId,
        file.path,
        file.oldPath
      )
    ).then(text => {
      if (!text) throw new Error('当前更改中没有该文件的差异')
      const selected = selectedGitPatch(text, file.path)
      if (file.pendingAdditions && !this.additions.has(file.path) && this.pending.has(file.path)) {
        // New files have a single zero-context insertion hunk. Binary and empty files have none.
        const hunk = /^@@ -0,0 [\+]1(?:,(\d+))? @@/m.exec(selected)
        const count = hunk ? Number(hunk[1] ?? 1) : 0
        this.additions.set(file.path, count)
        this.extra += count
        this.onStats?.()
      }
      return selected
    })
    const entry = { controller, value }
    this.pending.set(file.path, entry)
    value.then(
      () => {
        if (!this.pending.delete(file.path)) return
        this.completed.set(file.path, entry)
        if (this.completed.size > 8) this.completed.delete(this.completed.keys().next().value!)
      },
      () => this.pending.delete(file.path)
    )
    return value
  }

  transfer(path: string, request: object) {
    const read = this.pending.get(path) ?? this.completed.get(path)
    if (!read) return
    this.pending.delete(path)
    this.completed.delete(path)
    previews.set(request, read)
  }

  dispose() {
    for (const read of this.pending.values()) read.controller.abort()
    this.pending.clear()
    this.completed.clear()
  }
}
