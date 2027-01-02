// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ComponentType, ReactNode } from "react";
import type { ProjectSettingsPagesProps } from "./project-manage/ProjectSettingsPages";
import type { ProjectAgentConfigurationHost } from "./project-agent-config/types";
import type { ProjectCreateHostAdapter } from "./project-create/types";
import type { DialogSurfaceProps } from "./controls/DialogSurface";

export type CollaborationProjectId = string;

export interface CollaborationIssueBadge {
  id: string;
  label: string;
  url?: string;
  icon?: string;
  tone?: "neutral" | "success" | "warning" | "danger";
  tooltip?: string;
}

export type CollaborationRole = "Owner" | "Maintainer" | "Developer" | "Viewer";
export type CollaborationWorkspaceRole = CollaborationRole;

export type CollaborationProjectVisibility = "private" | "public";

export type CollaborationPriority =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "urgent";

export type CollaborationStatusColor =
  | "gray"
  | "blue"
  | "orange"
  | "purple"
  | "green"
  | "red";

export interface CollaborationStatus {
  id: string;
  name: string;
  color: CollaborationStatusColor;
}

export type CollaborationScheduleGroupBy =
  | "none"
  | "status"
  | "priority"
  | "assignee"
  | "tag";

export type CollaborationScheduleSortBy =
  | "start_asc"
  | "due_asc"
  | "updated_desc"
  | "priority_desc";

export interface CollaborationScheduleViewConfig {
  status_filter: string | null;
  assignee_filter: string | null;
  tag_filter: string | null;
  group_by: CollaborationScheduleGroupBy;
  sort_by: CollaborationScheduleSortBy;
}

