import {
  STAND_IN_EVENT_PROPERTY_KEYS,
  STAND_IN_EVENT_VALUE_CONSTRAINTS,
  type StandInGeneratedEventMap,
} from './generated/standInEvents'
import {
  PLUGIN_EVENT_PROPERTY_KEYS,
  PLUGIN_EVENT_VALUE_CONSTRAINTS,
  type PluginGeneratedEventMap,
} from './generated/pluginEvents'
import { KNOWN_AI_PROVIDERS, type KnownAiProvider } from './modelCatalog'
import {
  SMART_APP_EVENT_PROPERTY_KEYS,
  SMART_APP_EVENT_VALUE_CONSTRAINTS,
  type SmartAppGeneratedEventMap,
} from './generated/smartAppEvents'

import { CHAT_ERROR_TYPES, type ChatErrorType } from '@wegent/chat-core/chat-error'

export const EXECUTION_TARGETS = ['local', 'cloud', 'remote', 'unknown'] as const
export type ExecutionTarget = (typeof EXECUTION_TARGETS)[number]
export type TelemetryResult = 'success' | 'cancelled' | 'failure'
export type TelemetryFailureReason = 'network_error' | 'model_error' | 'runtime_error' | 'unknown'
export type TelemetryDataSource = 'local' | 'cloud' | 'unknown'

const CONVERSATION_ENTRY_POINTS = [
  'composer',
  'temporary_chat',
  'project_task',
  'project_chat',
  'board_comment',
  'board_task',
  'issue_dispatch',
  'project_automation',
] as const

export interface ConversationLaunchProperties {
  entry_point: (typeof CONVERSATION_ENTRY_POINTS)[number]
  launch_id: string
  execution_target: ExecutionTarget
  mode: 'default' | 'plan' | 'goal'
  surface: 'main' | 'non_main'
  has_attachments: boolean
}

const CONVERSATION_LAUNCH_FAILURE_STAGES = [
  'device_unavailable',
  'device_incompatible',
  'workspace',
  'model',
  'model_cancelled',
  'binding',
  'attachments',
  'dispatch',
  'rejected',
] as const
export type ConversationLaunchFailureStage = (typeof CONVERSATION_LAUNCH_FAILURE_STAGES)[number]

const DELIVERY_FAILURE_STAGES = ['bind', 'draft', 'assets', 'finalize'] as const
export type DeliveryFailureStage = (typeof DELIVERY_FAILURE_STAGES)[number]

interface DeliveryAttemptProperties {
  delivery_attempt_id: string
  asset_count: '0' | '1' | '2-5' | '6+'
  includes_chat: boolean
}

const COLLABORATION_ACTIONS = [
  'workspace_create',
  'project_create',
  'issue_create',
  'issue_update',
  'issue_share',
  'task_share_project',
  'task_share_invited',
  'task_share_private',
  'task_share_read_attachments',
  'assign_human',
  'assign_agent',
  'assign_group',
  'member_add',
  'collaborator_add',
  'group_create',
  'group_update',
  'group_add',
  'project_message',
  'issue_comment',
  'issue_reply',
] as const
const COLLABORATION_FUNNEL_STEPS = [
  'entry_visible',
  'assignment_visible',
  'project_started',
  'template_selected',
  'project_validation_failed',
  'project_setup_failed',
  'project_configured',
  'template_configured',
  'routing_enabled',
  'routing_disabled',
  'handoff_requested',
  'handoff_failed',
  'handoff_unconfirmed',
  'handoff_succeeded',
  'peer_issue_opened',
  'peer_comment_succeeded',
  'peer_status_succeeded',
  'peer_completed',
] as const
const COLLABORATION_VIEWS = [
  'home',
  'projects',
  'workspace',
  'members',
  'groups',
  'project',
  'board',
  'issue',
  'issues',
  'issue_create',
  'issue_login',
  'task_share',
  'task_share_login',
  'resources',
  'settings',
] as const

