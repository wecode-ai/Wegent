import type { RuntimeConversationClient } from "@wegent/chat-core";
import type { RuntimeTaskAddress } from "@wegent/chat-core/runtime";
import type { ModelSelectionConfig } from "@wegent/chat-core/runtime-stream-types";
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  CollaborationAgent,
  CollaborationAssignment,
  CollaborationAssignmentReceipt,
  CollaborationAttachment,
  CollaborationBoardSnapshot,
  CollaborationComment,
  CollaborationExecutionEnvironment,
  CollaborationExecution,
  CollaborationFile,
  CollaborationIssue,
  CollaborationMember,
  CollaborationOwnedAgent,
  CollaborationPlatformResources,
  CollaborationPriority,
  CollaborationProject,
  CollaborationProjectVisibility,
  CollaborationRole,
  CollaborationWorkspaceRole,
  CollaborationWorkspaceMember,
  CollaborationUser,
  CollaborationWorkspace,
  CollaborationWorkspaceNavigationContext,
} from "../types";

export interface WorkspacePage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface WorkspaceProjectCreateInput {
  workspaceId?: string;
  projectKey?: string;
  name: string;
  description?: string;
  taskProvider?: "local" | "github" | "gitlab" | "dingtalk_aitable";
  visibility?: CollaborationProjectVisibility;
  membershipMode?: "inherit" | "restricted";
  publicAccess?: { role: "Viewer" };
  defaultIssueSecurity?: "open" | "related";
  providerConfig?: Record<string, unknown>;
  includeDefaultAgent?: boolean;
}

export interface WorkspaceProjectUpdateInput {
  feedbackReporters?: import("../project-manage/types").FeedbackReporterScope;
  version: number;
  tagChange?: { source: string; target: string | null };
  name?: string;
  description?: string;
  tags?: string[];
  visibility?: CollaborationProjectVisibility;
  membershipMode?: "inherit" | "restricted";
  publicAccess?: { role: "Viewer" };
  defaultIssueSecurity?: "open" | "related";
  providerConfig?: Record<string, unknown>;
  boardConfig?: CollaborationProject["board_config"];
  leaderAgentId?: string | null;
  boardViews?: CollaborationProject["board_views"];
  cardDisplay?: CollaborationProject["card_display"];
  pullRequestAutomation?: Record<string, unknown>;
  workflowDefinition?: Record<string, unknown>;
  collaborationGroups?: import("../types").CollaborationGroup[];
  automaticProcessingRules?: WorkspaceAutomationRule[];
  executionEnvironment?: {
    workspacePolicy?: "git_worktree" | "project";
    repositories: Array<{
      name: string;
      url: string;
      ref: string;
      path: string;
      primary: boolean;
    }>;
    setupSteps: Array<{
      command: string;
      workingDirectory: string;
    }>;
  };
}

export interface WorkspaceMyWorkItem extends CollaborationIssue {
  attention_order?: [number, number, string] | null;
  project_key: string;
  project_name: string;
  has_active_task: boolean;
  is_unread?: boolean;
  task_bindings?: WorkspaceTaskBinding[];
  assignment_context?: Pick<
    CollaborationAssignment,
    "body" | "created_by_user_name" | "created_at"
  > | null;
}

export interface WorkspaceMessageImportInput {
  sourceTaskId: number;
  subtaskIds?: number[];
  target:
    | { kind: "new_issue"; title: string }
    | { kind: "existing_issue"; issueId: string };
  note?: string;
}

export interface WorkspaceIssueListFilters {
  hierarchy?: boolean;
  signal?: AbortSignal;
  assigneeType?: "user" | "agent" | "team";
  assigneeId?: string | number;
  executionState?: string;
}

export interface AssistantParticipationReference {
  kind: string;
  id: string;
}

export interface AssistantParticipation {
  id: string;
  projectId: string;
  issueId: string;
  ownerUserId: number;
  ownerDisplayName: string | null;
  roleId: string;
  endpointRef: string;
  conversationId: string | null;
  source: AssistantParticipationReference;
  workroomRef: AssistantParticipationReference | null;
  traceRef: string | null;
  historyState: "unverified" | "restricted" | "history-unavailable";
  auditSource: string;
}

export interface AssistantParticipationWorkroom {
  participation: AssistantParticipation;
  runtimeAddress: RuntimeTaskAddress | null;
  backendTask?: { taskId: number; executionUrl: string } | null;
}

export interface WorkspaceIssuePageInput {
  status: string;
  parentId: string | null;
  cursor?: string | null;
  limit?: number;
}

export interface WorkspaceTaskBinding {
  standInPending?: boolean | null;
  id: string;
  projectId: string;
  issueId: string | null;
  taskUserId: number;
  deviceId: string;
  taskId: string;
  taskTitle: string | null;
  backendTaskId: number | null;
  modelSelection?: ModelSelectionConfig | null;
  executionContext?: {
    runtime?: string | null;
    threadId?: string | null;
    workspacePath?: string | null;
    workspaceKind?: string | null;
    worktreeId?: string | null;
  } | null;
  bindingType?: "system" | "user";
  humanAssignmentId?: string | null;
  dispatchId?: string | null;
  dispatchRoundId?: string | null;
  assignmentId?: string | null;
  linkedAt: string;
}

export interface WorkspaceBoardSnapshot extends CollaborationBoardSnapshot {
  taskBindings: WorkspaceTaskBinding[];
}

export interface WorkspaceIssueCreateInput {
  requestId?: string;
  personalTask?: boolean;
  assignmentPending?: boolean;
  milestoneId?: string | null;
  title: string;
  description?: string;
  status?: string;
  priority?: CollaborationPriority;
  startAt?: string;
  dueAt?: string;
  parentId?: string | null;
  tags?: string[];
  localProjectId?: number | null;
  localProjectName?: string | null;
  assigneeUserId?: number | null;
  assigneeGroupId?: string | null;
  assigneeAgentId?: string | null;
  notifyAssignee?: boolean;
}

