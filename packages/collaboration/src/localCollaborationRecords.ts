import type { CollaborationIssue, CollaborationProject } from './types'
import { localProjectAssociationFromTags, visibleLoopItemTags } from './localProjectTags'

export interface LocalLoopItemRecord {
  id: string
  related_issues?: CollaborationIssue['related_issues']
  resource_type: 'project' | 'task' | string
  cloud_project_id: string | null
  parent_id: string | null
  public_id: string | null
  project_key: string | null
  name: string | null
  title: string | null
  description: string
  created_by_user_id: number
  sequence_number: number | null
  status: string | null
  priority: string | null
  sort_order: number
  current_delivery_id: string | null
  metadata: Record<string, unknown>
  version: number
  created_at: string
  updated_at: string
  completed_at: string | null
  archived_at?: string | null
  assignee_user_id?: number | null
  assignee_agent_id?: string | null
  execution_id?: number | null
  execution_state?: string | null
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
}

export function localCollaborationProject(record: LocalLoopItemRecord) {
  const taskProvider =
    record.metadata.task_provider === 'github' ||
    record.metadata.task_provider === 'gitlab' ||
    record.metadata.task_provider === 'dingtalk_aitable'
      ? record.metadata.task_provider
      : 'local'
  return {
    id: record.id,
    public_id: record.public_id ?? record.id,
    project_key: record.project_key ?? 'LOCAL',
    name: record.name ?? '',
    description: record.description,
    project_store: 'local' as const,
    task_provider: taskProvider,
    provider_config:
      record.metadata.provider_config &&
      typeof record.metadata.provider_config === 'object' &&
      !Array.isArray(record.metadata.provider_config)
        ? (record.metadata.provider_config as CollaborationProject['provider_config'])
        : {},
    board_views: record.metadata.board_views as CollaborationProject['board_views'],
    board_config:
      record.metadata.board_config &&
      typeof record.metadata.board_config === 'object' &&
      !Array.isArray(record.metadata.board_config)
        ? (record.metadata.board_config as CollaborationProject['board_config'])
        : undefined,
    card_display:
      record.metadata.card_display &&
      typeof record.metadata.card_display === 'object' &&
      !Array.isArray(record.metadata.card_display)
        ? (record.metadata.card_display as CollaborationProject['card_display'])
        : undefined,
    leader_agent_id:
      typeof record.metadata.leader_agent_id === 'string' ? record.metadata.leader_agent_id : null,
    collaboration_groups: Array.isArray(record.metadata.collaboration_groups)
      ? (record.metadata.collaboration_groups as NonNullable<
          CollaborationProject['collaboration_groups']
        >)
      : [],
    automatic_processing_rules: Array.isArray(record.metadata.automatic_processing_rules)
      ? (record.metadata.automatic_processing_rules as NonNullable<
          CollaborationProject['automatic_processing_rules']
        >)
      : [],
    execution_environment:
      record.metadata.execution_environment &&
      typeof record.metadata.execution_environment === 'object' &&
      !Array.isArray(record.metadata.execution_environment)
        ? (record.metadata.execution_environment as CollaborationProject['execution_environment'])
        : undefined,
    created_by_user_id: 0,
    current_user_id: 0,
    current_user_name: '',
    access_role: 'Owner' as const,
    visibility: 'private' as const,
    status: record.status ?? 'active',
    tags: stringList(record.metadata.tags),
    metadata: record.metadata,
    version: record.version,
    created_at: record.created_at,
    updated_at: record.updated_at,
  }
}

