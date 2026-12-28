import type { Milestone, MilestoneInput } from '@wegent/collaboration'
import type { IssueAttachmentContext } from '@wegent/collaboration'
import type { CollaborationAssignmentReceipt as IssueAssignmentReceipt } from '@wegent/collaboration'
import type { RunnerSelection } from '@wegent/collaboration'
import { deliveryUpdateForm } from '@wegent/collaboration'
import { getClientRequestCache, withRequestDeadline } from '@wegent/chat-core/request-cache'
import { createIssueTaskBindingApi } from '@wegent/chat-core/issue-task-binding-api'
import { ApiError, type HttpClient } from './http'
import type { ProjectChatAgent } from './projectChatAgents'
import type { ProjectChatWorkspaceBindingInput } from './projectChatAgents'
import type { CollaborationIssue } from '@wegent/collaboration'
import type {
  Attachment,
  ModelSelectionConfig,
  ModelType,
  RuntimeAdditionalContext,
  RuntimeGoalCreateInput,
  RuntimeProjectPluginRef,
  RuntimeSupervisorCreateInput,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
  SkillRef,
} from '@/types/api'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { gateRuntimeRequest, gateRuntimeResponse } from '@/e2e/runtime-transport-gates'

export type { CollaborationAssignmentReceipt as IssueAssignmentReceipt } from '@wegent/collaboration'

export type CloudProjectId = string
type CloudProjectIdInput = CloudProjectId | number

export interface DeliveryAsset {
  id: string
  kind: string
  display_name: string
  relative_path: string
  content_type: string | null
  size_bytes: number
  sha256: string
}

export interface Delivery {
  title?: string
  version?: number
  id: string
  loop_item_id: string
  created_by_user_id: number
  source_task_binding_id: number | null
  source_task_snapshot: Record<string, unknown> | null
  status: 'draft' | 'delivered'
  created_at: string
  delivered_at: string | null
  delivery_correlation_id?: string | null
  assets: DeliveryAsset[]
  fulfillments: DeliveryFulfillment[]
}

export interface DeliveryDetail extends Delivery {
  markdown: string
  chat: Record<string, unknown> | null
}

export interface DeliveryCreateInput {
  title?: string
  markdown: string
  chat?: Record<string, unknown>
  source_task?: RuntimeTaskAddress
}

export type DeliverableValueType =
  | 'text'
  | 'file'
  | 'code_snapshot'
  | 'git_branch'
  | 'pull_request'
  | 'url'

export interface DeliverableRequirement {
  id: string
  name: string
  description: string
  value_type: DeliverableValueType
  file_constraints?: {
    accepted_types: string[]
    min_files: number
    max_files: number
  } | null
}

export type DeliveryFulfillment =
  | { requirement_id: string; kind: 'text'; text: string }
  | { requirement_id: string; kind: 'file'; asset_ids: string[] }
  | {
      requirement_id: string
      kind: 'code_snapshot'
      asset_id: string
      changed_files: string[]
      base_revision?: string | null
      head_revision?: string | null
      sha256: string
    }
  | {
      requirement_id: string
      kind: 'git_branch'
      remote_url: string
      branch: string
      commit_sha: string
    }
  | {
      requirement_id: string
      kind: 'pull_request'
      provider: 'github' | 'gitlab'
      url: string
      number: number
      state: 'draft'
      head_branch: string
      base_branch: string
      head_commit: string
    }
  | { requirement_id: string; kind: 'url'; url: string; title: string }

export interface DeliveryFinalizeInput {
  fulfillments: DeliveryFulfillment[]
}

export interface CloudLoopItem {
  related_issues?: CollaborationIssue['related_issues']
  resource_participants?: CollaborationIssue['resource_participants']
  human_requests?: CollaborationIssue['human_requests']
  milestone_id?: string | null
  runner_binding?: { environment_id: string } | null
  human_task_binding?: CollaborationIssue['human_task_binding']
  assignee_group_id?: string | null
  assignee_group_name?: string | null
  id: string
  cloud_project_id: CloudProjectId
  sequence_number: number
  parent_id: string | null
  created_by_user_id: number
  created_by_user_name?: string | null
  can_view_detail?: boolean
  invited_only?: boolean
  can_edit?: boolean
  security_level?: 'open' | 'related'
  detail_loaded?: boolean
  badges?: CollaborationIssue['badges']
  content_revision?: number
  activity_read_sequence?: number
  has_additional_context?: boolean
  is_unread?: boolean
  assignee_user_id: number | null
  assignee_name?: string | null
  assignee_agent_id?: string | null
  assignee_agent_name?: string | null
  assignee_team_id?: number | null
  assignee_team_name?: string | null
  execution_id?: number | null
  execution_state?: string | null
  processing_actor?: { kind: 'agent' | 'stand_in'; name: string } | null
  human_waiting_since?: string | null
  execution_control_state?: string | null
  execution_observed_state?: string | null
  execution_sync_state?: string | null
  execution_attempt_no?: number | null
  execution_last_event_seq?: number | null
  can_approve?: boolean
  assignment_history?: Array<{
    by_agent_id?: string
    by_agent_name?: string
    by_user_id: number
    to_type: 'user' | 'agent' | 'team' | 'group' | null
    to_id: string | null
    to_name?: string | null
    action: 'assign' | 'reassign' | 'unassign'
    redeliver?: boolean
    at: string
  }>
  status_history?: Array<{
    from_status: string
    from_status_name?: string | null
    to_status: string
    to_status_name?: string | null
    trigger:
      | 'create'
      | 'user_update'
      | 'ai_started'
      | 'ai_completed'
      | 'task_started'
      | 'delivery'
      | 'status_removed'
      | 'workflow_plan_approved'
      | 'workflow_task_progress'
      | 'workflow_outcome_passed'
      | 'workflow_outcome_needs_rework'
      | 'workflow_manager_review'
      | 'workflow_manager_completed'
      | 'workflow_review_approved'
      | 'workflow_stage_advanced'
      | 'workflow_replanned'
      | 'workflow_paused'
      | 'workflow_resumed'
      | 'human_started'
      | 'human_submitted'
      | 'human_accepted'
      | 'local_status_change'
      | 'human_changes_requested'
      | 'reassignment'
      | 'unassigned'
    by_user_id: number | null
    at: string
  }>
  approval?: {
    status: 'pending' | 'approved' | 'rejected'
    requested_at?: string
    approved_by_user_id?: number
    approved_at?: string
    rejected_by_user_id?: number
    rejected_at?: string
    reason?: string | null
  } | null
  queued_at?: string | null
  execution_note?: string | null
  execution_error?: string | null
  automation?: {
    rule_id?: string
    run_id?: string
    prompt?: string
    trigger?: 'scheduled' | 'manual' | string
    scheduled_for?: string | null
    bug_key?: string
  } | null
  ai_state?: {
    run_id?: string
    status?: string
    agent_id?: string | null
    team_id?: number | null
    agent_name?: string | null
    trigger_message_id?: string | null
    project_chat_message_id?: string | null
    runtime_device_id?: string | null
    runtime_task_id?: string | null
    started_at?: string | null
    heartbeat_at?: string | null
    lease_expires_at?: string | null
    completed_at?: string | null
    updated_at?: string | null
    last_error?: string | null
    auto_retry?: boolean
    auto_retry_count?: number
  } | null
  local_project_id?: number | null
  local_project_name?: string | null
  title: string
  description: string
  status: string
  priority: 'none' | 'low' | 'medium' | 'high' | 'urgent'
  start_at?: string | null
  due_at: string | null
  tags: string[]
  sort_order: number
  current_delivery_id: string | null
  version: number
  created_at: string
  updated_at: string
  completed_at: string | null
  archived_at?: string | null
  source_status?: string | null
  source_record_id?: string | null
  source_cells?: Record<string, unknown>
}

