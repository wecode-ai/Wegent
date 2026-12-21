import type { DiffFileSection } from '../../../packages/collaboration/src/conversation/parseUnifiedDiff'
import type {
  WorkspaceGitDiffMode,
  WorkspaceGitSelection,
} from '../../../packages/chat-core/src/workspace-git'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'

export type { WorkspaceGitDiffMode, WorkspaceGitSelection }

export interface MobileWorkspaceChangedFile extends DiffFileSection {
  additions: number
  deletions: number
  status: 'added' | 'deleted' | 'renamed' | 'modified'
}

export type WorkspaceChangeSummary = Omit<MobileWorkspaceChangedFile, 'lines'> & {
  pendingAdditions?: boolean
}

export interface MobileWorkspaceChanges {
  target: MobileWorkspaceFileTarget
  selection: WorkspaceGitSelection
  files: WorkspaceChangeSummary[]
  pendingFiles: number
  fileCount: number
  additions: number
  deletions: number
}