export interface AnalyticsEventMap
  extends SmartAppGeneratedEventMap, PluginGeneratedEventMap, StandInGeneratedEventMap {
  $ai_trace: {
    $ai_trace_id: string
    $ai_trace_phase: 'start' | 'end'
    execution_target: ExecutionTarget
    duration_ms?: number
    result?: TelemetryResult
    failure_reason?: TelemetryFailureReason
  }
  $ai_generation: {
    $ai_generation_id: string
    $ai_trace_id: string
    $ai_parent_id: string
    $ai_model: string
    $ai_provider: KnownAiProvider
    $ai_input_tokens?: number
    $ai_output_tokens?: number
    $ai_total_tokens?: number
    $ai_latency: number
    $ai_cost?: number
    $ai_time_to_first_token?: number
    error_type?: ChatErrorType
    $ai_response_body_size?: number
    result: 'success' | 'failure' | 'cancelled'
  }
  app_started: {
    surface: 'main' | 'popout' | 'workspace'
  }
  app_startup_attempted: {
    startup_id: string
  }
  app_startup_succeeded: {
    duration_ms: number
    startup_id: string
  }
  app_startup_failed: {
    duration_ms: number
    failure_stage:
      | 'core_plugin'
      | 'desktop_runtime'
      | 'renderer_initialize'
      | 'renderer_load'
      | 'unknown'
    startup_id: string
  }
  project_opened: {
    source: 'local' | 'cloud' | 'unknown'
  }
  conversation_submit_requested: ConversationLaunchProperties
  conversation_launch_requested: ConversationLaunchProperties
  conversation_launch_failed: ConversationLaunchProperties & {
    failure_stage: ConversationLaunchFailureStage
  }
  conversation_created: ConversationLaunchProperties
  conversation_first_turn_settled: Pick<ConversationLaunchProperties, 'launch_id'> & {
    result: TelemetryResult
  }
  invited_issue_detail_viewed: Record<string, never>
  delivery_entry_shown: Record<string, never>
  delivery_dialog_opened: Record<string, never>
  delivery_submit_requested: DeliveryAttemptProperties
  task_started: {
    execution_target: ExecutionTarget
  }
  first_response_completed: {
    duration_ms: number
    execution_target: ExecutionTarget
    result: TelemetryResult
  }
  task_completed: {
    duration_ms: number
    execution_target: ExecutionTarget
    failure_reason?: TelemetryFailureReason
    result: TelemetryResult
  }
  telemetry_preference_changed: {
    enabled: true
  }
  collaboration_view_opened: {
    view: (typeof COLLABORATION_VIEWS)[number]
    source: TelemetryDataSource
  }
  collaboration_funnel: {
    step: (typeof COLLABORATION_FUNNEL_STEPS)[number]
    source: TelemetryDataSource
  }
  collaboration_action: {
    action: (typeof COLLABORATION_ACTIONS)[number]
    source: TelemetryDataSource
    stage: 'requested' | 'succeeded' | 'failed'
  }
  board_view_opened: {
    source: TelemetryDataSource
    view: 'board' | 'table' | 'files' | 'automation' | 'manage'
  }
  board_item_created: {
    has_parent: boolean
    source: TelemetryDataSource
  }
  board_item_moved: {
    group_by: 'status' | 'priority' | 'assignee' | 'tag'
    reordered: boolean
    source: TelemetryDataSource
  }
  feature_opened: {
    feature:
      | 'workbench'
      | 'project_space'
      | 'collaboration'
      | 'plugins'
      | 'plugin_management'
      | 'plugin_create'
      | 'cloud_work'
      | 'sites'
      | 'automations'
      | 'apps'
      | 'settings'
      | 'login'
      | 'popout'
      | 'unknown'
  }
  project_created: {
    kind: 'standard' | 'git'
  }
  project_removed: {
    source: TelemetryDataSource
  }
  automation_action_completed: {
    action: 'create' | 'update' | 'enable' | 'disable' | 'run' | 'delete'
  }
  feedback_submitted: {
    attachment_count: '0' | '1' | '2-5' | '6+'
  }
  appshot_received: {
    attachment_count: '1' | '2-5' | '6+'
  }
  browser_navigation_completed: {
    runtime: 'embedded' | 'fallback'
  }
  browser_download_completed: {
    result: 'success' | 'failure' | 'cancelled'
  }
  cloud_connection_changed: {
    connected: boolean
  }
  delivery_completed: DeliveryAttemptProperties & { delivery_correlation_id?: string }
  delivery_detail_viewed: { delivery_correlation_id: string }
  delivery_content_copied: { delivery_correlation_id: string; output_kind: 'code_block' | 'table' }
  app_update_install_started: Record<string, never>
  authentication_completed: {
    method: 'password' | 'oidc' | 'admin_setup'
    result: 'success' | 'failure'
  }
  quick_phrase_used: {
    mode: 'normal' | 'plan' | 'goal'
  }
  operation_failed: {
    delivery_attempt_id?: string
    failure_stage?: DeliveryFailureStage
    operation:
      | 'board_item_move'
      | 'plugin_install'
      | 'plugin_uninstall'
      | 'plugin_toggle'
      | 'plugin_auto_update'
      | 'automation_save'
      | 'automation_toggle'
      | 'automation_run'
      | 'automation_delete'
      | 'cloud_connect'
      | 'delivery'
      | 'feedback'
      | 'skill_action'
      | 'mcp_action'
      | 'site_action'
      | 'project_space_file_action'
      | 'table_action'
      | 'project_space_action'
      | 'hook_action'
      | 'git_action'
      | 'worktree_archive_cleanup'
      | 'model_action'
      | 'plugin_action'
      | 'board_item_action'
      | 'task_binding_action'
      | 'task_workspace_file_action'
      | 'quick_phrase_action'
      | 'cloud_device_action'
      | 'archived_conversation_action'
      | 'attachment_action'
      | 'workspace_file_action'
      | 'conversation_archive'
  }
  feature_action_completed: {
    action:
      | 'install'
      | 'upload'
      | 'create'
      | 'enable'
      | 'disable'
      | 'uninstall'
      | 'configure'
      | 'publish'
      | 'delete'
      | 'open'
      | 'preview'
      | 'download'
      | 'move'
      | 'update'
      | 'edit'
      | 'rename'
      | 'save_grouping'
      | 'member_invite'
      | 'member_role_change'
      | 'member_remove'
      | 'test'
      | 'commit'
      | 'push'
      | 'commit_push'
      | 'checkout'
      | 'branch_create'
      | 'bind'
      | 'unbind'
      | 'restore'
      | 'archive'
    domain:
      | 'skill'
      | 'mcp'
      | 'site'
      | 'project_space_file'
      | 'table_record'
      | 'table_field'
      | 'project_space'
      | 'hook'
      | 'git'
      | 'model'
      | 'plugin'
      | 'board_item'
      | 'task_binding'
      | 'task_workspace_file'
      | 'quick_phrase'
      | 'cloud_device'
      | 'archived_conversation'
      | 'attachment'
      | 'workspace_file'
      | 'conversation'
  }
  workspace_panel_added: {
    panel: 'review' | 'terminal' | 'browser' | 'chat' | 'files' | 'desktop' | 'other'
  }
  ai_output_action_completed: {
    action: 'copy' | 'open_file' | 'run' | 'apply' | 'expand' | 'accept' | 'reject'
    source: 'chat' | 'workbench' | 'board'
    output_kind?: 'assistant_message' | 'code_block' | 'table'
  }
  generation_regenerated: {
    execution_target: ExecutionTarget
    turn_count?: number
  }
  task_interrupted: {
    execution_target: ExecutionTarget
    after_first_response: boolean
    duration_ms?: number
  }
  task_retried: {
    execution_target: ExecutionTarget
    since_last_ms: number
    previous_result?: TelemetryResult
  }
  setting_changed: {
    setting:
      | 'appearance_mode'
      | 'accent_color'
      | 'font_size'
      | 'default_model'
      | 'context_window'
      | 'runtime'
      | 'other'
    value?: string
  }
  navigation_link_opened: {
    entry: 'native' | 'in_app'
    destination:
      | 'assistant'
      | 'boards'
      | 'personal-issue'
      | 'board'
      | 'task'
      | 'interaction'
      | 'app'
      | 'smart-app'
  }
  failed_message_retry_requested: { surface: 'workbench' | 'side_chat' }
  workspace_panel_removed: {
    source: 'close_action' | 'mcp_unregister'
    file_view?: 'tree' | 'document'
    panel: 'review' | 'terminal' | 'browser' | 'chat' | 'files' | 'desktop' | 'other'
  }
}