export interface CloudLoopItemExecution {
  id: number
  loop_item_id: string
  cloud_project_id: string
  task_title: string
  task_status?: string | null
  task_priority?: string | null
  executor_type: 'project_robot' | 'wegent_team' | string
  agent_id: string | null
  team_id?: number | null
  backend_task_id?: number | null
  automation_run_id: string
  executor_owner_user_id?: number | null
  assigner_user_id: number
  execution_environment: string
  execution_device_id?: string | null
  status: string
  display_state: string
  observed_state: string
  sync_state: string
  priority_weight: number
  queued_at?: string | null
  started_at?: string | null
  completed_at?: string | null
  lease_expires_at?: string | null
  heartbeat_at?: string | null
  claimed_at?: string | null
  start_requested_at?: string | null
  observed_at?: string | null
  cancel_requested_at?: string | null
  attempt_no: number
  previous_execution_id?: number | null
  execution_scope: string
  last_event_seq: number
  termination_reason: string
  retry_attempt: number
  error_message?: string | null
  execution_note?: string | null
  approval_status?: string | null
  approved_by_user_id?: number | null
  rejected_reason?: string | null
  runtime_device_id?: string | null
  runtime_task_id?: string | null
  runtime_profile_id?: string | null
  runtime_source?: string | null
  can_select_runtime?: boolean
  waiting_runtime_reason?: string | null
  version: number
  created_at: string
  updated_at: string
}

export interface CloudLoopItemAttachment {
  id: string
  loop_item_id: string
  display_name: string
  content_type: string | null
  size_bytes: number
  sha256: string
  created_by_user_id: number
  created_at: string
  markdown_url: string
  markdown: string
}

export interface ProjectTaskAttachment extends CloudLoopItemAttachment {
  loop_item_title: string
}

export interface CloudProject {
  leader_agent_id?: string | null
  board_views?: import('@wegent/collaboration').ProjectBoardViews | null
  id: CloudProjectId
  workspace_id?: string | null
  workspace_access_role?: 'Owner' | 'Maintainer' | 'Developer' | 'Viewer' | null
  membership_mode?: 'inherit' | 'restricted'
  permission_sources?: import('@wegent/collaboration').CollaborationProject['permission_sources']
  workspace_context?: { id: string; public_id: string; name: string } | null
  public_id: string
  project_key: string
  name: string
  description: string
  project_store: 'local' | 'backend'
  // Cloud responses can contain provider kinds introduced by a newer backend.
  task_provider: string
  provider_config: {
    repository?: string
    domain?: string
    api_base?: string
    credential_configured?: boolean
    base_id?: string
    table_id?: string
    sheet_id?: string
    source_url?: string
    view_id?: string
    board_mapping?: Record<string, string>
    status_mode?: 'mapped' | 'custom'
    status_mapping?: Record<string, CloudLoopItem['status']>
    custom_statuses?: string[]
  }
  card_display?: {
    show_assignee: boolean
    show_priority: boolean
    show_tags: boolean
    show_date: boolean
  }
  board_config?: {
    group_by: 'status' | 'priority' | 'assignee' | 'tag'
    processing_start_status_id: string | null
    statuses: Array<{
      id: string
      name: string
      color: 'gray' | 'blue' | 'orange' | 'purple' | 'green' | 'red'
    }>
    schedule_view?: import('@wegent/collaboration').CollaborationScheduleViewConfig
  }
  ai_automation?: {
    auto_retry_on_failure: boolean
    max_retry_count: number
  }
  pull_request_automation?: {
    enabled: boolean
    statuses: PullRequestAutoRepairStatus[]
    prompt: string
  }
  workflow_definition?: ProjectWorkflowDefinition
  collaboration_groups?: import('@wegent/collaboration').CollaborationGroup[]
  automatic_processing_rules?: import('@wegent/collaboration').WorkspaceAutomationRule[]
  execution_environment?: import('@wegent/collaboration').CollaborationExecutionEnvironmentConfig
  workflow_automation_id?: string | null
  created_by_user_id: number
  current_user_id?: number
  current_user_name?: string
  access_role?: 'Owner' | 'Maintainer' | 'Developer' | 'Viewer'
  visibility?: 'private' | 'public'
  public_access?: { role: 'Viewer' } | null
  default_issue_security?: 'open' | 'related'
  status: string
  tags: string[]
  version: number
  created_at: string
  updated_at: string
  metadata?: {
    system_kind?: string
    [key: string]: unknown
  }
}

export type PullRequestAutoRepairStatus =
  | 'checks_failed'
  | 'merge_conflict'
  | 'merge_queue_failed'
  | 'merge_queue_timed_out'
  | 'merge_queue_conflicting'

export interface CloudTaskContext {
  id: string
  cloud_project_id: CloudProjectId
  loop_item_id: string | null
  task_user_id: number
  device_id: string
  task_id: string
  task_title: string | null
  backend_task_id: number | null
  modelSelection?: ModelSelectionConfig | null
  executionContext?: LoopItemTaskBinding['executionContext']
  project: CloudProject
  loop_item: CloudLoopItem | null
  linked_at: string
}

