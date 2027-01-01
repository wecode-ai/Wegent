import type { createRequestIndex } from './pendingPriority'
import type { useInteractionDrafts } from './useInteractionDrafts'
import type { ProjectSubmissions } from './projectSubmissions'
import type { createQuestionReceipts } from './questionReceipts'
import type { usePendingProjectIssues } from './usePendingProjectIssues'
import { createContext, useContext } from 'react'
import type { InteractionSource, RuntimeInteraction } from './runtimeInteractions'
import type { ValidatedIssueResolution } from './issueHumanInteractions'
import type { RequestUserInputResponse } from '@wegent/chat-core/runtime'

export interface InteractionHistory {
  source?: InteractionSource
  id: string
  title: string
  question: string
  address?: RuntimeInteraction['task']['address']
  originalUrl?: string
  sourceMessageIds?: string[]
  answeredAt: number
  issueClosure?: RuntimeInteraction['issueClosure']
  dismissed?: true
  dismissedHandoff?: string
  dismissedQuestionIdentity?: string
  resolvedIssueQuestion?: ValidatedIssueResolution
}

export interface RuntimeInteractionsValue {
  projectItemsSupported?: boolean
  pendingProjectCount?: number | null
  projectIssues?: ReturnType<typeof usePendingProjectIssues>
  requestIndex?: Omit<ReturnType<typeof createRequestIndex>, 'insert'>
  pending: RuntimeInteraction[]
  pendingCommandApproval?: (
    address: RuntimeInteraction['task']['address'],
    project?: RuntimeInteraction['project']
  ) => RuntimeInteraction | undefined
  history: InteractionHistory[]
  errors: Record<string, string>
  answerChoices?: ReturnType<typeof useInteractionDrafts>['answerChoices']
  drafts: Record<string, string>
  replyDrafts: InteractionReplyDraft[]
  busy: ReadonlySet<string>
  loading: boolean
  setDraft: (id: string, text: string) => void
  discardDraft: (id: string) => Promise<boolean>
  projectSubmissions?: ProjectSubmissions
  respond: (
    item: RuntimeInteraction,
    answer: string,
    options?: {
      clientMessageId?: string
      send?: () => Promise<boolean>
      response?: RequestUserInputResponse
    }
  ) => Promise<boolean>
  dismiss: (item: RuntimeInteraction | InteractionHistory) => Promise<void>
  isDismissed?: (id: string, questionIdentity?: string | null, handoff?: string) => boolean
  refresh: () => Promise<void>
  open: (id?: string) => void
  notice: RuntimeInteraction | null
  dismissNotice: () => void
  registerView: (owner: string, id: string | null) => void
}

export interface InteractionReplyDraft {
  text: string
  interaction: InteractionHistory
  nativeReplyIds: string[]
}

export const RuntimeInteractionsContext = createContext<RuntimeInteractionsValue | null>(null)
export const ProjectAssignmentCountContext = createContext<{
  count: number
  complete: boolean
  independentReadAt?: number
  markAllRead: (independent?: number) => void
} | null>(null)
export const PendingQueueContext = createContext<{
  unread: { count: number; markAllRead: () => void }
  count: number
  questionCount: number
  projectCount: number | null
  projectsSupported: boolean
  pendingById: ReadonlyMap<string, RuntimeInteraction>
  request?: RuntimeInteraction
  findProject: ReturnType<typeof usePendingProjectIssues>['findProject']
  project?: ReturnType<typeof usePendingProjectIssues>['first']
} | null>(null)
export const QuestionReceiptContext = createContext<
  ReturnType<typeof createQuestionReceipts>['observe'] | null
>(null)
export const PendingInteractionCountContext = createContext(0)
export const PendingCommandApprovalContext =
  createContext<RuntimeInteractionsValue['pendingCommandApproval']>(undefined)

export function useRuntimeInteractions() {
  return useContext(RuntimeInteractionsContext)
}

export const INTERACTIONS_PATH = '/pending-interactions'
export function pendingDetailOrigin(route: string) {
  if (!route.startsWith(INTERACTIONS_PATH + '?')) return null
  const params = new URLSearchParams(route.split('?')[1])
  return params.get('detail') === '1' ? params.get('returnTo') : null
}

export const INTERACTIONS_TAB_ID = 'pending-interactions'
