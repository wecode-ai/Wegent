// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  WorkspaceDeliveryUpdate,
  SharedWorkspaceApi,
  IssueAttachmentContext,
} from "../ports/SharedWorkspaceApi";
import type { ModelSelectionConfig } from "@wegent/chat-core/runtime-stream-types";
import type {
  CollaborationAttachment,
  CollaborationGroup,
  CollaborationIssue,
  CollaborationMember,
  CollaborationOwnedAgent,
} from "../types";
import type { ExecutionDisplayStatus } from "./executionStatus";
import { createIssueAttachmentPort } from "./createIssueAttachmentPort";
import {
  createIssueAssigneeResources,
  type IssueAssigneeResourceProject,
} from "./issueAssigneeResources";

export interface SharedIssueDetailTaskBinding {
  stand_in_pending?: boolean | null;
  id: string;
  cloud_project_id: string;
  loop_item_id: string | null;
  task_user_id: number;
  device_id: string;
  task_id: string;
  task_title: string | null;
  backend_task_id: number | null;
  modelSelection?: ModelSelectionConfig | null;
  executionContext?: {
    runtime?: string | null;
    threadId?: string | null;
    workspacePath?: string | null;
    workspaceKind?: string | null;
    worktreeId?: string | null;
  } | null;
  binding_type?: "system" | "user";
  human_assignment_id?: string | null;
  dispatch_id?: string | null;
  linked_at: string;
}

export interface SharedIssueDetailTaskExecutionState {
  status: ExecutionDisplayStatus;
  queuePosition?: number | null;
  waitingForUserInput?: boolean;
}

export interface SharedIssueDetailCollaborator {
  id: string;
  loop_item_id: string;
  user_id: number;
  user_name: string;
  email: string | null;
  source: string;
  added_by_user_id: number;
  created_at: string;
}

export interface DeliveryFileSource {
  loadFile(): Promise<Blob>
  download(): Promise<void>
}

export interface SharedIssueDetailDeliveryAsset {
  id: string;
  kind: string;
  display_name: string;
  relative_path: string;
  content_type: string | null;
  size_bytes: number;
  sha256: string;
}

export interface SharedIssueDetailDelivery {
  has_notes?: boolean;
  message_count?: number;
  title?: string;
  version?: number;
  source_task_snapshot?: Record<string, unknown> | null;
  created_by_user_id?: number | null;
  delivery_correlation_id?: string | null;
  markdown?: string;
  chat?: Record<string, unknown> | null;
  id: string;
  loop_item_id: string;
  status: "draft" | "delivered";
  assets: SharedIssueDetailDeliveryAsset[];
  fulfillments: Array<Record<string, unknown>>;
  created_at: string;
  delivered_at: string | null;
}

export interface SharedIssueDetailDeliveryDetail extends SharedIssueDetailDelivery {
  markdown: string;
  chat: Record<string, unknown> | null;
}

export interface SharedIssueDetailAgent {
  runtime?: string;
  id: string;
  name: string;
  status?: string;
  teamId?: number;
  canUse?: boolean
}

export interface SharedIssueDetailCreateInput {
  request_id?: string;
  milestone_id?: string | null;
  title: string;
  description?: string;
  status?: string;
  priority?: CollaborationIssue["priority"];
  start_at?: string;
  due_at?: string;
  parent_id?: string | null;
  tags?: string[];
  local_project_id?: number | null;
  local_project_name?: string | null;
  assignment_pending?: boolean;
  assignee_user_id?: number | null;
  assignee_agent_id?: string | null;
  assignee_group_id?: string | null;
  notify_assignee?: boolean;
  creator_name?: string;
}

export interface SharedIssueDetailUpdateInput {
  milestone_id?: string | null;
  version: number;
  security_level?: "open" | "related";
  title?: string;
  description?: string;
  status?: string;
  priority?: CollaborationIssue["priority"];
  parent_id?: string | null;
  assignee_user_id?: number | null;
  assignee_agent_id?: string | null;
  assignee_team_id?: number | null;
  assignee_group_id?: string | null;
  notify_assignee?: boolean;
  redeliver?: boolean;
  resume_dispatch_id?: string;
  start_at?: string | null;
  due_at?: string | null;
  tags?: string[];
}