export interface WorkspaceIssueUpdateInput {
  milestoneId?: string | null;
  position?: { beforeItemId: string | null };
  version: number;
  securityLevel?: "open" | "related";
  title?: string;
  description?: string;
  status?: string;
  priority?: CollaborationPriority;
  parentId?: string | null;
  assigneeUserId?: number | null;
  assigneeGroupId?: string | null;
  assigneeAgentId?: string | null;
  assigneeTeamId?: number | null;
  notifyAssignee?: boolean;
  redeliver?: boolean;
  startAt?: string | null;
  dueAt?: string | null;
  tags?: string[];
}

export interface WorkspaceIssueAssignmentInput {
  position?: { beforeItemId: string | null };
  version: number;
  assigneeType: "user" | "agent" | "team" | "group";
  assigneeId: string;
  notifyAssignee?: boolean;
}

export interface WorkspaceAssignmentCreateInput {
  targetType: "human" | "agent";
  targetId: string;
  commentBody?: string;
  notifyTarget?: boolean;
}

export interface WorkspaceCreateInput {
  name: string;
  description?: string;
  namespace?: string;
}

export interface WorkspaceUpdateInput {
  version: number;
  name?: string;
  description?: string;
  executionEnvironment?: {
    workspacePolicy?: "git_worktree" | "project";
    repositories: Array<{
      name: string;
      url: string;
      ref: string;
      path: string;
      primary: boolean;
    }>;
    setupSteps: Array<{
      command: string;
      workingDirectory: string;
    }>;
  };
}

export interface WorkspaceMemberCreateInput {
  userId: number;
  role?: Exclude<CollaborationWorkspaceRole, "Owner">;
}

export interface WorkspaceMemberUpdateInput {
  role: Exclude<CollaborationWorkspaceRole, "Owner">;
}

export interface WorkspaceAgentCreateInput {
  teamId: number;
}

export interface PersonalTeamAdoptionInput {
  sourceOwnerId?: number
  definition: { id: string; name: string; leadId: string; members: Record<string, string> }
  memberAgentIds: Record<string, string>
  memberSourceTeamIds?: Record<string, number>
  memberTeamDefinitions: Record<string, { name: string; collaboration_model: string; bot: Record<string, unknown>[] }>
}

export interface CollaborationGroupCreateInput {
  templateSource?: { name: string; version: string }
  name: string;
  description?: string;
  instructions?: string;
  leader: { kind: "human" | "agent"; id: string; responsibility?: string };
  members: Array<{
    kind: "human" | "agent";
    id: string;
    responsibility?: string;
  }>;
  coordinationMode: "manager";
  stages?: Array<{
    id: string;
    name: string;
    description?: string;
    assignee?: {
      kind: "human" | "agent";
      id: string;
      responsibility?: string;
    } | null;
  }>;
  executionRequirements?: {
    requiredTags: string[];
  };
}

export interface CollaborationGroupUpdateInput extends Partial<Omit<CollaborationGroupCreateInput, 'templateSource'>> {
  version: number;
}

export interface ProjectAssistantRosterEntry {
  id: string;
  projectId: string;
  userId: number;
  userName: string;
  roleId: string;
  endpointRef: string;
  endpointKind: "local_wework" | "cloud_device" | "wegent_agent";
  displayName: string;
  enabled: boolean;
  capabilityTags: string[];
  autonomyPolicy: Record<string, unknown>;
  availability: "online" | "offline" | "unknown";
  version: number;
}

export interface ProjectAssistantRosterInput {
  userId: number;
  roleId: string;
  endpointRef: string;
  displayName: string;
  enabled: boolean;
  capabilityTags?: string[];
  autonomyPolicy?: Record<string, unknown>;
  availability?: "online" | "offline" | "unknown";
  version?: number;
}

export interface ProjectAssistantDispatchInput {
  intentId: string;
  goal: string;
  riskLevel: "low" | "medium" | "high";
  description?: string;
  dueAt?: string;
  managerUserId?: number;
  confirmationState: "confirmed";
  assignments: Array<{
    rosterEntryId?: string;
    userId: number;
    brief: string;
  }>;
}

export interface ProjectAssistantDispatchResult {
  dispatchId: string;
  intentId: string;
  rootIssueId: string;
  managerUserId: number;
  children: Array<{
    issueId: string;
    userId: number;
    rosterEntryId: string;
    status: string;
  }>;
  replayed: boolean;
}

export interface WorkspaceExecutionEnvironmentCreateInput {
  deviceId: number;
}

export interface WorkspaceIssueCollaborator {
  id: string;
  issueId: string;
  userId: number;
  userName: string;
  email: string | null;
  source: string;
  addedByUserId: number;
  createdAt: string;
}

export interface WorkspaceDeliveryAsset {
  id: string;
  kind: string;
  displayName: string;
  relativePath: string;
  contentType: string | null;
  sizeBytes: number;
  sha256: string;
}

export interface WorkspaceDelivery {
  hasNotes?: boolean;
  messageCount?: number;
  title?: string;
  version?: number;
  sourceTaskSnapshot?: Record<string, unknown> | null;
  createdByUserId?: number | null;
  deliveryCorrelationId?: string | null;
  id: string;
  issueId: string;
  status: "draft" | "delivered";
  markdown?: string;
  chat?: Record<string, unknown> | null;
  assets: WorkspaceDeliveryAsset[];
  fulfillments: Array<Record<string, unknown>>;
  createdAt: string;
  deliveredAt: string | null;
}

