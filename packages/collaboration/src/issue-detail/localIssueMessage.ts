import type { ProjectChatMessage } from '@wegent/chat-core'

export interface LocalCommentRecord {
  actor_user_id?: string | null
  actor_display_name?: string | null
  runtime_owner_user_id?: string | null
  runtime_shared?: boolean
  generation_source?: ProjectChatMessage['generationSource']
  publication_source?: ProjectChatMessage['publicationSource']
  confirmation_state?: ProjectChatMessage['confirmationState']
  trace_ref?: string | null
  trace_state?: ProjectChatMessage['traceState']
  id: number
  message_id: string
  client_message_id: string | null
  project_id: string
  task_id: string
  sender_type: 'user' | 'agent' | 'system' | string
  sender_id: string
  sender_name: string
  message_type: string
  content: string
  metadata: Record<string, unknown>
  trigger_message_id: string | null
  reply_to_message_id: string | null
  thread_root_message_id: string | null
  status: string
  sequence_number: number
  created_at: string
  updated_at: string
}

const SHARED_METADATA_KEYS = new Set([
  'mentions',
  'stand_in_reply_to',
  'stand_in',
  'execution_dispatch',
  'activity_type',
  'dispatch_role',
  'manager_display_name',
  'run_status',
  'activity_at',
  'conversation_only',
  'kind',
  'dispatch_id',
  'coordination_round_id',
  'dispatch_assignments',
  'summary',
  'evidence_refs',
  'next_action',
  'publish_policy',
  'imported_from',
  'history_import',
  'member_assistant_result',
])
const SHARED_RUNTIME_METADATA_KEYS = new Set([
  'run_id',
  'execution_id',
  'executor_type',
  'backend_task_id',
  'execution_url',
  'model',
  'runtime_event_sequence',
  'contentMode',
  'runtime_turn_id',
  'workflow_task_title',
])

export function commentToMessage(
  record: LocalCommentRecord,
  viewerUserIds: ReadonlySet<string>
): ProjectChatMessage {
  const senderType: ProjectChatMessage['sender']['type'] =
    record.sender_type === 'user' || record.sender_type === 'agent' ? record.sender_type : 'system'
  const status: ProjectChatMessage['status'] =
    record.status === 'pending' ||
    record.status === 'streaming' ||
    record.status === 'completed' ||
    record.status === 'failed' ||
    record.status === 'cancelled'
      ? record.status
      : 'completed'
  const owner =
    record.runtime_owner_user_id != null
      ? viewerUserIds.has(record.runtime_owner_user_id)
      : record.sender_type === 'user'
        ? viewerUserIds.has(record.sender_id)
        : false
  const runtimeVisible = owner || record.runtime_shared === true
  const metadata = owner
    ? (record.metadata ?? {})
    : Object.fromEntries(
        Object.entries(record.metadata ?? {}).filter(
          ([key]) =>
            SHARED_METADATA_KEYS.has(key) ||
            (runtimeVisible && SHARED_RUNTIME_METADATA_KEYS.has(key))
        )
      )
  const subagentProcess = record.metadata?.kind === 'task_ai_subagent'
  const runtimeAddressRecord = runtimeVisible ? (record.metadata ?? {}).runtime_address : undefined
  const runtimeAddress =
    runtimeAddressRecord &&
    typeof runtimeAddressRecord === 'object' &&
    typeof (runtimeAddressRecord as { deviceId?: unknown }).deviceId === 'string' &&
    typeof (runtimeAddressRecord as { taskId?: unknown }).taskId === 'string'
      ? {
          deviceId: (runtimeAddressRecord as { deviceId: string }).deviceId,
          taskId: (runtimeAddressRecord as { taskId: string }).taskId,
        }
      : undefined
  return {
    actorUserId: record.actor_user_id,
    actorDisplayName: record.actor_display_name,
    generationSource: record.generation_source,
    publicationSource: record.publication_source,
    confirmationState: record.confirmation_state,
    traceRef: record.trace_ref,
    sequenceNumber: record.sequence_number,
    messageId: record.message_id,
    clientMessageId: record.client_message_id ?? null,
    projectId: record.project_id,
    taskId: record.task_id,
    sender: { type: senderType, id: record.sender_id, name: record.sender_name },
    type: subagentProcess
      ? 'agent_chunk'
      : record.message_type === 'agent_status' || record.message_type === 'agent_chunk'
        ? record.message_type
        : record.message_type === 'system'
          ? 'system'
          : 'text',
    content:
      !owner &&
      (subagentProcess ||
        record.message_type === 'agent_status' ||
        record.message_type === 'agent_chunk')
        ? ''
        : record.content,
    metadata,
    replyToMessageId: record.reply_to_message_id ?? null,
    rootMessageId: record.thread_root_message_id ?? null,
    triggerMessageId: record.trigger_message_id ?? null,
    runtimeAddress,
    status,
    traceState: runtimeAddress
      ? 'available'
      : record.trace_ref
        ? 'restricted'
        : 'history-unavailable',
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  }
}