export type WorkflowWorkspacePolicy = 'none' | 'composer' | 'inherit'
export type WorkflowContextSource = 'final_result' | 'deliveries' | 'activity'
export type WorkflowNodeStatus =
  | 'blocked'
  | 'ready'
  | 'waiting'
  | 'reacting'
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_deliverables'
  | 'changes_requested'
  | 'completed'
  | 'forced_completed'
  | 'failed'
export type IssueAdvancementPolicy = 'manual' | 'ai'
export type IssueStageMode = 'none' | 'dag'

export interface WorkflowExecutionConfig {
  agent_id: string | null
  runtime_profile_id: string | null
  execution_device_id: string | null
  model: string | null
  model_type: ModelType | null
  model_options: Record<string, string>
  workspace_binding: ProjectChatWorkspaceBindingInput | null
  runtime_permission_mode?: RuntimeTaskCreateRequest['runtimePermissionMode'] | null
  execution?: RuntimeTaskCreateRequest['execution'] | null
  initial_goal?: RuntimeGoalCreateInput | null
  initial_supervisor?: RuntimeSupervisorCreateInput | null
  additional_skills?: SkillRef[] | null
  attachment_ids?: number[] | null
  attachments?: Attachment[] | null
  project_plugins?: RuntimeProjectPluginRef[] | null
  additional_context?: RuntimeAdditionalContext | null
  ephemeral?: boolean | null
}

export interface WorkflowNodeDefinition {
  id: string
  name: string
  prompt?: string
  kind?: 'my_task' | 'automation' | 'ai' | null
  node_type?: 'task' | 'event' | 'loop' | 'loop_start' | 'branch' | 'loop_end'
  role?: 'start' | null
  start_config?: {
    trigger_type?: 'schedule' | 'event' | 'workflow'
    event_type?: string | null
    cron_expression?: string | null
    source_type?: string | null
  } | null
  loop_id?: string | null
  body_node_ids?: string[]
  loop_config?: {
    max_attempts?: number
    timeout_seconds?: number | null
  } | null
  branch_conditions?: Array<{
    source_type: 'github' | 'gitlab'
    event_type: string
    handler_node_ids: string[]
    subscription_id?: string | null
    collection_mode?: string | null
  }>
  event_wait?: {
    subject_source: 'upstream_pull_request'
    collection_mode: 'webhook' | 'poll'
    subscription_id?: string | null
    poll_interval_seconds?: number | null
  } | null
  execution_mode?: 'human' | 'robot'
  depends_on: string[]
  dependency_context?: Record<string, WorkflowContextSource[]>
  required: boolean
  required_deliverables?: DeliverableRequirement[]
  workspace_policy: WorkflowWorkspacePolicy
  automation_rule_id?: string | null
  execution_config?: WorkflowExecutionConfig | null
  execution_config_override?: boolean
}

export interface ProjectWorkflowDefinition {
  version: number
  stage_mode?: IssueStageMode
  advancement_policy?: IssueAdvancementPolicy
  coordinator_prompt?: string
  approval_policy?: 'required' | 'automatic'
  ai_automation_rule_id?: string | null
  execution_config?: WorkflowExecutionConfig | null
  nodes: WorkflowNodeDefinition[]
}

export interface CloudProjectFile {
  id: string
  cloud_project_id: CloudProjectId
  path: string
  name: string
  kind: 'file' | 'folder'
  content_type: string | null
  size_bytes: number
  sha256: string | null
  description: string
  created_by_user_id: number
  updated_by_user_id: number
  version: number
  created_at: string
  updated_at: string
}

export interface ProjectDeliveryFile {
  asset_id: string
  delivery_id: string
  loop_item_id: string
  loop_item_title: string
  relative_path: string
  display_name: string
  content_type: string | null
  size_bytes: number
  delivered_at: string
  loop_item_path: Array<{
    id: string
    title: string
  }>
}

export interface CloudProjectMember {
  id: number
  user_id: number
  user_name: string
  email: string | null
  role: 'Owner' | 'Maintainer' | 'Developer' | 'Viewer'
  direct_role?: 'Maintainer' | 'Developer' | 'Viewer' | null
  inherited_role?: 'Maintainer' | 'Developer' | 'Viewer' | null
  permission_sources?: import('@wegent/collaboration').CollaborationMember['permission_sources']
  inherited_from_workspace_id?: string | null
  can_be_assignee?: boolean
  capability_description?: string
}

export interface LoopItemTaskBinding {
  id: string | number
  cloud_project_id?: string | number
  loop_item_id: string | null
  task_user_id: number
  device_id: string
  task_id: string
  task_title: string | null
  backend_task_id: number | null
  modelSelection?: ModelSelectionConfig | null
  executionContext?: {
    runtime?: string | null
    threadId?: string | null
    workspacePath?: string | null
    workspaceKind?: string | null
    worktreeId?: string | null
  } | null
  binding_type?: 'system' | 'user'
  human_assignment_id?: string | null
  dispatch_id?: string | null
  dispatch_round_id?: string | null
  assignment_id?: string | null
  linked_at: string
}

export interface LoopItemPage {
  items: CloudLoopItem[]
  task_bindings: LoopItemTaskBinding[]
  next_cursor: string | null
}

export interface ProjectBoardSnapshot {
  items: CloudLoopItem[]
  task_bindings: LoopItemTaskBinding[]
  members: CloudProjectMember[]
  agents: ProjectChatAgent[]
}

export interface CloudLoopItemCollaborator {
  id: string
  loop_item_id: string
  user_id: number
  user_name: string
  email: string | null
  source: 'manual' | 'task' | 'delivery' | string
  added_by_user_id: number
  created_at: string
}

export interface CloudUserSearchItem {
  id: number
  user_name: string
  email: string | null
}

export interface CloudMyWorkItem extends CloudLoopItem {
  attention_order?: [number, number, string] | null
  project_key: string
  project_name: string
  has_active_task: boolean
  task_bindings?: LoopItemTaskBinding[]
  assignment_context?: {
    body: string
    created_by_user_name: string | null
    created_at: string
  } | null
}

export const DEFAULT_WORK_ITEM_PROJECT_KEY = 'WORK'
export const DEFAULT_WORK_ITEM_PROJECT_ID = 'default-work-items'