export interface WorkspaceDeliveryFile {
  assetId: string;
  deliveryId: string;
  issueId: string;
  issueTitle: string;
  relativePath: string;
  displayName: string;
  contentType: string | null;
  sizeBytes: number;
  deliveredAt: string;
  issuePath: Array<{ id: string; title: string }>;
}

export interface WorkspaceBinaryAccess {
  url: string;
  expiresInSeconds: number;
}

export interface WorkspaceAutomationRule {
  id: string;
  projectId: string;
  name: string;
  prompt: string;
  triggerType: "manual" | "schedule" | "event" | "workflow";
  eventType: import("../automation/types").AutomationEventType | null;
  eventConfig: Record<string, unknown>;
  cronExpression: string | null;
  workdayOnly?: boolean;
  timezone: string;
  runnerSelection?: import("../agent-form/runnerRouting").RunnerSelection;
  executionDeviceId: string | null;
  targetKind: import("../automation/types").AutomationTargetKind;
  targetId: string;
  targetName: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: import("../automation/types").AutomationRunStatus | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceAutomationInput {
  name: string;
  prompt: string;
  triggerType: "manual" | "schedule" | "event" | "workflow";
  eventType: import("../automation/types").AutomationEventType | null;
  eventConfig: Record<string, unknown>;
  cronExpression: string | null;
  workdayOnly?: boolean;
  timezone: string;
  runnerSelection?: import("../agent-form/runnerRouting").RunnerSelection;
  executionDeviceId: string | null;
  targetKind: import("../automation/types").AutomationTargetKind;
  targetId: string;
  enabled: boolean;
}

export interface WorkspaceAutomationRun {
  id: string;
  projectId: string;
  automationId: string;
  status: string;
  trigger?: "scheduled" | "manual" | "event";
  taskId?: string | null;
  taskTitle?: string | null;
  error?: string | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  retryable?: boolean;
  [key: string]: unknown;
}

export interface WorkspaceIncomingHook {
  id: string;
  projectId: string;
  name: string;
  status: "active" | "disabled";
  version: number;
  [key: string]: unknown;
}

export interface WorkspaceRuntimeProfile {
  id: string;
  name: string;
  executionEnvironment: "local" | "cloud";
  executionDeviceId: string;
  model: string;
  modelType: "public" | "user" | "group" | "runtime" | null;
  modelOptions: Record<string, string>;
  status: "active" | "archived";
  version: number;
  [key: string]: unknown;
}

export interface WorkspaceAutomationExecutionEnvironment {
  deviceId: string;
  label: string;
  executionEnvironment: "local" | "cloud";
}

export interface WorkspaceAutomationModel {
  name: string;
  label: string;
  type: "public" | "user" | "group" | "runtime" | null;
  options: Record<string, string>;
}

export interface WorkspaceAutomationPlugin {
  id: string;
  label: string;
  reference: Record<string, unknown>;
}

export interface WorkspaceAutomationExecutionCatalog {
  environments: WorkspaceAutomationExecutionEnvironment[];
  models: WorkspaceAutomationModel[];
  runtimeProfiles?: WorkspaceRuntimeProfile[];
  plugins: WorkspaceAutomationPlugin[];
}

export interface SharedWorkspaceAutomationExecutionCatalogApi {
  load(projectId: string): Promise<WorkspaceAutomationExecutionCatalog>;
  loadPlugins(
    projectId: string,
    deviceIds: string[],
  ): Promise<WorkspaceAutomationPlugin[]>;
}

export interface WorkspaceProjectAgent extends CollaborationAgent {
  status?: string;
  systemPrompt?: string;
  executionPolicy?:
    | import("../agent-form/runnerRouting").AgentExecutionPolicy
    | null;
  modelPolicy?: import("../agent-form/runnerRouting").AgentModelPolicy | null;
  [key: string]: unknown;
}

export interface SharedWorkspaceProjectsApi {
  /** Identifies local project reads even when the list is empty or unavailable. */
  location?: "local" | "cloud";
  list(workspaceId?: string): Promise<CollaborationProject[]>;
  listForIssueHierarchy?(): Promise<CollaborationProject[]>;
  get(projectId: string, signal?: AbortSignal): Promise<CollaborationProject>;
  create(input: WorkspaceProjectCreateInput): Promise<CollaborationProject>;
  update(
    projectId: string,
    input: WorkspaceProjectUpdateInput,
  ): Promise<CollaborationProject>;
  archive(projectId: string, version: number): Promise<void>;
  listExecutionEnvironments(
    projectId: string,
  ): Promise<CollaborationExecutionEnvironment[]>;
  addExecutionEnvironment(
    projectId: string,
    deviceId: number,
  ): Promise<CollaborationExecutionEnvironment>;
  removeExecutionEnvironment(
    projectId: string,
    deviceId: number,
  ): Promise<void>;
  initializeExecutionEnvironment(
    projectId: string,
    input: { deviceId: number; version: number },
  ): Promise<CollaborationProject>;
  importMessages(
    projectId: string,
    input: WorkspaceMessageImportInput,
  ): Promise<{ issue: CollaborationIssue }>;
  listCollaborationGroups?(
    projectId: string,
  ): Promise<import("../types").CollaborationGroup[]>;
  adoptPersonalTeam?(
    projectId: string,
    input: PersonalTeamAdoptionInput,
  ): Promise<void>;
  addCollaborationGroup?(
    projectId: string,
    groupId: string,
  ): Promise<import("../types").CollaborationGroup>;
  createCollaborationGroup?(
    projectId: string,
    input: CollaborationGroupCreateInput,
  ): Promise<import("../types").CollaborationGroup>;
  updateCollaborationGroup?(
    projectId: string,
    groupId: string,
    input: CollaborationGroupUpdateInput,
  ): Promise<import("../types").CollaborationGroup>;
  removeCollaborationGroup?(projectId: string, groupId: string): Promise<void>;
  listAssistantRoster?(
    projectId: string,
  ): Promise<ProjectAssistantRosterEntry[]>;
  saveAssistantRosterEntry?(
    projectId: string,
    input: ProjectAssistantRosterInput,
  ): Promise<ProjectAssistantRosterEntry>;
  createAssistantDispatch?(
    projectId: string,
    input: ProjectAssistantDispatchInput,
  ): Promise<ProjectAssistantDispatchResult>;
  backfillAssistantParticipations?(
    projectId: string,
    input?: { dryRun?: boolean },
  ): Promise<{
    dryRun: boolean;
    created: number;
    existing: number;
    items: AssistantParticipation[];
  }>;
}

export interface SharedWorkspaceMyWorkApi {
  list(): Promise<WorkspaceMyWorkItem[]>;
  page?(input?: {
    cursor?: string;
    limit?: number;
    scope?: "assigned" | "created" | "participating";
    includeCompleted?: boolean;
    order?: "recent" | "attention" | "activity" | "assignment" | "priority";
    viewerIds?: readonly (string | number)[];
  }): Promise<WorkspacePage<WorkspaceMyWorkItem>>;
}

export interface CoordinationRound {
  loopItemId: string;
  dispatchId: string;
  roundId: string;
}
export interface CoordinationAssignment {
  assignmentId: string;
  title: string;
  instructions: string;
  assigneeType: "agent" | "human";
  assigneeId: string;
  workflowStageId?: string;
  modelId?: string;
}
export interface SharedWorkspaceIssuesApi {
  submitRound?(projectId: string, input: CoordinationRound & { items: CoordinationAssignment[] }): Promise<void>;
  decideRound?(projectId: string, input: CoordinationRound & {
    targetStatus: "inbox" | "pending" | "in_progress" | "in_review" | "completed";
    idempotencyKey: string;
    reason: string;
    comment?: string;
  }): Promise<void>;
  list(
    projectId: string,
    filters?: WorkspaceIssueListFilters,
  ): Promise<CollaborationIssue[]>;
  listPage(
    projectId: string,
    input: WorkspaceIssuePageInput,
  ): Promise<
    WorkspacePage<CollaborationIssue> & { taskBindings: WorkspaceTaskBinding[] }
  >;
  getBoardSnapshot(projectId: string): Promise<WorkspaceBoardSnapshot>;
  get(issueId: string, signal?: AbortSignal, projectId?: string): Promise<CollaborationIssue>;
  batchNotifications?<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T>;
  create(
    projectId: string,
    input: WorkspaceIssueCreateInput,
    signal?: AbortSignal,
  ): Promise<CollaborationIssue>;
  update(
    issueId: string,
    input: WorkspaceIssueUpdateInput,
    signal?: AbortSignal,
  ): Promise<CollaborationIssue>;
  assign(
    projectId: string,
    issueId: string,
    input: WorkspaceIssueAssignmentInput,
  ): Promise<CollaborationIssue>;
  approveRun(
    projectId: string,
    issueId: string,
    version: number,
  ): Promise<CollaborationIssue>;
  rejectRun(
    projectId: string,
    issueId: string,
    version: number,
    reason?: string,
  ): Promise<CollaborationIssue>;
  archive(issueId: string): Promise<void>;
  listArchived(
    projectId: string,
    input?: { cursor?: string | null; limit?: number },
  ): Promise<WorkspacePage<CollaborationIssue>>;
  restore(issueId: string): Promise<CollaborationIssue[]>;
  reorder(
    projectId: string,
    input: {
      parentId: string | null;
      status: string | null;
      issueIds: string[];
    },
  ): Promise<CollaborationIssue[]>;
  markRead(
    issueId: string,
    activitySequence?: number,
    contentRevision?: number,
  ): Promise<CollaborationIssue>;
  listAssistantParticipations?(
    issueId: string,
  ): Promise<AssistantParticipation[]>;
  readAssistantParticipation?(
    issueId: string,
    participationId: string,
  ): Promise<AssistantParticipationWorkroom>;
  backfillAssistantParticipations?(
    issueId: string,
    input?: { dryRun?: boolean },
  ): Promise<{
    dryRun: boolean;
    created: number;
    existing: number;
    items: AssistantParticipation[];
  }>;
}

export interface SharedWorkspaceCommentsApi {
  list(issueId: string): Promise<CollaborationComment[]>;
  create(
    issueId: string,
    body: string,
    options?: {
      clientMessageId?: string;
      projectId?: string;
      assistantSource?: { deviceId: string; taskId: string };
    },
  ): Promise<CollaborationComment>;
  createAssistantPublication?(
    issueId: string,
    body: string,
    options: {
      clientMessageId: string;
      projectId: string;
      assistantSource: { deviceId: string; taskId: string };
    },
  ): Promise<CollaborationComment>;
}

export interface SharedWorkspaceAssignmentsApi {
  list(issueId: string): Promise<CollaborationAssignment[]>;
  create(
    issueId: string,
    input: WorkspaceAssignmentCreateInput,
  ): Promise<{
    assignment: CollaborationAssignment;
    comment: CollaborationComment | null;
    issue: CollaborationIssue;
  }>;
}

export interface SharedCollaborationWorkspacesApi {
  transferOwnership?(
    workspaceId: string,
    input: { userId: number; version: number },
  ): Promise<CollaborationWorkspace>;
  registerRunner?(
    workspaceId: string,
    name: string,
  ): Promise<{ environment_id: string; device_id: string; token: string }>;