export type AnalyticsEventName = keyof AnalyticsEventMap

const LAUNCH_KEYS = [
  'entry_point',
  'execution_target',
  'launch_id',
  'mode',
  'surface',
  'has_attachments',
] as const

const DELIVERY_ATTEMPT_KEYS = ['delivery_attempt_id', 'asset_count', 'includes_chat'] as const

export const ANALYTICS_EVENT_PROPERTY_KEYS: {
  [EventName in AnalyticsEventName]: ReadonlyArray<keyof AnalyticsEventMap[EventName]>
} = {
  $ai_trace: [
    '$ai_trace_id',
    '$ai_trace_phase',
    'execution_target',
    'duration_ms',
    'result',
    'failure_reason',
  ],
  $ai_generation: [
    '$ai_generation_id',
    '$ai_trace_id',
    '$ai_parent_id',
    '$ai_model',
    '$ai_provider',
    '$ai_input_tokens',
    '$ai_output_tokens',
    '$ai_total_tokens',
    '$ai_latency',
    '$ai_cost',
    '$ai_time_to_first_token',
    '$ai_response_body_size',
    'error_type',
    'result',
  ],
  app_started: ['surface'],
  app_startup_attempted: ['startup_id'],
  app_startup_succeeded: ['duration_ms', 'startup_id'],
  app_startup_failed: ['duration_ms', 'failure_stage', 'startup_id'],
  project_opened: ['source'],
  conversation_submit_requested: LAUNCH_KEYS,
  conversation_launch_requested: LAUNCH_KEYS,
  conversation_launch_failed: [...LAUNCH_KEYS, 'failure_stage'],
  conversation_created: LAUNCH_KEYS,
  conversation_first_turn_settled: ['launch_id', 'result'],
  invited_issue_detail_viewed: [],
  delivery_entry_shown: [],
  delivery_dialog_opened: [],
  delivery_submit_requested: DELIVERY_ATTEMPT_KEYS,
  task_started: ['execution_target'],
  first_response_completed: ['duration_ms', 'execution_target', 'result'],
  task_completed: ['duration_ms', 'execution_target', 'failure_reason', 'result'],
  telemetry_preference_changed: ['enabled'],
  collaboration_view_opened: ['view', 'source'],
  collaboration_funnel: ['step', 'source'],
  collaboration_action: ['action', 'source', 'stage'],
  board_view_opened: ['source', 'view'],
  board_item_created: ['has_parent', 'source'],
  board_item_moved: ['group_by', 'reordered', 'source'],
  feature_opened: ['feature'],
  project_created: ['kind'],
  project_removed: ['source'],
  automation_action_completed: ['action'],
  feedback_submitted: ['attachment_count'],
  appshot_received: ['attachment_count'],
  browser_navigation_completed: ['runtime'],
  browser_download_completed: ['result'],
  cloud_connection_changed: ['connected'],
  delivery_completed: [...DELIVERY_ATTEMPT_KEYS, 'delivery_correlation_id'],
  delivery_detail_viewed: ['delivery_correlation_id'],
  delivery_content_copied: ['delivery_correlation_id', 'output_kind'],
  app_update_install_started: [],
  authentication_completed: ['method', 'result'],
  quick_phrase_used: ['mode'],
  operation_failed: ['operation', 'failure_stage', 'delivery_attempt_id'],
  feature_action_completed: ['action', 'domain'],
  workspace_panel_added: ['panel'],
  ai_output_action_completed: ['action', 'source', 'output_kind'],
  generation_regenerated: ['execution_target', 'turn_count'],
  task_interrupted: ['execution_target', 'after_first_response', 'duration_ms'],
  task_retried: ['execution_target', 'since_last_ms', 'previous_result'],
  setting_changed: ['setting', 'value'],
  navigation_link_opened: ['entry', 'destination'],
  failed_message_retry_requested: ['surface'],
  workspace_panel_removed: ['panel', 'source', 'file_view'],
  ...SMART_APP_EVENT_PROPERTY_KEYS,
  ...PLUGIN_EVENT_PROPERTY_KEYS,
  ...STAND_IN_EVENT_PROPERTY_KEYS,
}