export function isDefaultWorkItemProject(project: CloudProject | null | undefined): boolean {
  return (
    String(project?.id) === DEFAULT_WORK_ITEM_PROJECT_ID &&
    project?.project_key === DEFAULT_WORK_ITEM_PROJECT_KEY &&
    (!project.metadata?.system_kind || project.metadata.system_kind === 'default_work_items')
  )
}

function projectTaskTrackingKey(projectId: CloudProjectIdInput, task: RuntimeTaskAddress): string {
  return `${projectId}:${task.deviceId}:${task.taskId}`
}

function runtimeTaskTrackingKey(task: RuntimeTaskAddress): string {
  return `${task.deviceId}:${task.taskId}`
}

export function createProjectTaskTrackingSingleFlight() {
  const requests = new Map<string, Promise<{ item: CloudLoopItem }>>()

  return (
    projectId: CloudProjectIdInput,
    task: RuntimeTaskAddress,
    create: () => Promise<{ item: CloudLoopItem }>
  ): Promise<{ item: CloudLoopItem }> => {
    const key = projectTaskTrackingKey(projectId, task)
    const existing = requests.get(key)
    if (existing) return existing

    const request = create()
    requests.set(key, request)
    const clear = () => {
      if (requests.get(key) === request) requests.delete(key)
    }
    void request.then(clear, clear)
    return request
  }
}

