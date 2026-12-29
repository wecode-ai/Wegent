import type { ResourceObservation } from '@/features/workbench/resourceObservation'

export type ChangeRequestProvider = 'github' | 'gitlab'
export type ChangeRequestState = 'open' | 'closed' | 'merged'
export type ChangeRequestChecksState = 'unknown' | 'pending' | 'success' | 'failure'
export type ChangeRequestMergeability = 'unknown' | 'mergeable' | 'conflicting'
export type ChangeRequestMergeQueueState =
  | 'unknown'
  | 'queued'
  | 'checking'
  | 'mergeable'
  | 'conflicting'
  | 'failed'
  | 'timed_out'
  | 'removed'
  | 'not_queued'
export type ChangeRequestLookupState =
  | 'found'
  | 'not_found'
  | 'unavailable'
  | 'unauthenticated'
  | 'error'

export interface ChangeRequest {
  provider: ChangeRequestProvider
  number: number
  url: string
  title: string
  state: ChangeRequestState
  draft: boolean
  checks: ChangeRequestChecksState
  mergeability: ChangeRequestMergeability
  mergeQueue: ChangeRequestMergeQueueState
  mergeQueueReason?: string | null
  headBranch?: string | null
  headSha?: string | null
  updatedAt?: string | null
}

export interface ChangeRequestLookup {
  provider: ChangeRequestProvider
  state: ChangeRequestLookupState
  changeRequest?: ChangeRequest
}

export interface EnvironmentReadError {
  operation: 'workspace' | 'git' | 'changes'
  reason?: string
  offlineDeviceId: string | null
}

export interface EnvironmentInfo {
  additions: string
  deletions: string
  executionTarget: 'local' | 'cloud' | 'remote'
  isGitRepository?: boolean
  executionDeviceId?: string
  deviceId?: string
  workspacePath?: string
  workspaceRoots?: string[]
  remoteUrl?: string
  branchName?: string
  createPullRequestUrl?: string
  changeRequest?: ChangeRequestLookup
  changeRequestObservation?: ResourceObservation
  error?: EnvironmentReadError
  loading?: boolean
  branchLoading?: boolean
}