export interface SharedIssueDetailPort {
  hierarchy?: {
    projects: SharedWorkspaceApi["projects"]["list"];
    issues: SharedWorkspaceApi["issues"]["list"];
  };
  milestones?: SharedWorkspaceApi["milestones"];
  issues: Pick<SharedWorkspaceApi["issues"], "submitRound" | "decideRound"> & {
    get(issueId: string): Promise<CollaborationIssue>;
    create(
      projectId: string,
      input: SharedIssueDetailCreateInput,
    ): Promise<CollaborationIssue>;
    update(
      issueId: string,
      input: SharedIssueDetailUpdateInput,
    ): Promise<CollaborationIssue>;
  };
  attachments: {
    canUpload?: boolean;
    list(issueId: string): Promise<CollaborationAttachment[]>;
    upload(issueId: string, file: File): Promise<CollaborationAttachment>;
    read(attachmentId: string): Promise<Blob>;
    download(attachmentId: string, filename: string): Promise<void>;
    remove(attachmentId: string): Promise<void>;
  };
  collaborators: {
    editingSupported?: boolean;
    canEdit?: boolean;
    searchUsers?: SharedWorkspaceApi["members"]["searchUsers"];
    list(issueId: string): Promise<SharedIssueDetailCollaborator[]>;
    add(
      issueId: string,
      userId: number,
    ): Promise<SharedIssueDetailCollaborator>;
    remove(issueId: string, userId: number): Promise<void>;
  };
  taskBindings: {
    list(
      issueId: string,
      projectId?: string | number | null,
    ): Promise<SharedIssueDetailTaskBinding[]>;
  };
  members: {
    searchUsers?: SharedWorkspaceApi["members"]["searchUsers"];
    list(projectId: string): Promise<CollaborationMember[]>;
  };
  agents: {
    list(projectId: string): Promise<SharedIssueDetailAgent[]>;
  };
  agentResources?: {
    list(
      project: IssueAssigneeResourceProject,
    ): Promise<CollaborationOwnedAgent[]>;
    bind(
      project: IssueAssigneeResourceProject,
      resourceId: string,
    ): Promise<string>;
  };
  collaborationGroups: {
    list(projectId: string): Promise<CollaborationGroup[]>;
  };
  deliveries: {
    openFile?(id: string, filename: string): DeliveryFileSource
    list(issueId: string): Promise<SharedIssueDetailDelivery[]>;
    get(deliveryId: string): Promise<SharedIssueDetailDeliveryDetail>;
    update?(
      deliveryId: string,
      input: WorkspaceDeliveryUpdate,
    ): Promise<SharedIssueDetailDeliveryDetail>;
    loadSourceMessages?(
      delivery: SharedIssueDetailDeliveryDetail,
    ): Promise<unknown[]>;
  };
}

export type SharedIssueDetailWorkspaceApi = Omit<
  Pick<
    SharedWorkspaceApi,
    | "milestones"
    | "issues"
    | "assignmentReceipts"
    | "attachments"
    | "collaborators"
    | "taskBindings"
    | "members"
    | "deliveries"
  >,
  never
> & {
  agents: Pick<SharedWorkspaceApi["agents"], "list"> &
    Partial<Pick<SharedWorkspaceApi["agents"], "create">>;
  files?: Pick<SharedWorkspaceApi['files'], 'readDeliveryFile'>
  workspaces?: SharedWorkspaceApi["workspaces"];
  projects?: Partial<Pick<SharedWorkspaceApi["projects"], "list" | "listForIssueHierarchy" | "listCollaborationGroups">>;
  runtime?: SharedWorkspaceApi["runtime"];
};

export function toSharedIssueDetailTaskBinding(
  binding: Awaited<
    ReturnType<SharedWorkspaceApi["taskBindings"]["list"]>
  >[number],
): SharedIssueDetailTaskBinding {
  return {
    id: binding.id,
    cloud_project_id: binding.projectId,
    loop_item_id: binding.issueId,
    task_user_id: binding.taskUserId,
    device_id: binding.deviceId,
    task_id: binding.taskId,
    task_title: binding.taskTitle,
    backend_task_id: binding.backendTaskId,
    modelSelection: binding.modelSelection,
    executionContext: binding.executionContext,
    binding_type: binding.bindingType,
    human_assignment_id: binding.humanAssignmentId,
    stand_in_pending: binding.standInPending,
    dispatch_id: binding.dispatchId,
    linked_at: binding.linkedAt,
  };
}