export function createTaskTrackingMutationQueue() {
  const tails = new Map<string, Promise<void>>()

  return <T>(task: RuntimeTaskAddress, update: () => Promise<T>): Promise<T> => {
    const key = runtimeTaskTrackingKey(task)
    const previous = tails.get(key) ?? Promise.resolve()
    const request = previous.then(update, update)
    const tail = request.then(
      () => undefined,
      () => undefined
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return request
  }
}

export const enqueueTaskTrackingMutation = createTaskTrackingMutationQueue()

function cloudProjectReadKey(projectId: CloudProjectIdInput) {
  return `cloud-project:${projectId}`
}

function cancellation(signal?: AbortSignal): [{ signal: AbortSignal }] | [] {
  return signal ? [{ signal }] : []
}

export function readCloudProject(
  client: HttpClient,
  projectId: CloudProjectId,
  signal?: AbortSignal
): Promise<CloudProject> {
  return getClientRequestCache(client).get(
    cloudProjectReadKey(projectId),
    () =>
      withRequestDeadline(transport =>
        client.get<CloudProject>(`/v1/cloud-projects/${encodeURIComponent(projectId)}`, {
          cache: 'no-store',
          signal: transport,
        })
      ),
    'in-flight',
    signal
  )
}

export function createDeliveryApi(client: HttpClient) {
  const trackProjectTaskOnce = createProjectTaskTrackingSingleFlight()
  const pendingTrackedItems = new Map<string, CloudLoopItem>()

  const api = {
    ...createIssueTaskBindingApi(client),
    listCloudProjects(): Promise<{ items: CloudProject[] }> {
      return client.get('/v1/cloud-projects', { cache: 'no-store' })
    },
    getCloudProject(projectId: CloudProjectId, signal?: AbortSignal): Promise<CloudProject> {
      return readCloudProject(client, projectId, signal)
    },
    createCloudProject(data: {
      project_key?: string
      name: string
      description?: string
      task_provider?: 'local' | 'github' | 'gitlab' | 'dingtalk_aitable'
      visibility?: 'private' | 'public'
      membership_mode?: 'inherit' | 'restricted'
      public_access?: { role: 'Viewer' }
      provider_config?: {
        repository?: string
        domain?: string
        api_base?: string
        token?: string
        base_id?: string
        table_id?: string
        sheet_id?: string
        source_url?: string
        view_id?: string
        board_mapping?: Record<string, string>
        status_mode?: 'mapped' | 'custom'
        status_mapping?: Record<string, CloudLoopItem['status']>
        custom_statuses?: string[]
      }
    }): Promise<CloudProject> {
      return client.post('/v1/cloud-projects', data)
    },
    updateCloudProject(
      projectId: CloudProjectIdInput,
      data: {
        tag_change?: { source: string; target: string | null }
        name?: string
        description?: string
        tags?: string[]
        visibility?: 'private' | 'public'
        membership_mode?: 'inherit' | 'restricted'
        public_access?: { role: 'Viewer' }
        default_issue_security?: 'open' | 'related'
        card_display?: CloudProject['card_display']
        board_config?: CloudProject['board_config']
        leader_agent_id?: string | null
        board_views?: CloudProject['board_views']
        pull_request_automation?: CloudProject['pull_request_automation']
        workflow_definition?: CloudProject['workflow_definition']
        collaboration_groups?: CloudProject['collaboration_groups']
        automatic_processing_rules?: CloudProject['automatic_processing_rules']
        execution_environment?: {
          repositories: Array<{
            name: string
            url: string
            ref: string
            path: string
            primary: boolean
          }>
          workspace_policy?: 'git_worktree' | 'project'
          setup_steps: Array<{
            command: string
            working_directory: string
          }>
        }
        provider_config?: {
          repository?: string
          domain?: string
          api_base?: string
          token?: string
          base_id?: string
          table_id?: string
          sheet_id?: string
          source_url?: string
          view_id?: string
          board_mapping?: Record<string, string>
          status_mode?: 'mapped' | 'custom'
          status_mapping?: Record<string, CloudLoopItem['status']>
          custom_statuses?: string[]
        }
        version: number
      }
    ): Promise<CloudProject> {
      const update =
        data.leader_agent_id !== undefined
          ? client.put<CloudProject>(`/v1/cloud-projects/${projectId}/leader-agent`, data)
          : client.patch<CloudProject>(`/v1/cloud-projects/${projectId}`, data)
      return update.finally(() =>
        getClientRequestCache(client).invalidateKey(cloudProjectReadKey(projectId))
      )
    },
    archiveCloudProject(projectId: CloudProjectIdInput, version: number): Promise<void> {
      return client
        .delete<void>(`/v1/cloud-projects/${projectId}?version=${version}`)
        .finally(() => getClientRequestCache(client).invalidateKey(cloudProjectReadKey(projectId)))
    },
    listMyWork(options?: {
      cursor?: string
      limit?: number
      scope?: 'assigned' | 'created' | 'participating'
      includeCompleted?: boolean
      order?: 'recent' | 'attention' | 'activity' | 'assignment' | 'priority'
      viewerIds?: readonly (string | number)[]
    }): Promise<{ items: CloudMyWorkItem[]; errors?: string[]; next_cursor?: string | null }> {
      const query = new URLSearchParams()
      if (options?.cursor) query.set('cursor', options.cursor)
      if (options?.limit != null) query.set('limit', String(options.limit))
      if (options?.scope) query.set('scope', options.scope)
      if (options?.order) query.set('order', options.order)
      if (options?.includeCompleted != null)
        query.set('include_completed', String(options.includeCompleted))
      return client.get(`/v1/cloud-work-items/my-work${query.size ? `?${query}` : ''}`)
    },
    listLoopItems(
      projectId: CloudProjectIdInput,
      filters?: {
        hierarchy?: boolean
        signal?: AbortSignal
        assigneeType?: 'user' | 'agent' | 'team'
        assigneeId?: string | number
        executionState?: string
      }
    ): Promise<{ items: CloudLoopItem[] }> {
      const query = new URLSearchParams()
      if (filters?.assigneeType) query.set('assignee_type', filters.assigneeType)
      if (filters?.assigneeId !== undefined && filters.assigneeId !== null) {
        query.set('assignee_id', String(filters.assigneeId))
      }
      if (filters?.executionState) query.set('execution_state', filters.executionState)
      if (filters?.hierarchy) query.set('hierarchy', 'true')
      const suffix = query.toString() ? `?${query.toString()}` : ''
      return client.get(
        `/v1/cloud-projects/${projectId}/loop-items${suffix}`,
        ...cancellation(filters?.signal)
      )
    },
    listLoopItemsPage(
      projectId: CloudProjectIdInput,
      options: {
        status: CloudLoopItem['status']
        parentId: string | null
        cursor?: string | null
        limit?: number
      }
    ): Promise<LoopItemPage> {
      const query = new URLSearchParams({
        status: options.status,
        limit: String(options.limit ?? 10),
      })
      if (options.parentId) query.set('parent_id', options.parentId)
      if (options.cursor) query.set('cursor', options.cursor)
      return client.get(`/v1/cloud-projects/${projectId}/loop-item-pages?${query.toString()}`)
    },
    getBoardSnapshot(projectId: CloudProjectIdInput): Promise<ProjectBoardSnapshot> {
      // Mutation generations must not wait on the browser cache lock for an older snapshot.
      const path = `/v1/cloud-projects/${projectId}/board-snapshot`
      if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true') {
        return gateRuntimeRequest('deliveries.board_snapshot', {
          project_id: String(projectId),
        }).then(async () => {
          const snapshot = await client.get<ProjectBoardSnapshot>(path, { cache: 'no-store' })
          await gateRuntimeResponse(
            'deliveries.board_snapshot',
            { project_id: String(projectId) },
            true
          )
          return snapshot
        })
      }
      return client.get(path, { cache: 'no-store' })
    },
    listLoopItemExecutions(
      projectId: CloudProjectIdInput,
      options: {
        agent_id?: string
        status?: string
        include_terminal?: boolean
        loop_item_id?: string
      } = {}
    ): Promise<{ items: CloudLoopItemExecution[] }> {
      const query = new URLSearchParams()
      if (options.agent_id) query.set('agent_id', options.agent_id)
      if (options.status) query.set('status', options.status)
      if (options.include_terminal) query.set('include_terminal', 'true')
      if (options.loop_item_id) query.set('loop_item_id', options.loop_item_id)
      const suffix = query.toString() ? `?${query.toString()}` : ''
      return client
        .get<{
          items: Array<Record<string, unknown>>
        }>(`/v1/cloud-projects/${projectId}/executions${suffix}`)
        .then(response => ({
          items: response.items.map(row => ({
            id: Number(row.id),
            loop_item_id: String(row.loopItemId ?? ''),
            cloud_project_id: String(row.cloudProjectId ?? ''),
            task_title: String(row.taskTitle ?? ''),
            task_status: row.taskStatus == null ? null : String(row.taskStatus),
            task_priority: row.taskPriority == null ? null : String(row.taskPriority),
            executor_type: String(row.executorType ?? 'project_robot'),
            agent_id: row.agentId == null ? null : String(row.agentId),
            team_id: row.teamId == null ? null : Number(row.teamId),
            backend_task_id: row.backendTaskId == null ? null : Number(row.backendTaskId),
            automation_run_id: String(row.automationRunId ?? ''),
            executor_owner_user_id:
              row.executorOwnerUserId == null ? null : Number(row.executorOwnerUserId),
            assigner_user_id: Number(row.assignerUserId ?? 0),
            execution_environment: String(row.executionEnvironment ?? ''),
            execution_device_id:
              row.executionDeviceId == null ? null : String(row.executionDeviceId),
            status: String(row.status ?? ''),
            display_state: String(row.displayState ?? 'unknown'),
            observed_state: String(row.observedState ?? 'unconfirmed'),
            sync_state: String(row.syncState ?? 'pending'),
            priority_weight: Number(row.priorityWeight ?? 0),
            queued_at: row.queuedAt == null ? null : String(row.queuedAt),
            started_at: row.startedAt == null ? null : String(row.startedAt),
            completed_at: row.completedAt == null ? null : String(row.completedAt),
            lease_expires_at: row.leaseExpiresAt == null ? null : String(row.leaseExpiresAt),
            heartbeat_at: row.heartbeatAt == null ? null : String(row.heartbeatAt),
            claimed_at: row.claimedAt == null ? null : String(row.claimedAt),
            start_requested_at: row.startRequestedAt == null ? null : String(row.startRequestedAt),
            observed_at: row.observedAt == null ? null : String(row.observedAt),
            cancel_requested_at:
              row.cancelRequestedAt == null ? null : String(row.cancelRequestedAt),
            attempt_no: Number(row.attemptNo ?? 1),
            previous_execution_id:
              row.previousExecutionId == null ? null : Number(row.previousExecutionId),
            execution_scope: String(row.executionScope ?? ''),
            last_event_seq: Number(row.lastEventSeq ?? 0),
            termination_reason: String(row.terminationReason ?? ''),
            retry_attempt: Number(row.retryAttempt ?? 0),
            error_message: row.errorMessage == null ? null : String(row.errorMessage),
            execution_note: row.executionNote == null ? null : String(row.executionNote),
            approval_status: row.approvalStatus == null ? null : String(row.approvalStatus),
            approved_by_user_id: row.approvedByUserId == null ? null : Number(row.approvedByUserId),
            rejected_reason: row.rejectedReason == null ? null : String(row.rejectedReason),
            runtime_device_id: row.runtimeDeviceId == null ? null : String(row.runtimeDeviceId),
            runtime_task_id: row.runtimeTaskId == null ? null : String(row.runtimeTaskId),
            runtime_profile_id: row.runtimeProfileId == null ? null : String(row.runtimeProfileId),
            runtime_source: row.runtimeSource == null ? null : String(row.runtimeSource),
            can_select_runtime: row.canSelectRuntime === true,
            waiting_runtime_reason:
              row.waitingRuntimeReason == null ? null : String(row.waitingRuntimeReason),
            version: Number(row.version ?? 1),
            created_at: String(row.createdAt ?? ''),
            updated_at: String(row.updatedAt ?? ''),
          })),
        }))
    },
    stopExecution(
      projectId: CloudProjectIdInput,
      executionId: number
    ): Promise<{ id: number; status: string }> {
      return client.post(`/v1/cloud-projects/${projectId}/executions/${executionId}/stop`)
    },
    async getLoopItem(
      itemId: string,
      projectId?: CloudProjectId,
      signal?: AbortSignal
    ): Promise<CloudLoopItem> {
      const item = await client.get<CloudLoopItem>(
        `/v1/loop-items/${encodeURIComponent(itemId)}`,
        ...cancellation(signal)
      )
      if (projectId !== undefined && item.cloud_project_id !== projectId) {
        throw new Error('Issue project does not match the request')
      }
      return item
    },
    async getIssueAssignmentReceipts(itemId: string): Promise<IssueAssignmentReceipt[]> {
      const response = await client.get<{ items: IssueAssignmentReceipt[] }>(
        `/v1/loop-items/${encodeURIComponent(itemId)}/assignments`
      )
      return response.items.filter(row => row.target_type === 'human')
    },
    acknowledgeIssueAssignment(
      itemId: string,
      assignmentId: string,
      userId: number
    ): Promise<unknown> {
      // Cloud identity comes from authentication; local adapters use this argument.
      void userId
      return client.post(
        `/v1/loop-items/${encodeURIComponent(itemId)}/assignments/${encodeURIComponent(assignmentId)}/receipt`,
        { kind: 'human_read' }
      )
    },
    async markLoopItemRead(
      itemId: string,
      activitySequence?: number,
      contentRevision?: number
    ): Promise<CloudLoopItem> {
      const { notifications_marked_read: marked, ...item } = await client.post<
        CloudLoopItem & { notifications_marked_read?: number }
      >(`/v1/loop-items/${encodeURIComponent(itemId)}/read`, {
        activity_sequence: activitySequence ?? null,
        content_revision: contentRevision ?? null,
      })
      window.dispatchEvent(
        new CustomEvent('wework-notifications-changed', {
          detail: { issueId: itemId, notificationsMarkedRead: marked },
        })
      )
      return item
    },
    findLoopItemForTask(task: RuntimeTaskAddress): Promise<CloudLoopItem> {
      const query = new URLSearchParams({ device_id: task.deviceId, task_id: task.taskId })
      return client.get(`/v1/runtime-tasks/loop-item?${query.toString()}`)
    },
    findCloudContextForTask(task: RuntimeTaskAddress): Promise<CloudTaskContext> {
      const params = { device_id: task.deviceId, task_id: task.taskId }
      const query = new URLSearchParams(params)
      const response = client.get<CloudTaskContext>(`/v1/runtime-tasks/cloud-context?${query}`, {
        expectedErrorStatuses: [404],
      })
      if (import.meta.env.MODE !== 'e2e' && import.meta.env.VITE_WEWORK_E2E !== 'true')
        return response
      return response.then(context =>
        gateRuntimeResponse('runtime_tasks.cloud_context', params, context)
      )
    },
    getMilestonesCacheScope() {
      return client.getCacheScope?.() ?? client
    },
    listMilestones(projectId: string): Promise<Milestone[]> {
      return client.get(`/v1/cloud-projects/${encodeURIComponent(projectId)}/milestones`, {
        cache: 'no-store',
      })
    },
    createMilestone(projectId: string, input: MilestoneInput): Promise<Milestone> {
      return client.post(`/v1/cloud-projects/${encodeURIComponent(projectId)}/milestones`, input)
    },
    updateMilestone(
      projectId: string,
      id: string,
      input: MilestoneInput & { version: number }
    ): Promise<Milestone> {
      return client.patch(
        `/v1/cloud-projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(id)}`,
        input
      )
    },
    deleteMilestone(projectId: string, id: string, version: number): Promise<void> {
      return client.delete(
        `/v1/cloud-projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(id)}`,
        { version }
      )
    },
    createLoopItem(
      projectId: CloudProjectIdInput,
      data: {
        request_id?: string
        title: string
        milestone_id?: string | null
        description?: string
        status?: CloudLoopItem['status']
        priority?: CloudLoopItem['priority']
        start_at?: string
        due_at?: string
        parent_id?: string | null
        tags?: string[]
        local_project_id?: number | null
        local_project_name?: string | null
        automation_rule_id?: string | null
        assignment_pending?: boolean
        assignee_user_id?: number | null
        assignee_group_id?: string | null
        assignee_agent_id?: string | null
        notify_assignee?: boolean
        personal_task?: boolean
      },
      signal?: AbortSignal
    ): Promise<CloudLoopItem> {
      return client.post(
        '/v1/loop-items',
        { project_id: String(projectId), issue: data },
        ...cancellation(signal)
      )
    },
    updateLoopItem(
      itemId: string,
      data: Partial<
        Pick<
          CloudLoopItem,
          | 'title'
          | 'description'
          | 'status'
          | 'priority'
          | 'parent_id'
          | 'assignee_user_id'
          | 'assignee_agent_id'
          | 'assignee_team_id'
          | 'start_at'
          | 'due_at'
          | 'tags'
          | 'security_level'
          | 'milestone_id'
        >
      > & {
        version: number
        automation_rule_id?: string | null
        notify_assignee?: boolean
        redeliver?: boolean
        position?: { beforeItemId: string | null }
      },
      signal?: AbortSignal
    ): Promise<CloudLoopItem> {
      return client.patch(
        `/v1/loop-items/${encodeURIComponent(itemId)}`,
        data,
        ...cancellation(signal)
      )
    },
    assignLoopItem(
      projectId: CloudProjectIdInput,
      itemId: string,
      data: {
        version: number
        assigneeType: 'user' | 'agent' | 'team' | 'group'
        assigneeId: string
        runnerSelection?: RunnerSelection
        notifyAssignee?: boolean
        position?: { beforeItemId: string | null }
      }
    ): Promise<CloudLoopItem> {
      return client.post(
        `/v1/cloud-projects/${projectId}/loop-items/${encodeURIComponent(itemId)}/assign`,
        data
      )
    },
    approveLoopItemRun(
      projectId: CloudProjectIdInput,
      itemId: string,
      version: number
    ): Promise<CloudLoopItem> {
      return client.post(
        `/v1/cloud-projects/${projectId}/loop-items/${encodeURIComponent(itemId)}/approve`,
        { version }
      )
    },
    rejectLoopItemRun(
      projectId: CloudProjectIdInput,
      itemId: string,
      version: number,
      reason?: string
    ): Promise<CloudLoopItem> {
      return client.post(
        `/v1/cloud-projects/${projectId}/loop-items/${encodeURIComponent(itemId)}/reject`,
        { version, reason: reason ?? null }
      )
    },
    archiveLoopItem(itemId: string): Promise<void> {
      return client.delete(`/v1/loop-items/${encodeURIComponent(itemId)}`)
    },
    listArchivedLoopItems(
      projectId: CloudProjectIdInput,
      options: { cursor?: string | null; limit?: number } = {}
    ): Promise<{ items: CloudLoopItem[]; next_cursor: string | null }> {
      const query = new URLSearchParams({ limit: String(options.limit ?? 50) })
      if (options.cursor) query.set('cursor', options.cursor)
      return client.get(`/v1/cloud-projects/${projectId}/archived-loop-items?${query.toString()}`)
    },
    restoreLoopItem(itemId: string): Promise<{ items: CloudLoopItem[] }> {
      return client.post(`/v1/loop-items/${encodeURIComponent(itemId)}/restore`, {})
    },
    reorderLoopItems(
      projectId: CloudProjectIdInput,
      data: {
        parent_id: string | null
        status: string | null
        item_ids: string[]
      }
    ): Promise<{ items: CloudLoopItem[] }> {
      return client.post(`/v1/cloud-projects/${projectId}/loop-items/reorder`, data)
    },
    listLoopItemAttachments(itemId: string): Promise<CloudLoopItemAttachment[]> {
      return client.get(`/v1/loop-items/${encodeURIComponent(itemId)}/attachments`)
    },
    listProjectTaskAttachments(
      projectId: CloudProjectIdInput
    ): Promise<{ items: ProjectTaskAttachment[] }> {
      return client.get(`/v1/cloud-projects/${projectId}/task-attachments`)
    },
    importLoopItemAttachments(
      itemId: string,
      attachments: Attachment[]
    ): Promise<CloudLoopItemAttachment[]> {
      return client.post(
        `/v1/loop-items/${encodeURIComponent(itemId)}/attachments/import-contexts`,
        {
          context_ids: attachments
            .filter(attachment => attachment.id > 0)
            .map(attachment => attachment.id),
        }
      )
    },
    addLoopItemAttachment(itemId: string, file: File): Promise<CloudLoopItemAttachment> {
      const form = new FormData()
      form.set('file', file, file.name)
      return client.post(`/v1/loop-items/${encodeURIComponent(itemId)}/attachments`, form)
    },
    accessLoopItemAttachment(
      attachmentId: string,
      _context?: IssueAttachmentContext
    ): Promise<{ url: string; expires_in_seconds: number }> {
      void _context
      return client.get(`/v1/loop-item-attachments/${attachmentId}/access`)
    },
    readLoopItemAttachment(attachmentId: string, _context?: IssueAttachmentContext): Promise<Blob> {
      void _context
      return client.getBlob(`/v1/loop-item-attachments/${attachmentId}/content`)
    },
    async downloadLoopItemAttachment(
      attachmentId: string,
      filename: string,
      _context?: IssueAttachmentContext
    ): Promise<void> {
      void _context
      const content = await client.getBlob(`/v1/loop-item-attachments/${attachmentId}/content`)
      await saveBlobToDownloads(content, filename)
    },
    deleteLoopItemAttachment(
      attachmentId: string,
      _context?: IssueAttachmentContext
    ): Promise<void> {
      void _context
      return client.delete(`/v1/loop-item-attachments/${attachmentId}`)
    },
    listTaskBindings(itemId: string): Promise<LoopItemTaskBinding[]> {
      return client.get(`/v1/loop-items/${encodeURIComponent(itemId)}/tasks`)
    },
    listLoopItemCollaborators(itemId: string): Promise<CloudLoopItemCollaborator[]> {
      return client.get(`/v1/loop-items/${encodeURIComponent(itemId)}/collaborators`)
    },
    addLoopItemCollaborator(itemId: string, userId: number): Promise<CloudLoopItemCollaborator> {
      return client.post(`/v1/loop-items/${encodeURIComponent(itemId)}/collaborators`, {
        user_id: userId,
      })
    },
    removeLoopItemCollaborator(itemId: string, userId: number): Promise<void> {
      return client.delete(`/v1/loop-items/${encodeURIComponent(itemId)}/collaborators/${userId}`)
    },
    trackProjectTask(
      projectId: CloudProjectIdInput,
      task: RuntimeTaskAddress,
      taskTitle: string,
      description: string
    ): Promise<{ item: CloudLoopItem }> {
      return trackProjectTaskOnce(projectId, task, async () => {
        const trackingKey = projectTaskTrackingKey(projectId, task)
        try {
          const existing = await api.findCloudContextForTask(task)
          if (existing.loop_item_id && String(existing.project.id) === String(projectId)) {
            pendingTrackedItems.delete(trackingKey)
            return { item: await api.getLoopItem(existing.loop_item_id) }
          }
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error
        }

        const item =
          pendingTrackedItems.get(trackingKey) ??
          (await api.createLoopItem(projectId, {
            title: taskTitle,
            description,
            status: String(projectId) === DEFAULT_WORK_ITEM_PROJECT_ID ? 'inbox' : 'pending',
          }))
        pendingTrackedItems.set(trackingKey, item)
        await api.bindTask(item.id, task, taskTitle)
        pendingTrackedItems.delete(trackingKey)
        return { item }
      })
    },
    async unbindCloudContext(
      task: RuntimeTaskAddress,
      issue?: { projectId: string; itemId: string }
    ): Promise<string | null | void> {
      const scope = client.getCacheScope?.()
      const signal = AbortSignal.timeout(45_000)
      if (!issue) return client.delete<void>('/v1/runtime-tasks/cloud-context', task, { signal })
      type Receipt = { current: { cloud_project_id: string } | null }
      let receipt: Receipt
      try {
        receipt = await client.delete<Receipt>(
          `/v1/loop-items/${encodeURIComponent(issue.itemId)}/tasks`,
          { ...task, expectedProjectId: issue.projectId },
          { signal }
        )
      } catch (error) {
        if (!signal.aborted || scope !== client.getCacheScope?.()) throw error
        // A timeout can lose the committed receipt. Only confirmed absence permits resumption.
        const query = new URLSearchParams({ device_id: task.deviceId, task_id: task.taskId })
        const selection = await client
          .get<Receipt>(`/v1/runtime-tasks/cloud-selection?${query}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(5_000),
          })
          .catch(cause => {
            throw new DOMException(String(cause), 'TimeoutError')
          })
        if (selection?.current === null) return null
        throw error
      }
      if (receipt?.current === null) return null
      const projectId = receipt?.current?.cloud_project_id
      if (typeof projectId !== 'string' || !projectId)
        throw new Error('Missing cloud unlink receipt')
      return projectId
    },
    listCloudProjectMembers(projectId: CloudProjectIdInput): Promise<CloudProjectMember[]> {
      return client.get(`/v1/cloud-projects/${projectId}/members`)
    },
    addCloudProjectMember(
      projectId: CloudProjectIdInput,
      userId: number,
      role: Exclude<CloudProjectMember['role'], 'Owner'> = 'Developer'
    ): Promise<CloudProjectMember> {
      return client.post(`/v1/cloud-projects/${projectId}/members`, {
        user_id: userId,
        role,
      })
    },
    updateCloudProjectMember(
      projectId: CloudProjectIdInput,
      userId: number,
      values: {
        role?: Exclude<CloudProjectMember['role'], 'Owner'>
        capability_description?: string
      }
    ): Promise<CloudProjectMember> {
      return client.patch(`/v1/cloud-projects/${projectId}/members/${userId}`, values)
    },
    removeCloudProjectMember(projectId: CloudProjectIdInput, userId: number): Promise<void> {
      return client.delete(`/v1/cloud-projects/${projectId}/members/${userId}`)
    },
    searchCloudProjectUsers(
      query: string
    ): Promise<{ users: CloudUserSearchItem[]; total: number }> {
      return client.get(`/users/search?q=${encodeURIComponent(query)}&limit=20`)
    },
    listCloudFiles(projectId: CloudProjectIdInput): Promise<{ items: CloudProjectFile[] }> {
      return client.get(`/v1/cloud-projects/${projectId}/files`)
    },
    listProjectDeliveryFiles(
      projectId: CloudProjectIdInput
    ): Promise<{ items: ProjectDeliveryFile[] }> {
      return client.get(`/v1/cloud-projects/${projectId}/delivery-files`)
    },
    createCloudFolder(projectId: CloudProjectIdInput, path: string): Promise<CloudProjectFile> {
      return client.post(`/v1/cloud-projects/${projectId}/folders`, { path })
    },
    uploadCloudFile(
      projectId: CloudProjectIdInput,
      file: File,
      path = file.name
    ): Promise<CloudProjectFile> {
      const form = new FormData()
      form.set('file', file, file.name)
      form.set('path', path)
      return client.post(`/v1/cloud-projects/${projectId}/files`, form)
    },
    accessCloudFile(fileId: string): Promise<{ url: string; expires_in_seconds: number }> {
      return client.get(`/v1/cloud-projects/files/${fileId}/access`)
    },
    readCloudFile(fileId: string): Promise<Blob> {
      return client.getBlob(`/v1/cloud-projects/files/${fileId}/content`)
    },
    accessDeliveryFile(assetId: string): Promise<{ url: string; expires_in_seconds: number }> {
      return client.get(`/v1/delivery-assets/${encodeURIComponent(assetId)}/access`)
    },
    readDeliveryFile(assetId: string): Promise<Blob> {
      return client.getBlob(`/v1/delivery-assets/${encodeURIComponent(assetId)}/content`)
    },
    moveCloudFile(fileId: string, path: string, version: number): Promise<CloudProjectFile> {
      return client.patch(`/v1/cloud-projects/files/${fileId}`, { path, version })
    },
    deleteCloudFile(fileId: string, recursive = false): Promise<void> {
      return client.delete(
        `/v1/cloud-projects/files/${fileId}${recursive ? '?recursive=true' : ''}`
      )
    },
    createDelivery(itemId: string, data: DeliveryCreateInput): Promise<Delivery> {
      return client.post(`/v1/loop-items/${encodeURIComponent(itemId)}/deliveries`, data)
    },
    updateDelivery(
      deliveryId: string,
      input: import('@wegent/collaboration').WorkspaceDeliveryUpdate
    ): Promise<DeliveryDetail> {
      return client.patch(
        `/v1/deliveries/${encodeURIComponent(deliveryId)}`,
        deliveryUpdateForm(input)
      )
    },
    addAsset(deliveryId: string, file: File, relativePath: string): Promise<DeliveryAsset> {
      const form = new FormData()
      form.set('file', file, file.name)
      form.set('relative_path', relativePath)
      return client.post(`/v1/deliveries/${deliveryId}/assets`, form)
    },
    finalizeDelivery(
      deliveryId: string,
      data: DeliveryFinalizeInput = { fulfillments: [] }
    ): Promise<Delivery> {
      return client.post(`/v1/deliveries/${deliveryId}/finalize`, data)
    },
    discardDraft(deliveryId: string): Promise<void> {
      return client.delete(`/v1/deliveries/${deliveryId}`)
    },
    listDeliveries(itemId: string): Promise<{ items: Delivery[] }> {
      return client.get(`/v1/loop-items/${encodeURIComponent(itemId)}/deliveries`)
    },
    getDelivery(deliveryId: string): Promise<DeliveryDetail> {
      return client.get(`/v1/deliveries/${deliveryId}`)
    },
  }
  return api
}
