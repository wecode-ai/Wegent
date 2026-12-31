import type { IssueHumanRequest } from '../../../packages/collaboration/src/issueParticipation'
import type { ChatToolBlock, ConversationItem, RequestUserInputPayload } from '@/types/runtime'

export interface PendingEntry {
  id: string
  source: 'task' | 'project' | 'stand_in'
  title: string
  question: string
  timestamp: number
  createdAtInferred?: boolean
  issue?: {
    store: 'local' | 'backend'
    projectId: string
    issueId: string
    rootCommentId?: string
  }
  conversation?: ConversationItem
  block?: ChatToolBlock & { renderPayload: RequestUserInputPayload }
  replyTarget?: 'task' | 'owner' | 'thread' | 'shared' | 'native'
  sharedRequest?: IssueHumanRequest
  standInOwner?: { userId: number; roleId: string }
  waitingSince?: string | null
  hasPendingIssueInput?: boolean
  runningIssue?: boolean
  cached?: boolean
  // Summaries omit the original request, but keep its assignment-specific identity.
  reminderKey?: string
  retainedDraft?: boolean
  detail?: string
  projectItem?: boolean
  dismissed?: boolean
  answeredAt?: number
  answer?: string
  closure?: string
}