function toCollaborator(
  collaborator: Awaited<
    ReturnType<SharedWorkspaceApi["collaborators"]["list"]>
  >[number],
): SharedIssueDetailCollaborator {
  return {
    id: collaborator.id,
    loop_item_id: collaborator.issueId,
    user_id: collaborator.userId,
    user_name: collaborator.userName,
    email: collaborator.email,
    source: collaborator.source,
    added_by_user_id: collaborator.addedByUserId,
    created_at: collaborator.createdAt,
  };
}

function toDelivery(
  delivery: Awaited<
    ReturnType<SharedWorkspaceApi["deliveries"]["list"]>
  >[number],
): SharedIssueDetailDelivery {
  return {
    id: delivery.id,
    title: delivery.title,
    has_notes: delivery.hasNotes,
    message_count: delivery.messageCount,
    version: delivery.version,
    source_task_snapshot: delivery.sourceTaskSnapshot,
    created_by_user_id: delivery.createdByUserId,
    delivery_correlation_id: delivery.deliveryCorrelationId,
    markdown: delivery.markdown,
    chat: delivery.chat,
    loop_item_id: delivery.issueId,
    status: delivery.status,
    assets: delivery.assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      display_name: asset.displayName,
      relative_path: asset.relativePath,
      content_type: asset.contentType,
      size_bytes: asset.sizeBytes,
      sha256: asset.sha256,
    })),
    fulfillments: delivery.fulfillments,
    created_at: delivery.createdAt,
    delivered_at: delivery.deliveredAt,
  };
}

function toDeliveryDetail(
  delivery: Awaited<ReturnType<SharedWorkspaceApi["deliveries"]["get"]>>,
): SharedIssueDetailDeliveryDetail {
  return {
    ...toDelivery(delivery),
    markdown: delivery.markdown ?? "",
    chat: delivery.chat ?? null,
  };
}

/**
 * Canonical cloud controller used by every host rendering the shared issue
 * detail. Desktop-only effects are injected instead of encoded in the cloud
 * DTO adapter.
 */