export interface CollaborationProject {
  id: CollaborationProjectId;
  workspace_access_role?: CollaborationWorkspaceRole | null;
  membership_mode?: "inherit" | "restricted";
  permission_sources?: CollaborationPermissionSource[];
  workspace_id?: string | null;
  workspace_context?: Omit<
    CollaborationWorkspaceNavigationContext,
    "location"
  > | null;
  public_id: string;
  project_key: string;
  name: string;
  description: string;
  project_store: "local" | "backend";
  task_provider: string;
  provider_config: Record<string, unknown>;
  execution_environment?: CollaborationExecutionEnvironmentConfig;
  board_views?:
    | import("./project-board/projectBoardViews").ProjectBoardViews
    | null;
  board_config?: {
    group_by: "status" | "priority" | "assignee" | "tag";
    processing_start_status_id: string | null;
    statuses: CollaborationStatus[];
    schedule_view?: CollaborationScheduleViewConfig;
  };
  card_display?: {
    show_assignee: boolean;
    show_priority: boolean;
    show_tags: boolean;
    show_date: boolean;
  };
  leader_agent_id?: string | null;
  collaboration_groups?: CollaborationGroup[];
  automatic_processing_rules?: import("./ports/SharedWorkspaceApi").WorkspaceAutomationRule[];
  created_by_user_id: number;
  current_user_id?: number;
  current_user_name?: string;
  access_role?: CollaborationRole;
  public_access?: { role: "Viewer" } | null;
  feedback_reporters?: import("./project-manage/types").FeedbackReporterScope | null;
  default_issue_security?: "open" | "related";
  visibility?: CollaborationProjectVisibility;
  status: string;
  tags: string[];
  version: number;
  created_at: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export type LocalCollaborationProject = CollaborationProject & {
  project_store: "local";
};

export type BackendCollaborationProject = CollaborationProject & {
  project_store: "backend";
  access_role: CollaborationRole;
};

export interface IssuePendingReply {
  threadId: string
  questionId: string
  recipients: { id: number; name: string }[]
  waitingSince: string
}

export interface IssueCoordination {
  pendingReply?: IssuePendingReply
  pendingMemberReplies?: IssuePendingReply[]
  waitingForMembers?: boolean;
  canResume?: boolean;
  assignments?: { workflowStageId?: string; assignmentId: string; assigneeId: string; assigneeType: "human" | "agent"; status: string }[];
  dispatchId: string;
  roundId: string;
  canCoordinate: boolean;
  leader: CollaborationGroupMember;
  members: CollaborationGroupMember[];
  stages: CollaborationGroupStage[];
}

export interface CollaborationIssue {
  related_issues?: CollaborationIssue[];
  project_name?: string;
  detail_loaded?: boolean;
  coordination?: IssueCoordination | null;
  resource_participants?: Array<{
    kind: "agent" | "group";
    id: number;
    name: string;
  }>;
  human_requests?: import("./issueParticipation").IssueHumanRequest[];
  milestone_id?: string | null;
  id: string;
  cloud_project_id: CollaborationProjectId;
  sequence_number: number;
  parent_id: string | null;
  created_by_user_id: number;
  created_by_user_name?: string | null;
  assignee_user_id: number | null;
  assignee_group_id?: string | null;
  assignee_group_name?: string | null;
  assignee_name?: string | null;
  assignee_agent_id?: string | null;
  assignee_agent_name?: string | null;
  assignee_team_id?: number | null;
  assignee_team_name?: string | null;
  execution_id?: number | null;
  execution_state?: string | null;
  processing_actor?: { kind: "agent" | "stand_in"; name: string } | null;
  execution_note?: string | null;
  can_approve?: boolean;
  human_task_binding?: {
    humanAssignmentId: string;
    dispatchId: string;
    dispatchRoundId: string;
    assignmentId: string;
  } | null;
  ai_state?: {
    agent_name?: string | null;
    status?: string | null;
    last_error?: string | null;
    started_at?: string | null;
    completed_at?: string | null;
  } | null;
  title: string;
  description: string;
  status: string;
  priority: CollaborationPriority;
  badges?: CollaborationIssueBadge[];
  start_at?: string | null;
  due_at: string | null;
  tags: string[];
  sort_order: number;
  current_delivery_id?: string | null;
  content_revision?: number;
  activity_read_sequence?: number;
  is_unread?: boolean;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  archived_at?: string | null;
  invited_only?: boolean;
  can_view_detail?: boolean;
  can_edit?: boolean;
  security_level?: "open" | "related";
  assignment_history?: SharedIssueAssignmentHistoryEntry[];
  status_history?: SharedIssueStatusHistoryEntry[];
  automation?: { trigger?: string; [key: string]: unknown } | null;
  execution_error?: string | null;
  source_record_id?: string | null;
  source_cells?: Record<string, unknown>;
}

export type CollaborationAssignmentTargetType = "human" | "agent";

export interface DirectHumanAssignmentReceipt {
  projectId: string;
  issueId: string;
  humanAssignmentId: string;
  ownerUserId: number;
  state:
    | "queued"
    | "waiting_device"
    | "blocked_policy"
    | "running"
    | "waiting_user"
    | "completed"
    | "failed"
    | "cancelled";
  reasonCode: string | null;
  failureCode?: string | null;
  runtimeTaskId: string | null;
  deliveryId: string | null;
  publicMessageId?: string | null;
  updatedAt: string;
}

export interface CollaborationAssignmentReceipt {
  dispatch_receipt?: DirectHumanAssignmentReceipt | null;
  id: string;
  target_type: string;
  target_id: string;
  target_name: string | null;
  receipt_tracking: boolean;
  human_read_at: string | null;
  stand_in_received_at: string | null;
}

export interface CollaborationAssignment {
  dispatch_receipt?: DirectHumanAssignmentReceipt | null;
  automation?: IssueHistoryAutomation | null;
  receipt_tracking?: boolean;
  human_read_at?: string | null;
  stand_in_received_at?: string | null;
  id: string;
  issue_id: string;
  target_type: CollaborationAssignmentTargetType;
  target_id: string;
  target_name: string;
  body: string;
  comment_id: string | null;
  created_by_user_id: number;
  created_by_user_name: string | null;
  status: "active" | "completed" | "cancelled";
  created_at: string;
  updated_at: string;
}

export interface CollaborationWorkspace {
  is_system_default?: boolean;
  owner_user_id?: number;
  id: string;
  location: "local" | "cloud";
  name: string;
  description: string;
  namespace: string;
  access_role: CollaborationWorkspaceRole;
  member_count: number;
  agent_count: number;
  execution_environment_count: number;
  execution_environment?: CollaborationExecutionEnvironmentConfig;
  project_count: number;
  created_by_user_id: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface CollaborationExecutionEnvironmentDeviceState {
  status?: "preparing" | "ready" | "error";
  workspace_path?: string;
  prepared_at?: string | null;
  error?: string;
}

export interface CollaborationExecutionEnvironmentConfig {
  workspace_policy?: "git_worktree" | "project";
  repositories: CollaborationExecutionEnvironmentRepository[];
  setup_steps: CollaborationExecutionEnvironmentSetupStep[];
  fingerprint?: string;
  // Preparation state is per device, keyed by the device's route id
  // (`device_key` on the environment row), so preparing on one device never
  // overwrites another device's record.
  devices?: Record<string, CollaborationExecutionEnvironmentDeviceState>;
}

export interface CollaborationExecutionEnvironmentRepository {
  name: string;
  url: string;
  ref: string;
  path: string;
  primary: boolean;
}

export interface CollaborationExecutionEnvironmentSetupStep {
  command: string;
  working_directory: string;
}

export interface CollaborationWorkspaceNavigationContext {
  id: string;
  public_id: string;
  location: "cloud";
  name: string;
}

export interface CollaborationExecutionEnvironment {
  can_use?: boolean;
  unavailable_reason?: string | null;
  id: string;
  device_id?: number;
  device_key?: string;
  app_device_id?: string;
  runtime_instance_id?: string;
  is_current_device?: boolean;
  is_current_device_candidate?: boolean;
  local_identity_unresolved?: boolean;
  last_seen_at?: string | null;
  workspace_ids?: string[];
  name: string;
  kind: "local_device" | "cloud_host";
  coding_tools: string[];
  owner_type: "user" | "workspace";
  owner_id: string;
  owner_name: string;
  status: "online" | "offline" | "provisioning" | "error";
  updated_at: string;
}

export interface CollaborationOwnedAgent extends CollaborationAgent {
  localTemplate?: import('./agent-form/agentTemplate').AgentTemplate
  technicalName?: string
  example?: string;
  capabilityDescription?: string;
  category?: string;
  connectorSlugs?: string[];
  completedTasks30d?: number;
  hasFixedDevice?: boolean;
  hasFixedModel?: boolean;
  canDelegate?: boolean;
  canMaintain?: boolean;
  shared?: boolean;
  workspaceIds?: string[];
  can_edit?: boolean;
  location?: "local" | "cloud";
  version?: number;
  owner_type: "user" | "workspace";
  owner_id: string;
  owner_name: string;
  /** Catalog reads do not promise execution readiness; launch revalidates it. */
  status: "available" | "unavailable" | "unchecked";
  execution_environment_ids: string[];
  project_binding_input?: Record<string, unknown>;
}

export interface CollaborationPlatformResources {
  unavailableSource?: "local" | "cloud";
  agents: CollaborationOwnedAgent[];
  execution_environments: CollaborationExecutionEnvironment[];
}

export interface CollaborationGroupMember {
  model_override?: import('./agent-form/runnerRouting').RunnerModelIdentity
  kind: "human" | "agent";
  id: string;
  /** Display name persisted with the roster so managers can resolve @names. */
  name?: string;
  responsibility: string;
}

export interface CollaborationGroupStage {
  id: string;
  name: string;
  description: string;
  assignee: CollaborationGroupMember | null;
}

export interface CollaborationGroup {
  template_source?: { name: string; version: string; responsibilities: Record<string, string> }
  binding_required?: boolean;
  personal_team_managed?: boolean;
  id: string;
  workspace_id: string;
  owner_type: "workspace" | "project";
  owner_id: string;
  name: string;
  description: string;
  instructions?: string;
  leader: CollaborationGroupMember;
  members: CollaborationGroupMember[];
  coordination_mode: "manager";
  stages: CollaborationGroupStage[];
  execution_requirements?: {
    required_tags: string[];
  };
  version: number;
  created_by_user_id: number;
  created_at: string;
  updated_at: string;
}

export type EditableLocalCollaborationIssue = CollaborationIssue & {
  can_edit: true;
};

export type BackendCollaborationIssue = CollaborationIssue & {
  can_edit: boolean;
};

export interface IssueHistoryAutomation {
  rule_id: string;
  rule_name: string;
  run_id: string;
}

export interface SharedIssueAssignmentHistoryEntry {
  automation?: IssueHistoryAutomation;
  by_agent_id?: string;
  by_agent_name?: string;
  by_user_id: number;
  by_user_name?: string | null;
  to_type: "user" | "agent" | "team" | "group" | null;
  to_id: string | null;
  to_name?: string | null;
  action: "assign" | "reassign" | "unassign";
  redeliver?: boolean;
  at: string;
}

export interface SharedIssueStatusHistoryEntry {
  automation?: IssueHistoryAutomation;
  from_status: string;
  from_status_name?: string | null;
  to_status: string;
  to_status_name?: string | null;
  trigger: string;
  by_user_id: number | null;
  by_user_name?: string | null;
  at: string;
}

export interface CollaborationPermissionSource {
  type: "workspace" | "direct" | "ownership" | "public";
  role?: CollaborationRole;
  workspace_id?: string;
}

export interface CollaborationMember {
  direct_role?: Exclude<CollaborationRole, "Owner"> | null;
  inherited_role?: Exclude<CollaborationRole, "Owner"> | null;
  inherited_from_workspace_id?: string | null;
  permission_sources?: CollaborationPermissionSource[];
  can_be_assignee?: boolean;
  id: number;
  user_id: number;
  user_name: string;
  email: string | null;
  role: CollaborationRole;
  capability_description?: string;
}

export interface CollaborationWorkspaceMember extends Omit<
  CollaborationMember,
  "role"
> {
  role: CollaborationWorkspaceRole;
}

export interface CollaborationUser {
  id: number;
  user_name: string;
  email: string | null;
}

export interface CollaborationAgent {
  createdByUserId?: number | null;
  createdByUserName?: string | null;
  deletable?: boolean;
  runtime?: string;
  status?: string;
  systemPrompt?: string;
  id: string;
  name: string;
  agent_id?: string;
  team_id?: number;
}

export interface CollaborationAttachment {
  removable?: boolean;
  id: string;
  loop_item_id: string;
  display_name: string;
  content_type: string | null;
  size_bytes: number;
  created_by_user_id: number;
  created_at: string;
  markdown_url: string;
  markdown?: string | null;
}

export interface CollaborationComment {
  id: string;
  body: string;
  author: string;
  web_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface CollaborationFile {
  id: string;
  cloud_project_id: CollaborationProjectId;
  path: string;
  name: string;
  kind: "file" | "folder";
  content_type: string | null;
  size_bytes: number;
  description: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface CollaborationExecution {
  id: number;
  loop_item_id: string;
  cloud_project_id: CollaborationProjectId;
  task_title: string;
  task_status: string | null;
  task_priority: string | null;
  executor_type: string;
  agent_id: string | null;
  team_id?: number | null;
  backend_task_id?: number | null;
  execution_environment?: string | null;
  execution_device_id?: string | null;
  runtime_instance_id?: string | null;
  runtime_device_id?: string | null;
  runtime_task_id?: string | null;
  assigner_user_id: number;
  executor_owner_user_id: number | null;
  status: string;
  display_state: string;
  observed_state: string;
  sync_state: string;
  queued_at: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  error_message?: string | null;
  execution_note: string | null;
  runtime_profile_id: string | null;
  runtime_source: string | null;
  can_select_runtime: boolean;
  waiting_runtime_reason: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface CollaborationBoardSnapshot {
  items: CollaborationIssue[];
  members: CollaborationMember[];
  agents: CollaborationAgent[];
}

export interface CollaborationCapabilities {
  myWork?: boolean;
  automation: boolean;
  dingtalkAitable: boolean;
  projectLocation?: "cloud" | "local";
}

export interface CollaborationDefaultAssistant {
  name: string;
  description: string;
  capabilitySummary?: string;
}

export type CollaborationView =
  | "milestones"
  | "board"
  | "calendar"
  | "gantt"
  | "table"
  | "files"
  | "manage";
export type CollaborationRootView = "home" | "my-work";
export type ProjectSettingsSectionId =
  | "configuration-sharing"
  | "project"
  | "agents"
  | "members"
  | "environments"
  | "workbenches"
  | "integrations"
  | "automatic-processing";

export interface CollaborationLocation {
  projectId: string | null;
  issueId: string | null;
  view: CollaborationView;
  rootView?: CollaborationRootView;
  projectSettingsSection?: ProjectSettingsSectionId | null;
}

export type IssueCreateDialogOptions = Pick<
  DialogSurfaceProps,
  "suspended" | "persistentElements"
>;

export interface CollaborationHostAdapter {
  onInvitedIssueViewed?(): void;
  integrationDevice?: () => Promise<import("./project-integrations/contract").IntegrationDevice>;
  workbenchSettings?: { label: string; content: ReactNode };
  settingsPages?: ComponentType<ProjectSettingsPagesProps>;
  capabilities: CollaborationCapabilities;
  defaultAssistant?: CollaborationDefaultAssistant;
  location: CollaborationLocation;
  navigate(location: CollaborationLocation): void;
  manageResource?(kind: "agents" | "environments", resourceId?: string): void;
  onProjectsChange?(projects: CollaborationProject[]): void;
  openExternal?(url: string): void;
  notify?(message: string, kind?: "success" | "error"): void;
  projectAgentConfiguration?: ProjectAgentConfigurationHost;
  projectAgentResourceContext?: {
    name: string;
    namespace: string;
  };
  projectCreate?: ProjectCreateHostAdapter;
  issueCreateDialog?: IssueCreateDialogOptions;
  renderBoardToolbarAction?(project: CollaborationProject): ReactNode;
  renderProjectHeaderAction?(project: CollaborationProject): ReactNode;
  projectActions?: Array<{
    id: string;
    label: string;
    testId: string;
    renderIcon?: () => ReactNode;
    invoke(project: CollaborationProject): void;
  }>;
}