  list(): Promise<CollaborationWorkspace[]>;
  get(workspaceId: string): Promise<CollaborationWorkspace>;
  getNavigationContext?(
    workspaceId: string,
  ): Promise<CollaborationWorkspaceNavigationContext>;
  create(input: WorkspaceCreateInput): Promise<CollaborationWorkspace>;
  update(
    workspaceId: string,
    input: WorkspaceUpdateInput,
  ): Promise<CollaborationWorkspace>;
  archive(workspaceId: string, version: number): Promise<void>;
  listMembers(workspaceId: string): Promise<CollaborationWorkspaceMember[]>;
  addMember(
    workspaceId: string,
    input: WorkspaceMemberCreateInput,
  ): Promise<CollaborationWorkspaceMember>;
  updateMember(
    workspaceId: string,
    userId: number,
    input: WorkspaceMemberUpdateInput,
  ): Promise<CollaborationWorkspaceMember>;
  removeMember(workspaceId: string, userId: number): Promise<void>;
  createTemplateAgent?(
    workspaceId: string,
    agent: import("../templates/types").TemplateAgent,
    routing: import("../templates/types").TemplateAgentRouting,
  ): Promise<WorkspaceProjectAgent>;
  listAgents(
    workspaceId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<CollaborationOwnedAgent[]>;
  addAgent(
    workspaceId: string,
    input: WorkspaceAgentCreateInput,
  ): Promise<CollaborationOwnedAgent>;
  removeAgent(workspaceId: string, teamId: number): Promise<void>;
  listCollaborationGroups(
    workspaceId: string,
  ): Promise<import("../types").CollaborationGroup[]>;
  createCollaborationGroup(
    workspaceId: string,
    input: CollaborationGroupCreateInput,
  ): Promise<import("../types").CollaborationGroup>;
  updateCollaborationGroup(
    workspaceId: string,
    groupId: string,
    input: CollaborationGroupUpdateInput,
  ): Promise<import("../types").CollaborationGroup>;
  removeCollaborationGroup(workspaceId: string, groupId: string): Promise<void>;
  listExecutionEnvironments(
    workspaceId: string,
  ): Promise<CollaborationExecutionEnvironment[]>;
  addExecutionEnvironment(
    workspaceId: string,
    input: WorkspaceExecutionEnvironmentCreateInput,
  ): Promise<CollaborationExecutionEnvironment>;
  removeExecutionEnvironment(
    workspaceId: string,
    deviceId: number,
  ): Promise<void>;
  initializeExecutionEnvironment(
    workspaceId: string,
    input: { deviceId: number; version: number },
  ): Promise<CollaborationWorkspace>;
}

export interface AgentGrantResources {
  device_id?: string | null
  model_id?: string | null
}

export interface AgentResourceOptions {
  devices: { id: string; name: string; namespace?: string }[]
  models: { id: string; name: string; namespace?: string }[]
}

export interface AgentProjectOptions {
  projects: { id: string; name: string }[]
}

export interface AgentGrant extends AgentGrantResources {
  entity_type: 'user' | 'namespace' | 'project' | 'everyone'
  entity_id: string
  display_name: string
  role: 'Developer' | 'Maintainer'
}

export interface AgentProfile {
  display_name: string
  description: string
  category: string
  instructions: string
  version: string
}

export type AgentGrantChange = AgentGrantResources & Pick<AgentGrant, 'entity_type' | 'entity_id'> & {
  role: AgentGrant['role'] | null
}

export interface AgentGrantPage {
  items: AgentGrant[]
  next_cursor?: Partial<Record<AgentGrant['role'], string>>
}

export interface AgentAccessGroupPage {
  items: Array<Pick<AgentGrant, 'entity_id' | 'display_name'> & { entity_type: 'namespace' }>
  next_cursor?: string | null
}

export type AgentGrantQuery =
  | { role: AgentGrant['role']; cursor: string }
  | { targets: Pick<AgentGrant, 'entity_type' | 'entity_id'>[] }

export interface CollaborationAgentAccess {
  agreements?: import("./AgentAgreements").AgentAgreements
  resourceOptions?(
    teamId: number | undefined,
    signal?: AbortSignal,
    namespace?: string
  ): Promise<AgentResourceOptions>
  projectOptions?(teamId: number, signal?: AbortSignal): Promise<AgentProjectOptions>
  listGroups(query?: {
    q?: string
    cursor?: string
    signal?: AbortSignal
  }): Promise<AgentAccessGroupPage>
  list(teamId: number, query?: AgentGrantQuery): Promise<AgentGrantPage>
  change(
    teamId: number,
    changes: AgentGrantChange[],
    options?: { clearDevelopers: true }
  ): Promise<void>
  profile(teamId: number): Promise<AgentProfile>
  saveProfile(teamId: number, profile: AgentProfile): Promise<void>
}

export interface SharedCollaborationResourcesApi {
  agentAccess?: CollaborationAgentAccess
  list(options?: { market?: boolean; discovery?: boolean; projectId?: string }): Promise<CollaborationPlatformResources>;
  listIssueGroups?(projectId?: string, groupId?: number): Promise<
    Pick<import('../types').CollaborationGroup, 'id' | 'workspace_id' | 'name' | 'leader' | 'members'>[]
  >;
  // Independent storage sources, not the devices' deployment locations.
  devices: {
    local?(): Promise<CollaborationExecutionEnvironment[]>;
    cloud?(): Promise<CollaborationExecutionEnvironment[]>;
  };
  removeAgent?(agent: CollaborationOwnedAgent): Promise<void>;
  removeDevice?(device: CollaborationExecutionEnvironment): Promise<void>;
}

/**
 * One repository the signed-in user can clone, as returned by the connected
 * Git providers. This is the same catalog the conversation repository selector
 * uses, so both surfaces offer identical choices.
 */
export interface WorkspaceGitRepository {
  id: number;
  /** Short repository name, for example "wegent". */
  name: string;
  /** Provider path, for example "wecode-ai/Wegent". */
  fullName: string;
  cloneUrl: string;
  gitDomain: string;
  provider: string;
}

export interface WorkspaceGitBranch {
  name: string;
  default: boolean;
}

/** Identity a provider needs to resolve branches for one repository. */
export type WorkspaceGitRepositoryRef = Pick<
  WorkspaceGitRepository,
  "fullName" | "gitDomain" | "provider"
>;

export interface SharedWorkspaceGitRepositoriesApi {
  list(): Promise<WorkspaceGitRepository[]>;
  listBranches(
    repository: WorkspaceGitRepositoryRef,
  ): Promise<WorkspaceGitBranch[]>;
}

export interface IssueAttachmentContext {
  projectId: string;
  issueId: string;
}

export interface SharedWorkspaceAttachmentsApi {
  list(issueId: string): Promise<CollaborationAttachment[]>;
  listProjectTaskAttachments(
    projectId: string,
  ): Promise<CollaborationAttachment[]>;
  upload(issueId: string, file: File): Promise<CollaborationAttachment>;
  importContexts(
    issueId: string,
    contextIds: number[],
  ): Promise<CollaborationAttachment[]>;
  access(
    attachmentId: string,
    context?: IssueAttachmentContext,
  ): Promise<WorkspaceBinaryAccess>;
  read(attachmentId: string, context?: IssueAttachmentContext): Promise<Blob>;
  download?(
    attachmentId: string,
    filename: string,
    context?: IssueAttachmentContext,
  ): Promise<void>;
  remove(attachmentId: string, context?: IssueAttachmentContext): Promise<void>;
}

export interface SharedWorkspaceCollaboratorsApi {
  list(issueId: string): Promise<WorkspaceIssueCollaborator[]>;
  add(issueId: string, userId: number): Promise<WorkspaceIssueCollaborator>;
  remove(issueId: string, userId: number): Promise<void>;
}

export interface SharedWorkspaceTaskBindingsApi {
  list(issueId: string, projectId?: string): Promise<WorkspaceTaskBinding[]>;
  bindTask(
    issueId: string,
    task: import("@wegent/chat-core/runtime").RuntimeTaskAddress,
    title?: string | null,
  ): Promise<void>;
  unbindTask(
    issueId: string,
    task: import("@wegent/chat-core/runtime").RuntimeTaskAddress,
  ): Promise<void>;
}

export interface SharedWorkspaceMembersApi {
  list(projectId: string): Promise<CollaborationMember[]>;
  searchUsers(query: string): Promise<CollaborationUser[]>;
  add(
    projectId: string,
    userId: number,
    role?: Exclude<CollaborationRole, "Owner">,
  ): Promise<CollaborationMember>;
  update(
    projectId: string,
    userId: number,
    input: {
      role?: Exclude<CollaborationRole, "Owner">;
      capabilityDescription?: string;
    },
  ): Promise<CollaborationMember>;
  remove(projectId: string, userId: number): Promise<void>;
}

export interface SharedWorkspaceFilesApi {
  list(projectId: string, prefix?: string): Promise<CollaborationFile[]>;
  listDeliveryFiles(projectId: string): Promise<WorkspaceDeliveryFile[]>;
  createFolder(projectId: string, path: string): Promise<CollaborationFile>;
  upload(
    projectId: string,
    file: File,
    path?: string,
  ): Promise<CollaborationFile>;
  access(fileId: string): Promise<WorkspaceBinaryAccess>;
  read(fileId: string): Promise<Blob>;
  move(
    fileId: string,
    path: string,
    version: number,
  ): Promise<CollaborationFile>;
  remove(fileId: string, recursive?: boolean): Promise<void>;
  accessDeliveryFile(assetId: string): Promise<WorkspaceBinaryAccess>;
  readDeliveryFile(assetId: string): Promise<Blob>;
}

export interface SharedWorkspaceDeliveriesApi {
  list(issueId: string): Promise<WorkspaceDelivery[]>;
  get(deliveryId: string): Promise<WorkspaceDelivery>;
  create(
    issueId: string,
    input: {
      title?: string;
      markdown: string;
      chat?: Record<string, unknown>;
      sourceTask?: WorkspaceRuntimeTaskAddress;
    },
  ): Promise<WorkspaceDelivery>;
  addAsset(
    deliveryId: string,
    file: File,
    relativePath: string,
  ): Promise<WorkspaceDeliveryAsset>;
  finalize(
    deliveryId: string,
    input: { fulfillments: Array<Record<string, unknown>> },
  ): Promise<WorkspaceDelivery>;
  discardDraft(deliveryId: string): Promise<void>;
  update?(
    deliveryId: string,
    input: WorkspaceDeliveryUpdate,
  ): Promise<WorkspaceDelivery>;
}

export interface WorkspaceDeliveryUpdate {
  title: string;
  version: number;
  markdown: string;
  chat: Record<string, unknown> | null;
  retained_asset_ids: string[];
  files: Array<{ relative_path: string; file: File }>;
}

export interface SharedWorkspaceExecutionsApi {
  list(
    projectId: string,
    filters?: {
      agentId?: string;
      status?: string;
      includeTerminal?: boolean;
      issueId?: string;
    },
  ): Promise<CollaborationExecution[]>;
  stop(
    projectId: string,
    executionId: number,
  ): Promise<{ id: number; status: string }>;
}

export interface SharedWorkspaceAutomationsApi {
  list(projectId: string): Promise<WorkspaceAutomationRule[]>;
  create(
    projectId: string,
    input: WorkspaceAutomationInput & { onUnavailableModel?: "save_disabled" },
  ): Promise<WorkspaceAutomationRule>;
  migrateWorkflow(
    projectId: string,
    input: Record<string, unknown> & { automation: WorkspaceAutomationInput },
  ): Promise<{ automation: WorkspaceAutomationRule; projectVersion: number }>;
  update(
    projectId: string,
    automationId: string,
    input: Partial<WorkspaceAutomationInput> & { version: number },
  ): Promise<WorkspaceAutomationRule>;
  remove(
    projectId: string,
    automationId: string,
  ): Promise<{ projectVersion: number; workflowAutomationId: string | null }>;
  runNow(
    projectId: string,
    automationId: string,
  ): Promise<WorkspaceAutomationRun>;
  listRuns(
    projectId: string,
    automationId: string,
  ): Promise<WorkspaceAutomationRun[]>;
  cancelRun(projectId: string, runId: string): Promise<WorkspaceAutomationRun>;
  retryRun(projectId: string, runId: string): Promise<WorkspaceAutomationRun>;
}

export interface SharedWorkspaceIncomingHooksApi {
  catalog(): Promise<Array<Record<string, unknown>>>;
  list(projectId: string): Promise<WorkspaceIncomingHook[]>;
  create(
    projectId: string,
    input: Record<string, unknown>,
  ): Promise<WorkspaceIncomingHook>;
  update(
    projectId: string,
    hookId: string,
    input: Record<string, unknown> & { version: number },
  ): Promise<WorkspaceIncomingHook>;
  rotate(projectId: string, hookId: string): Promise<WorkspaceIncomingHook>;
  remove(projectId: string, hookId: string): Promise<void>;
  listEvents(
    projectId: string,
    hookId: string,
    limit?: number,
  ): Promise<Array<Record<string, unknown>>>;
}

export interface SharedWorkspaceRuntimeProfilesApi {
  list(): Promise<WorkspaceRuntimeProfile[]>;
  create(input: Record<string, unknown>): Promise<WorkspaceRuntimeProfile>;
  update(
    profileId: string,
    input: Record<string, unknown> & { version: number },
  ): Promise<WorkspaceRuntimeProfile>;
  remove(profileId: string): Promise<void>;
  getProjectDefault(projectId: string): Promise<{
    projectId: string;
    userId: number;
    runtimeProfileId: string | null;
  }>;
  setProjectDefault(
    projectId: string,
    runtimeProfileId: string,
  ): Promise<{
    projectId: string;
    userId: number;
    runtimeProfileId: string | null;
  }>;
  selectExecution(
    projectId: string,
    executionId: number,
    runtimeProfileId: string,
    version: number,
  ): Promise<CollaborationExecution>;
}

export interface SharedWorkspaceAgentsApi {
  remove(projectId: string, agentId: string, version: number): Promise<void>;
  list(
    projectId: string,
    options?: { includeArchived?: boolean; forceRefresh?: boolean },
  ): Promise<WorkspaceProjectAgent[]>;
  create(
    projectId: string,
    input: Record<string, unknown>,
    store?: CollaborationProject["project_store"],
  ): Promise<WorkspaceProjectAgent>;
  update(
    projectId: string,
    agentId: string,
    input: Record<string, unknown>,
  ): Promise<WorkspaceProjectAgent>;
}

/**
 * The one cloud-domain API consumed by the shared workspace UI.
 *
 * Transport envelopes and casing conversion belong in the host adapter.
 * Electron runtime orchestration does not belong here.
 */
export type RuntimeDeviceAccess = "allowed" | "app-local-only" | "unavailable";

export interface SharedWorkspaceRuntimeApi extends RuntimeConversationClient {
  /** Absent for in-process hosts; remote hosts must supply their device policy. */
  checkDeviceAccess?(
    deviceIds: string[],
  ): Promise<Record<string, RuntimeDeviceAccess>>;
  quickPhrases?: ReturnType<
    typeof import("@wegent/chat-core/composer-quick-phrases").createQuickPhrasePreferencesStore
  >;
  composer?: Omit<
    ReturnType<
      typeof import("@wegent/chat-core/runtime-composer-api").createRuntimeComposerApi
    >,
    "readPluginImage"
  > &
    Partial<
      Pick<
        ReturnType<
          typeof import("@wegent/chat-core/runtime-composer-api").createRuntimeComposerApi
        >,
        "readPluginImage"
      >
    >;
  executeCommand: import("@wegent/chat-core/runtime-file-changes").RuntimeFileChangesPort["executeCommand"];
  fileChangesFromError(cause: unknown): unknown;
  listDevices(): Promise<
    import("@wegent/chat-core/execution-project").DeviceInfo[]
  >;
  subscribeChatStream(
    handlers: import("@wegent/chat-core/runtime-stream-types").ChatStreamHandlers,
  ): Promise<() => void>;
  work: ReturnType<
    typeof import("@wegent/chat-core/runtime-conversation-api").createRuntimeConversationApi
  >;
  listModels(
    deviceId: string,
  ): Promise<import("@wegent/chat-core/models").UnifiedModel[]>;
  uploadAttachment(
    file: File,
    onProgress?: (progress: number) => void,
  ): Promise<import("@wegent/chat-core/runtime").Attachment>;
  deleteAttachment(id: number): Promise<void>;
  openModelSettings(): void;
  readAttachment(id: number): Promise<Blob>;
  readWorkspaceFile(
    reference: import("@wegent/chat-core/runtime").RuntimeWorkspaceFileReference,
    mimeType?: string,
  ): Promise<Blob>;
}

export interface WorkspaceStandInWorkspace {
  projectKey: string;
  executionMode: "current_workspace" | "git_worktree";
  branch?: string | null;
}

export interface WorkspaceStandInSettings {
  goalMode?: boolean;
  modelOptions?: Record<string, string>;
  model?: import("../agent-form/runnerRouting").RunnerModelIdentity | null;
  workspace?: WorkspaceStandInWorkspace | null;
  id?: string;
  name?: string;
  tags?: string[];
  enabled: boolean;
  prompt: string;
  executionDeviceId: string;
  version: number;
}

export interface SharedWorkspaceApi {
  metrics?: import("../metrics/types").CollaborationMetricsApi;
  milestones?: import("../milestones/types").MilestonesApi;
  standIn?: {
    run?(
      projectId: string,
      issueId: string,
      deviceId: string,
      standInId?: string,
    ): Promise<WorkspaceRuntimeTaskAddress>;
    get(
      projectId: string,
      deviceId?: string,
      standInId?: string,
    ): Promise<WorkspaceStandInSettings>;
    save(
      projectId: string,
      settings: WorkspaceStandInSettings,
      deviceId?: string,
    ): Promise<WorkspaceStandInSettings>;
  };
  /** Device-addressed execution transcripts and live runtime events. */
  runtime?: SharedWorkspaceRuntimeApi;
  /** Live project threads, when supported by the host. */
  activity?: import("@wegent/chat-core").ProjectChatClient;
  workspaces?: SharedCollaborationWorkspacesApi;
  resources?: SharedCollaborationResourcesApi;
  gitRepositories?: SharedWorkspaceGitRepositoriesApi;
  projects: SharedWorkspaceProjectsApi;
  myWork?: SharedWorkspaceMyWorkApi;
  issues: SharedWorkspaceIssuesApi;
  comments: SharedWorkspaceCommentsApi;
  assignments?: SharedWorkspaceAssignmentsApi;
  assignmentReceipts?: {
    list(issueId: string): Promise<CollaborationAssignmentReceipt[]>;
    acknowledge(
      issueId: string,
      assignmentId: string,
      userId: number,
    ): Promise<unknown>;
  };
  attachments: SharedWorkspaceAttachmentsApi;
  collaborators: SharedWorkspaceCollaboratorsApi;
  taskBindings: SharedWorkspaceTaskBindingsApi;
  members: SharedWorkspaceMembersApi;
  files: SharedWorkspaceFilesApi;
  deliveries: SharedWorkspaceDeliveriesApi;
  executions: SharedWorkspaceExecutionsApi;
  automations?: SharedWorkspaceAutomationsApi;
  incomingHooks?: SharedWorkspaceIncomingHooksApi;
  automationExecutionCatalog?: SharedWorkspaceAutomationExecutionCatalogApi;
  runtimeProfiles: SharedWorkspaceRuntimeProfilesApi;
  agents: SharedWorkspaceAgentsApi;
}

export interface WorkspaceRuntimeTaskAddress {
  deviceId: string;
  taskId: string;
  backendTaskId?: number | null;
  wegentTeamId?: number | null;
  modelSelection?: ModelSelectionConfig | null;
}

/** Wework-only bridge between cloud issues and the local desktop runtime. */
export interface WeworkWorkspaceRuntimePort {
  findIssueForTask(
    task: WorkspaceRuntimeTaskAddress,
  ): Promise<CollaborationIssue>;
  findCloudContextForTask(task: WorkspaceRuntimeTaskAddress): Promise<{
    project: CollaborationProject;
    issueId: string | null;
  }>;
  bindTask(
    issueId: string,
    task: WorkspaceRuntimeTaskAddress,
    taskTitle?: string | null,
    dispatch?: {
      humanAssignmentId: string;
      dispatchId: string;
      dispatchRoundId: string;
      assignmentId: string;
    } | null,
  ): Promise<WorkspaceRuntimeTaskAddress | void>
  unbindTask(issueId: string, task: WorkspaceRuntimeTaskAddress): Promise<void>;
  unbindCloudContext(task: WorkspaceRuntimeTaskAddress): Promise<void>;
  trackProjectTask(
    projectId: string,
    task: WorkspaceRuntimeTaskAddress,
    title: string,
    description: string,
  ): Promise<{ issue: CollaborationIssue }>;
  reportExecutionLifecycle(
    projectId: string,
    executionId: number,
    event:
      | {
          type: "heartbeat";
          runtimeDeviceId: string | null;
          runtimeTaskId: string | null;
        }
      | {
          type: "start_requested";
          runtimeDeviceId: string;
          runtimeTaskId: string;
        }
      | {
          type: "dispatch_unknown";
          runtimeDeviceId: string;
          runtimeTaskId: string;
          error: string;
        }
      | {
          type: "runtime_start";
          runtimeDeviceId: string;
          runtimeTaskId: string;
          prompt: string | null;
          model?: string | null;
        }
      | { type: "dispatch_failed"; error: string },
  ): Promise<CollaborationExecution | null>;
}

/** Browser-only integration points. These are effects, not workspace API. */
export interface WebWorkspaceHostPort {
  navigate(path: string): void;
  openExternal(url: string): void;
  notify(message: string, kind: "success" | "error"): void;
  getSourceTaskSelection?(): { taskId: number; subtaskIds?: number[] } | null;
}

/** Cross-host effects used by the shared UI. */
export interface SharedWorkspaceHostPort {
  saveFile(input: { blob: Blob; filename: string }): Promise<void>;
  navigate(location: {
    projectId: string | null;
    issueId: string | null;
    view: string;
  }): void;
  openExternal(url: string): void;
  notify(message: string, kind: "success" | "error"): void;
}