type PropertyValueConstraint<Property> =
  | ReadonlyArray<Property>
  | {
      enum?: ReadonlyArray<Property>
      maxLength?: number
      pattern?: RegExp
      min?: number
      max?: number
    }

const SAFE_LABEL_PATTERN = /^[A-Za-z0-9._+-]+$/

// telemetryTraceId() hashes produce `t-<base36>`; requiring that prefix at the
// boundary means an un-hashed raw task id can never be transmitted as a trace
// correlation property.
const TELEMETRY_TRACE_ID_PATTERN = /^t-[a-z0-9]+$/
// crypto.randomUUID() values are lowercase UUID v4.
const TELEMETRY_GENERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const LAUNCH_CONSTRAINTS = {
  entry_point: CONVERSATION_ENTRY_POINTS,
  launch_id: { maxLength: 36, pattern: TELEMETRY_GENERATION_ID_PATTERN },
  execution_target: EXECUTION_TARGETS,
  mode: ['default', 'plan', 'goal'],
  surface: ['main', 'non_main'],
  has_attachments: [true, false],
} as const

const TELEMETRY_UUID_V4_CONSTRAINT = {
  maxLength: 36,
  pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
}

const DELIVERY_ATTEMPT_CONSTRAINTS = {
  delivery_attempt_id: TELEMETRY_UUID_V4_CONSTRAINT,
  asset_count: ['0', '1', '2-5', '6+'],
  includes_chat: [true, false],
} as const