export function createSharedIssueDetailPort(
  api: SharedIssueDetailWorkspaceApi,
  saveFile: (blob: Blob, filename: string) => Promise<void>,
  getTranscript = api.runtime?.getTranscript,
  attachmentContext?: IssueAttachmentContext,
): SharedIssueDetailPort {
  const { projects, files } = api
  const listProjects = projects?.listForIssueHierarchy ?? projects?.list;

  return {
    hierarchy: listProjects && api.issues.list
      ? { projects: listProjects, issues: api.issues.list }
      : undefined,
    milestones: api.milestones,
    issues: {
      submitRound: api.issues.submitRound,
      decideRound: api.issues.decideRound,
      get: api.issues.get,
      create: (projectId, input) =>
        api.issues.create(projectId, {
          ...(input.request_id !== undefined
            ? { requestId: input.request_id }
            : {}),
          milestoneId: input.milestone_id,
          title: input.title,
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.start_at !== undefined ? { startAt: input.start_at } : {}),
          ...(input.due_at !== undefined ? { dueAt: input.due_at } : {}),
          ...(input.parent_id !== undefined
            ? { parentId: input.parent_id }
            : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.local_project_id !== undefined
            ? { localProjectId: input.local_project_id }
            : {}),
          ...(input.local_project_name !== undefined
            ? { localProjectName: input.local_project_name }
            : {}),
          ...(input.assignment_pending ? { assignmentPending: true } : {}),
          ...(input.assignee_user_id !== undefined
            ? { assigneeUserId: input.assignee_user_id }
            : {}),
          ...(input.notify_assignee !== undefined
            ? { notifyAssignee: input.notify_assignee }
            : {}),
        }),
      update: (issueId, input) =>
        api.issues.update(issueId, {
          version: input.version,
          ...(input.milestone_id !== undefined
            ? { milestoneId: input.milestone_id }
            : {}),
          ...(input.security_level !== undefined
            ? { securityLevel: input.security_level }
            : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.parent_id !== undefined
            ? { parentId: input.parent_id }
            : {}),
          ...(input.assignee_user_id !== undefined
            ? { assigneeUserId: input.assignee_user_id }
            : {}),
          ...(input.assignee_agent_id !== undefined
            ? { assigneeAgentId: input.assignee_agent_id }
            : {}),
          ...(input.assignee_team_id !== undefined
            ? { assigneeTeamId: input.assignee_team_id }
            : {}),
          ...(input.assignee_group_id !== undefined
            ? { assigneeGroupId: input.assignee_group_id }
            : {}),
          ...(input.notify_assignee !== undefined
            ? { notifyAssignee: input.notify_assignee }
            : {}),
          ...(input.resume_dispatch_id ? { resumeDispatchId: input.resume_dispatch_id } : {}),
          ...(input.redeliver !== undefined ? { redeliver: input.redeliver } : {}),
          ...(input.start_at !== undefined ? { startAt: input.start_at } : {}),
          ...(input.due_at !== undefined ? { dueAt: input.due_at } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
        }),
    },
    attachments: createIssueAttachmentPort({
      api: api.attachments,
      context: attachmentContext,
      saveFile,
    }),
    collaborators: {
      list: (issueId) =>
        api.collaborators
          .list(issueId)
          .then((items) => items.map(toCollaborator)),
      add: (issueId, userId) =>
        api.collaborators.add(issueId, userId).then(toCollaborator),
      remove: api.collaborators.remove,
    },
    taskBindings: {
      list: (issueId, projectId) =>
        api.taskBindings
          .list(issueId, projectId == null ? undefined : String(projectId))
          .then((items) => items.map(toSharedIssueDetailTaskBinding)),
    },
    members: api.members,
    agentResources: createIssueAssigneeResources(api),
    agents: {
      list: (projectId) =>
        api.agents.list(projectId).then((agents) =>
          agents.map((agent) => ({
            id: agent.id,
            runtime: agent.runtime,
            ...((agent.canUse ?? agent.can_use) === false ? { canUse: false } : {}),
            name: String(agent.displayName || agent.display_name || agent.name),
            status: typeof agent.status === "string" ? agent.status : undefined,
            ...((agent.team_id ?? agent.wegentTeamId ?? agent.wegent_team_id) ==
            null
              ? {}
              : {
                  teamId: Number(
                    agent.team_id ?? agent.wegentTeamId ?? agent.wegent_team_id,
                  ),
                }),
          })),
        ),
    },
    collaborationGroups: {
      list: (projectId) =>
        projects?.listCollaborationGroups?.(projectId) ?? Promise.resolve([]),
    },
    deliveries: {
      ...(files?.readDeliveryFile
        ? {
            openFile(id: string, filename: string) {
              // Only the open viewer shares this read. Reopening must recheck access.
              let pending: Promise<Blob> | undefined
              const loadFile = () => {
                return (pending ??= files.readDeliveryFile(id).catch(error => {
                  pending = undefined
                  throw error
                }))
              }
              return { loadFile, download: async () => saveFile(await loadFile(), filename) }
            },
          }
        : {}),
      ...(api.deliveries.update
        ? {
            update: (id: string, input: WorkspaceDeliveryUpdate) =>
              api.deliveries.update!(id, input).then(toDeliveryDetail),
          }
        : {}),
      ...(getTranscript
        ? {
            loadSourceMessages: async (
              delivery: SharedIssueDetailDeliveryDetail,
            ) => {
              const snapshot = delivery.source_task_snapshot;
              const deviceId = snapshot?.deviceId ?? snapshot?.device_id;
              const taskId = snapshot?.taskId ?? snapshot?.task_id;
              if (typeof deviceId !== "string" || typeof taskId !== "string")
                throw new Error("Delivery source is unavailable");
              const messages: unknown[] = [];
              let beforeCursor: string | null = null;
              do {
                const result = await getTranscript({
                  deviceId,
                  taskId,
                  beforeCursor,
                  includeFullContent: true,
                });
                if (result.historyUnavailable)
                  throw new Error("Delivery source is unavailable");
                messages.unshift(...result.messages);
                if (!result.hasMoreBefore) break;
                if (
                  !result.beforeCursor ||
                  result.beforeCursor === beforeCursor
                )
                  throw new Error("Invalid transcript pagination");
                beforeCursor = result.beforeCursor;
              } while (true);
              return messages;
            },
          }
        : {}),
      list: (issueId) =>
        api.deliveries.list(issueId).then((items) => items.map(toDelivery)),
      get: (deliveryId) =>
        api.deliveries.get(deliveryId).then(toDeliveryDetail),
    },
  };
}