export function localCollaborationIssue(
  record: LocalLoopItemRecord,
  project?: Pick<CollaborationProject, 'access_role'>
) {
  const role = project?.access_role ?? 'Owner'
  const storedTags = stringList(record.metadata.tags)
  const localProjectAssociation = localProjectAssociationFromTags(storedTags)
  const creatorLabelName =
    typeof record.metadata.creator_label === 'string'
      ? record.metadata.creator_label.split(':').slice(3).join(':').trim()
      : ''
  const localCreatorName =
    record.created_by_user_id === 0 &&
    (!record.metadata.task_provider || record.metadata.task_provider === 'local')
      ? 'local'
      : null
  return {
    runner_binding: record.metadata.runner_binding as { environment_id: string } | null | undefined,
    id: record.id,
    cloud_project_id: record.cloud_project_id ?? '',
    sequence_number: record.sequence_number ?? 0,
    parent_id: record.parent_id,
    ...(record.related_issues ? { related_issues: record.related_issues } : {}),
    created_by_user_id: record.created_by_user_id,
    created_by_user_name: creatorLabelName || localCreatorName,
    can_view_detail: true,
    can_edit: ['Owner', 'Maintainer', 'Developer'].includes(role),
    security_level:
      record.metadata.security_level === 'related' ? ('related' as const) : ('open' as const),
    content_revision: record.version,
    badges: Array.isArray(record.metadata.badges)
      ? (record.metadata.badges as NonNullable<CollaborationIssue['badges']>)
      : [],
    activity_read_sequence:
      typeof record.metadata.activity_read_sequence === 'number'
        ? record.metadata.activity_read_sequence
        : 0,
    has_additional_context:
      typeof record.metadata.has_additional_context === 'boolean'
        ? record.metadata.has_additional_context
        : true,
    is_unread: record.metadata.is_unread === true,
    assignment_history: Array.isArray(record.metadata.assignment_history)
      ? (record.metadata.assignment_history as CollaborationIssue['assignment_history'])
      : [],
    status_history: Array.isArray(record.metadata.status_history)
      ? (record.metadata.status_history as CollaborationIssue['status_history'])
      : [],
    assignee_user_id: record.assignee_user_id ?? null,
    human_requests: Array.isArray(record.metadata.human_requests)
      ? (record.metadata.human_requests as CollaborationIssue['human_requests'])
      : [],
    assignee_group_id:
      typeof (record.metadata.collaboration_group as { id?: unknown } | null)?.id === 'string'
        ? (record.metadata.collaboration_group as { id: string }).id
        : null,
    assignee_group_name:
      typeof (record.metadata.collaboration_group as { name?: unknown } | null)?.name === 'string'
        ? (record.metadata.collaboration_group as { name: string }).name
        : null,
    assignee_agent_id: record.assignee_agent_id ?? null,
    execution_id: record.execution_id ?? null,
    execution_state: record.execution_state ?? null,
    processing_actor: record.metadata.processing_actor as CollaborationIssue['processing_actor'],
    human_waiting_since: record.metadata.human_waiting_since as string | null | undefined,
    ai_state: record.metadata.ai_state as CollaborationIssue['ai_state'],
    local_project_id: localProjectAssociation?.id ?? null,
    local_project_name: localProjectAssociation?.name || null,
    assignee_name:
      typeof record.metadata.assignee_label === 'string'
        ? record.metadata.assignee_label || null
        : null,
    title: record.title ?? '',
    description: record.description,
    status: (record.status ?? 'inbox') as CollaborationIssue['status'],
    priority: (record.priority ?? 'none') as CollaborationIssue['priority'],
    start_at:
      typeof record.metadata.start_at === 'string' ? record.metadata.start_at || null : null,
    due_at: typeof record.metadata.due_at === 'string' ? record.metadata.due_at || null : null,
    milestone_id:
      typeof record.metadata.milestone_id === 'string' ? record.metadata.milestone_id : null,
    tags: visibleLoopItemTags(storedTags),
    sort_order: record.sort_order,
    current_delivery_id: record.current_delivery_id,
    version: record.version,
    created_at: record.created_at,
    updated_at: record.updated_at,
    completed_at: record.completed_at,
    archived_at: record.archived_at ?? null,
    source_status:
      typeof record.metadata.source_status === 'string' ? record.metadata.source_status : null,
    source_record_id:
      typeof record.metadata.record_id === 'string' ? record.metadata.record_id : null,
    source_cells:
      typeof record.metadata.source_cells === 'object' && record.metadata.source_cells !== null
        ? (record.metadata.source_cells as Record<string, unknown>)
        : {},
  }
}