export const ANALYTICS_EVENT_VALUE_CONSTRAINTS: {
  [EventName in AnalyticsEventName]?: {
    [Property in keyof AnalyticsEventMap[EventName]]?: PropertyValueConstraint<
      AnalyticsEventMap[EventName][Property]
    >
  }
} = {
  $ai_trace: {
    $ai_trace_id: { maxLength: 128, pattern: TELEMETRY_TRACE_ID_PATTERN },
    $ai_trace_phase: ['start', 'end'],
    execution_target: EXECUTION_TARGETS,
    result: ['success', 'cancelled', 'failure'],
    failure_reason: ['network_error', 'model_error', 'runtime_error', 'unknown'],
  },
  $ai_generation: {
    $ai_generation_id: { maxLength: 128, pattern: TELEMETRY_GENERATION_ID_PATTERN },
    $ai_trace_id: { maxLength: 128, pattern: TELEMETRY_TRACE_ID_PATTERN },
    $ai_parent_id: { maxLength: 128, pattern: TELEMETRY_TRACE_ID_PATTERN },
    $ai_model: { maxLength: 128, pattern: SAFE_LABEL_PATTERN },
    $ai_provider: KNOWN_AI_PROVIDERS,
    error_type: CHAT_ERROR_TYPES,
    result: ['success', 'failure', 'cancelled'],
  },
  app_started: { surface: ['main', 'popout', 'workspace'] },
  app_startup_attempted: {
    startup_id: { maxLength: 36, pattern: TELEMETRY_GENERATION_ID_PATTERN },
  },
  app_startup_succeeded: {
    startup_id: { maxLength: 36, pattern: TELEMETRY_GENERATION_ID_PATTERN },
  },
  app_startup_failed: {
    failure_stage: [
      'core_plugin',
      'desktop_runtime',
      'renderer_initialize',
      'renderer_load',
      'unknown',
    ],
    startup_id: { maxLength: 36, pattern: TELEMETRY_GENERATION_ID_PATTERN },
  },
  project_opened: { source: ['local', 'cloud', 'unknown'] },
  conversation_submit_requested: LAUNCH_CONSTRAINTS,
  conversation_launch_requested: LAUNCH_CONSTRAINTS,
  conversation_launch_failed: {
    ...LAUNCH_CONSTRAINTS,
    failure_stage: CONVERSATION_LAUNCH_FAILURE_STAGES,
  },
  conversation_created: LAUNCH_CONSTRAINTS,
  conversation_first_turn_settled: {
    launch_id: LAUNCH_CONSTRAINTS.launch_id,
    result: ['success', 'failure', 'cancelled'],
  },
  delivery_submit_requested: DELIVERY_ATTEMPT_CONSTRAINTS,
  task_started: { execution_target: EXECUTION_TARGETS },
  first_response_completed: {
    execution_target: EXECUTION_TARGETS,
    result: ['success', 'cancelled', 'failure'],
  },
  task_completed: {
    execution_target: EXECUTION_TARGETS,
    failure_reason: ['network_error', 'model_error', 'runtime_error', 'unknown'],
    result: ['success', 'cancelled', 'failure'],
  },
  telemetry_preference_changed: { enabled: [true] },
  collaboration_view_opened: { view: COLLABORATION_VIEWS, source: ['local', 'cloud', 'unknown'] },
  collaboration_funnel: {
    step: COLLABORATION_FUNNEL_STEPS,
    source: ['local', 'cloud', 'unknown'],
  },
  collaboration_action: {
    action: COLLABORATION_ACTIONS,
    source: ['local', 'cloud', 'unknown'],
    stage: ['requested', 'succeeded', 'failed'],
  },
  board_view_opened: {
    source: ['local', 'cloud', 'unknown'],
    view: ['board', 'table', 'files', 'automation', 'manage'],
  },
  board_item_created: {
    has_parent: [true, false],
    source: ['local', 'cloud', 'unknown'],
  },
  board_item_moved: {
    group_by: ['status', 'priority', 'assignee', 'tag'],
    reordered: [true, false],
    source: ['local', 'cloud', 'unknown'],
  },
  feature_opened: {
    feature: [
      'workbench',
      'project_space',
      'collaboration',
      'plugins',
      'plugin_management',
      'plugin_create',
      'cloud_work',
      'sites',
      'automations',
      'apps',
      'settings',
      'login',
      'popout',
      'unknown',
    ],
  },
  project_created: { kind: ['standard', 'git'] },
  project_removed: { source: ['local', 'cloud', 'unknown'] },
  automation_action_completed: {
    action: ['create', 'update', 'enable', 'disable', 'run', 'delete'],
  },
  feedback_submitted: { attachment_count: ['0', '1', '2-5', '6+'] },
  appshot_received: { attachment_count: ['1', '2-5', '6+'] },
  browser_navigation_completed: { runtime: ['embedded', 'fallback'] },
  browser_download_completed: { result: ['success', 'failure', 'cancelled'] },
  cloud_connection_changed: { connected: [true, false] },
  delivery_completed: {
    ...DELIVERY_ATTEMPT_CONSTRAINTS,
    delivery_correlation_id: TELEMETRY_UUID_V4_CONSTRAINT,
  },
  delivery_detail_viewed: { delivery_correlation_id: TELEMETRY_UUID_V4_CONSTRAINT },
  delivery_content_copied: {
    delivery_correlation_id: TELEMETRY_UUID_V4_CONSTRAINT,
    output_kind: ['code_block', 'table'],
  },
  authentication_completed: {
    method: ['password', 'oidc', 'admin_setup'],
    result: ['success', 'failure'],
  },
  quick_phrase_used: { mode: ['normal', 'plan', 'goal'] },
  operation_failed: {
    delivery_attempt_id: TELEMETRY_UUID_V4_CONSTRAINT,
    failure_stage: DELIVERY_FAILURE_STAGES,
    operation: [
      'board_item_move',
      'plugin_install',
      'plugin_uninstall',
      'plugin_toggle',
      'plugin_auto_update',
      'automation_save',
      'automation_toggle',
      'automation_run',
      'automation_delete',
      'cloud_connect',
      'delivery',
      'feedback',
      'skill_action',
      'mcp_action',
      'site_action',
      'project_space_file_action',
      'table_action',
      'project_space_action',
      'hook_action',
      'git_action',
      'worktree_archive_cleanup',
      'model_action',
      'plugin_action',
      'board_item_action',
      'task_binding_action',
      'task_workspace_file_action',
      'quick_phrase_action',
      'cloud_device_action',
      'archived_conversation_action',
      'attachment_action',
      'workspace_file_action',
      'conversation_archive',
    ],
  },
  feature_action_completed: {
    action: [
      'install',
      'upload',
      'create',
      'enable',
      'disable',
      'uninstall',
      'configure',
      'publish',
      'delete',
      'open',
      'preview',
      'download',
      'move',
      'update',
      'edit',
      'rename',
      'save_grouping',
      'member_invite',
      'member_role_change',
      'member_remove',
      'test',
      'commit',
      'push',
      'commit_push',
      'checkout',
      'branch_create',
      'bind',
      'unbind',
      'restore',
      'archive',
    ],
    domain: [
      'skill',
      'mcp',
      'site',
      'project_space_file',
      'table_record',
      'table_field',
      'project_space',
      'hook',
      'git',
      'model',
      'plugin',
      'board_item',
      'task_binding',
      'task_workspace_file',
      'quick_phrase',
      'cloud_device',
      'archived_conversation',
      'attachment',
      'workspace_file',
      'conversation',
    ],
  },
  workspace_panel_added: {
    panel: ['review', 'terminal', 'browser', 'chat', 'files', 'desktop', 'other'],
  },
  ai_output_action_completed: {
    action: ['copy', 'open_file', 'run', 'apply', 'expand', 'accept', 'reject'],
    source: ['chat', 'workbench', 'board'],
    output_kind: ['assistant_message', 'code_block', 'table'],
  },
  generation_regenerated: {
    execution_target: EXECUTION_TARGETS,
  },
  task_interrupted: {
    execution_target: EXECUTION_TARGETS,
  },
  task_retried: {
    execution_target: EXECUTION_TARGETS,
    previous_result: ['success', 'cancelled', 'failure'],
  },
  setting_changed: {
    setting: [
      'appearance_mode',
      'accent_color',
      'font_size',
      'default_model',
      'context_window',
      'runtime',
      'other',
    ],
    value: { maxLength: 64 },
  },
  navigation_link_opened: {
    entry: ['native', 'in_app'],
    destination: [
      'assistant',
      'boards',
      'personal-issue',
      'board',
      'task',
      'interaction',
      'app',
      'smart-app',
    ],
  },
  failed_message_retry_requested: { surface: ['workbench', 'side_chat'] },
  workspace_panel_removed: {
    source: ['close_action', 'mcp_unregister'],
    file_view: ['tree', 'document'],
    panel: ['review', 'terminal', 'browser', 'chat', 'files', 'desktop', 'other'],
  },
  ...SMART_APP_EVENT_VALUE_CONSTRAINTS,
  ...PLUGIN_EVENT_VALUE_CONSTRAINTS,
  ...STAND_IN_EVENT_VALUE_CONSTRAINTS,
}

export type AnalyticsEvent = {
  [Name in AnalyticsEventName]: {
    readonly name: Name
    readonly properties: AnalyticsEventMap[Name]
  }
}[AnalyticsEventName]

export interface CommonTelemetryProperties {
  platform: 'mac' | 'win' | 'linux'
  event_schema_version: number
  telemetry_source: string
  $geoip_disable: boolean
  app_version: string
  arch: 'arm64' | 'x64' | 'unknown'
  locale: string
  os: 'mac' | 'win' | 'linux'
  release_channel: string
  runtime_mode: 'local-first' | 'backend'
  telemetry_session_id: string
}

export interface QueuedAnalyticsEvent<EventName extends AnalyticsEventName = AnalyticsEventName> {
  name: EventName
  properties: CommonTelemetryProperties & AnalyticsEventMap[EventName]
}
