import type { RuntimeTaskCreateRequest } from './api'

export type AutomationSource = 'local' | 'cloud'
export type AutomationConversationMode = 'independent' | 'continue_thread'
export type AutomationNotificationPolicy = 'all_runs' | 'attention_only' | 'never'

type StandInScheduleRequest = Pick<
  RuntimeTaskCreateRequest,
  'schemaVersion' | 'deviceId' | 'message' | 'title' | 'standInCalendar'
> & {
  standInOwner: NonNullable<RuntimeTaskCreateRequest['standInOwner']>
  runtime?: never
}

type AutomationTaskRequest = RuntimeTaskCreateRequest | StandInScheduleRequest

export type AutomationSchedule =
  | { type: 'cron'; expression: string; workdayOnly?: boolean }
  | { type: 'interval'; value: number; unit: 'minutes' | 'hours' | 'days' }
  | { type: 'one_time'; executeAt: string }

export type AutomationRunStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'needs_attention'
  | 'cancelled'

export interface Automation {
  id: string
  version: number
  source: AutomationSource
  /** Runtime that returned this record. Independent of the saved task's execution target. */
  sourceDeviceId: string
  name: string
  description: string
  prompt: string
  schedule: AutomationSchedule
  timezone: string
  enabled: boolean
  conversationMode: AutomationConversationMode
  notificationPolicy: AutomationNotificationPolicy
  taskRequest?: AutomationTaskRequest
  taskPayload?: Record<string, unknown>
  continuationPayload?: Record<string, unknown> | null
  nextRunAt?: string | null
  lastRunAt?: string | null
  createdAt: string
  updatedAt: string
}

export type AutomationAddress = Pick<Automation, 'id' | 'sourceDeviceId'>

export interface AutomationRun {
  id: string
  automationId: string
  source: AutomationSource
  scheduledFor: string
  trigger: 'scheduled' | 'manual' | string
  status: AutomationRunStatus
  conversationMode?: AutomationConversationMode
  taskId?: string | null
  deviceId?: string | null
  workspacePath?: string | null
  error?: string | null
  createdAt: string
  updatedAt: string
}

export interface AutomationMutation {
  id?: string
  version?: number
  source: AutomationSource
  name: string
  description?: string
  prompt: string
  schedule: AutomationSchedule
  timezone: string
  enabled: boolean
  conversationMode: AutomationConversationMode
  notificationPolicy: AutomationNotificationPolicy
  taskRequest: AutomationTaskRequest
  continuationPayload?: Record<string, unknown> | null
}

export interface AutomationListResponse {
  items: Automation[]
  pending?: boolean
  failed?: boolean
}

export interface AutomationRunListResponse {
  items: AutomationRun[]
}
