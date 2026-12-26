// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  WorkspaceDelivery,
  WorkspaceDeliveryAsset,
  WorkspaceGitBranch,
  WorkspaceGitRepository,
  WorkspaceIssueCollaborator,
  WorkspaceTaskBinding,
} from "../ports/SharedWorkspaceApi";
import type { ModelSelectionConfig } from "@wegent/chat-core/runtime-stream-types";
import type {
  CollaborationAssignment,
  DirectHumanAssignmentReceipt,
  CollaborationExecution,
  CollaborationExecutionEnvironment,
  CollaborationOwnedAgent,
  CollaborationPlatformResources,
  CollaborationWorkspace,
  CollaborationWorkspaceNavigationContext,
} from "../types";

type WorkspaceDto = object | Record<string, unknown>;

function asRecord(input: unknown): Record<string, unknown> {
  return input as Record<string, unknown>;
}

function nullableString(value: unknown): string | null {
  return value == null ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function finiteNullableNumber(value: unknown): number | null {
  const number = nullableNumber(value);
  return number != null && Number.isFinite(number) ? number : null;
}

function camelOrSnake(
  row: Record<string, unknown>,
  camel: string,
  snake: string,
): unknown {
  return row[camel] ?? row[snake];
}

export function mapWorkspaceTaskBindingDto(
  input: WorkspaceDto,
  contextProjectId?: string,
): WorkspaceTaskBinding {
  const row = asRecord(input);
  const projectId = row.cloud_project_id ?? row.projectId ?? contextProjectId;
  if (projectId == null) {
    throw new Error(
      `Workspace task binding ${String(row.id)} is missing cloud_project_id`,
    );
  }
  const bindingType = row.binding_type ?? row.bindingType;
  return {
    id: String(row.id),
    projectId: String(projectId),
    issueId: nullableString(row.loop_item_id ?? row.issueId),
    taskUserId: Number(row.task_user_id ?? row.taskUserId),
    deviceId: String(row.device_id ?? row.deviceId ?? ""),
    taskId: String(row.task_id ?? row.taskId ?? ""),
    taskTitle: nullableString(row.task_title ?? row.taskTitle),
    backendTaskId: nullableNumber(row.backend_task_id ?? row.backendTaskId),
    ...((row.stand_in_pending ?? row.standInPending) == null
      ? {}
      : {
          standInPending: (row.stand_in_pending ?? row.standInPending) === true,
        }),
    humanAssignmentId: nullableString(
      row.human_assignment_id ?? row.humanAssignmentId,
    ),
    dispatchId: nullableString(row.dispatch_id ?? row.dispatchId),
    dispatchRoundId: nullableString(
      row.dispatch_round_id ?? row.dispatchRoundId,
    ),
    assignmentId: nullableString(row.assignment_id ?? row.assignmentId),
    modelSelection:
      (row.modelSelection as ModelSelectionConfig | null | undefined) ??
      (row.model_selection as ModelSelectionConfig | null | undefined) ??
      null,
    executionContext:
      (row.executionContext as WorkspaceTaskBinding["executionContext"]) ??
      (row.execution_context as WorkspaceTaskBinding["executionContext"]) ??
      null,
    ...(bindingType === "system" || bindingType === "user"
      ? { bindingType }
      : {}),
    linkedAt: String(row.linked_at ?? row.linkedAt ?? ""),
  };
}

export function mapWorkspaceIssueCollaboratorDto(
  input: WorkspaceDto,
): WorkspaceIssueCollaborator {
  const row = asRecord(input);
  return {
    id: String(row.id),
    issueId: String(row.loop_item_id ?? row.issueId ?? ""),
    userId: Number(row.user_id ?? row.userId),
    userName: String(row.user_name ?? row.userName ?? ""),
    email: nullableString(row.email),
    source: String(row.source ?? ""),
    addedByUserId: Number(row.added_by_user_id ?? row.addedByUserId),
    createdAt: String(row.created_at ?? row.createdAt ?? ""),
  };
}

export function mapWorkspaceDeliveryAssetDto(
  input: WorkspaceDto,
): WorkspaceDeliveryAsset {
  const row = asRecord(input);
  return {
    id: String(row.id),
    kind: String(row.kind ?? ""),
    displayName: String(row.display_name ?? row.displayName ?? ""),
    relativePath: String(row.relative_path ?? row.relativePath ?? ""),
    contentType: nullableString(row.content_type ?? row.contentType),
    sizeBytes: Number(row.size_bytes ?? row.sizeBytes),
    sha256: String(row.sha256 ?? ""),
  };
}

export function mapWorkspaceDeliveryDto(
  input: WorkspaceDto,
): WorkspaceDelivery {
  const row = asRecord(input);
  const markdown = row.markdown;
  const hasNotes = row.has_notes ?? row.hasNotes;
  return {
    title: String(row.title ?? ""),
    hasNotes: typeof hasNotes === "boolean" ? hasNotes : undefined,
    messageCount: nullableNumber(row.message_count ?? row.messageCount) ?? undefined,
    version: Number(row.version ?? 1),
    sourceTaskSnapshot: (row.source_task_snapshot ??
      row.sourceTaskSnapshot ??
      null) as Record<string, unknown> | null,
    id: String(row.id),
    createdByUserId:
      row.created_by_user_id == null && row.createdByUserId == null
        ? null
        : Number(row.created_by_user_id ?? row.createdByUserId),
    deliveryCorrelationId: nullableString(
      row.delivery_correlation_id ?? row.deliveryCorrelationId,
    ),
    issueId: String(row.loop_item_id ?? row.issueId ?? ""),
    status: row.status === "delivered" ? "delivered" : "draft",
    ...(markdown === undefined ? {} : { markdown: String(markdown) }),
    chat: (row.chat as Record<string, unknown> | null | undefined) ?? null,
    assets: Array.isArray(row.assets)
      ? row.assets.map((asset) =>
          mapWorkspaceDeliveryAssetDto(asset as WorkspaceDto),
        )
      : [],
    fulfillments: Array.isArray(row.fulfillments)
      ? row.fulfillments.map((item) => ({
          ...(item as Record<string, unknown>),
        }))
      : [],
    createdAt: String(row.created_at ?? row.createdAt ?? ""),
    deliveredAt: nullableString(row.delivered_at ?? row.deliveredAt),
  };
}

export function mapCollaborationExecutionDto(
  input: WorkspaceDto,
): CollaborationExecution {
  const row = asRecord(input);
  return {
    id: Number(row.id),
    loop_item_id: String(camelOrSnake(row, "loopItemId", "loop_item_id") ?? ""),
    cloud_project_id: String(
      camelOrSnake(row, "cloudProjectId", "cloud_project_id") ?? "",
    ),
    task_title: String(camelOrSnake(row, "taskTitle", "task_title") ?? ""),
    task_status: nullableString(camelOrSnake(row, "taskStatus", "task_status")),
    task_priority: nullableString(
      camelOrSnake(row, "taskPriority", "task_priority"),
    ),
    executor_type: String(
      camelOrSnake(row, "executorType", "executor_type") ?? "project_robot",
    ),
    agent_id: nullableString(camelOrSnake(row, "agentId", "agent_id")),
    team_id: nullableNumber(camelOrSnake(row, "teamId", "team_id")),
    backend_task_id: nullableNumber(
      camelOrSnake(row, "backendTaskId", "backend_task_id"),
    ),
    execution_environment: nullableString(
      camelOrSnake(row, "executionEnvironment", "execution_environment"),
    ),
    execution_device_id: nullableString(
      camelOrSnake(row, "executionDeviceId", "execution_device_id"),
    ),
    runtime_instance_id: nullableString(
      camelOrSnake(row, "runtimeInstanceId", "runtime_instance_id"),
    ),
    runtime_device_id: nullableString(
      camelOrSnake(row, "runtimeDeviceId", "runtime_device_id"),
    ),
    runtime_task_id: nullableString(
      camelOrSnake(row, "runtimeTaskId", "runtime_task_id"),
    ),
    assigner_user_id: Number(
      camelOrSnake(row, "assignerUserId", "assigner_user_id") ?? 0,
    ),
    executor_owner_user_id: nullableNumber(
      camelOrSnake(row, "executorOwnerUserId", "executor_owner_user_id"),
    ),
    status: String(row.status ?? ""),
    display_state: String(
      camelOrSnake(row, "displayState", "display_state") ?? "unknown",
    ),
    observed_state: String(
      camelOrSnake(row, "observedState", "observed_state") ?? "unconfirmed",
    ),
    sync_state: String(
      camelOrSnake(row, "syncState", "sync_state") ?? "pending",
    ),
    queued_at: nullableString(camelOrSnake(row, "queuedAt", "queued_at")),
    started_at: nullableString(camelOrSnake(row, "startedAt", "started_at")),
    completed_at: nullableString(
      camelOrSnake(row, "completedAt", "completed_at"),
    ),
    error_message: nullableString(
      camelOrSnake(row, "errorMessage", "error_message"),
    ),
    execution_note: nullableString(
      camelOrSnake(row, "executionNote", "execution_note"),
    ),
    runtime_profile_id: nullableString(
      camelOrSnake(row, "runtimeProfileId", "runtime_profile_id"),
    ),
    runtime_source: nullableString(
      camelOrSnake(row, "runtimeSource", "runtime_source"),
    ),
    can_select_runtime: Boolean(
      camelOrSnake(row, "canSelectRuntime", "can_select_runtime"),
    ),
    waiting_runtime_reason: nullableString(
      camelOrSnake(row, "waitingRuntimeReason", "waiting_runtime_reason"),
    ),
    version: Number(row.version ?? 0),
    created_at: String(camelOrSnake(row, "createdAt", "created_at") ?? ""),
    updated_at: String(camelOrSnake(row, "updatedAt", "updated_at") ?? ""),
  };
}

export function mapCollaborationWorkspaceDto(
  input: WorkspaceDto,
): CollaborationWorkspace {
  const row = asRecord(input);
  const executionEnvironment = asRecord(
    row.execution_environment ?? row.executionEnvironment ?? {},
  );
  const repositories = executionEnvironment.repositories;
  const setupSteps =
    executionEnvironment.setup_steps ?? executionEnvironment.setupSteps;
  return {
    ...(typeof row.is_system_default === "boolean"
      ? { is_system_default: row.is_system_default }
      : {}),
    id: String(row.id),
    location: "cloud",
    ...((row.owner_user_id ?? row.ownerUserId) === undefined
      ? {}
      : { owner_user_id: Number(row.owner_user_id ?? row.ownerUserId) }),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    namespace: String(row.namespace ?? "default"),
    access_role: ((row.access_role ?? row.accessRole) === "Reporter"
      ? "Viewer"
      : (row.access_role ??
        row.accessRole ??
        "Viewer")) as CollaborationWorkspace["access_role"],
    member_count: Number(row.member_count ?? row.memberCount ?? 0),
    agent_count: Number(row.agent_count ?? row.agentCount ?? 0),
    execution_environment_count: Number(
      row.execution_environment_count ?? row.executionEnvironmentCount ?? 0,
    ),
    execution_environment: {
      workspace_policy:
        (executionEnvironment.workspace_policy ??
          executionEnvironment.workspacePolicy) === "project"
          ? "project"
          : "git_worktree",
      repositories: Array.isArray(repositories)
        ? repositories.map((value) => {
            const repository = asRecord(value);
            return {
              name: String(repository.name ?? ""),
              url: String(repository.url ?? ""),
              ref: String(repository.ref ?? ""),
              path: String(repository.path ?? ""),
              primary: Boolean(repository.primary),
            };
          })
        : [],
      setup_steps: Array.isArray(setupSteps)
        ? setupSteps.map((value) => {
            const step = asRecord(value);
            return {
              command: String(step.command ?? ""),
              working_directory: String(
                step.working_directory ?? step.workingDirectory ?? "",
              ),
            };
          })
        : [],
      fingerprint: String(executionEnvironment.fingerprint ?? ""),
      devices: Object.fromEntries(
        Object.entries(asRecord(executionEnvironment.devices ?? {})).map(
          ([deviceKey, value]) => {
            const entry = asRecord(value);
            return [
              deviceKey,
              {
                status: entry.status as
                  | "preparing"
                  | "ready"
                  | "error"
                  | undefined,
                workspace_path: String(
                  entry.workspace_path ?? entry.workspacePath ?? "",
                ),
                prepared_at: nullableString(
                  entry.prepared_at ?? entry.preparedAt ?? null,
                ),
                error: String(entry.error ?? ""),
              },
            ];
          },
        ),
      ),
    },
    project_count: Number(row.project_count ?? row.projectCount ?? 0),
    created_by_user_id: Number(
      row.created_by_user_id ?? row.createdByUserId ?? 0,
    ),
    version: Number(row.version ?? 0),
    created_at: String(row.created_at ?? row.createdAt ?? ""),
    updated_at: String(row.updated_at ?? row.updatedAt ?? ""),
  };
}

export function mapCollaborationWorkspaceNavigationContextDto(
  input: WorkspaceDto,
): CollaborationWorkspaceNavigationContext {
  const row = asRecord(input);
  return {
    id: String(row.id),
    public_id: String(row.public_id ?? row.publicId ?? ""),
    location: "cloud",
    name: String(row.name ?? ""),
  };
}

export function mapCollaborationExecutionEnvironmentDto(
  input: WorkspaceDto,
): CollaborationExecutionEnvironment {
  const row = asRecord(input);
  const resourceId = nullableString(row.resource_id ?? row.resourceId);
  const deviceId = finiteNullableNumber(
    row.device_id ?? row.deviceId ?? row.resource_id ?? row.resourceId,
  );
  const deviceKey = nullableString(row.device_key ?? row.deviceKey);
  const appDeviceId = nullableString(row.app_device_id ?? row.appDeviceId);
  const ownerType =
    (row.owner_type ?? row.ownerType) === "workspace" ? "workspace" : "user";
  return {
    id: String(resourceId ?? deviceId ?? deviceKey ?? row.id),
    ...(deviceId == null ? {} : { device_id: deviceId }),
    ...(deviceKey == null ? {} : { device_key: deviceKey }),
    ...(appDeviceId == null ? {} : { app_device_id: appDeviceId }),
    name: String(row.name ?? ""),
    kind:
      (row.kind ?? row.environment_type ?? row.environmentType) === "cloud_host"
        ? "cloud_host"
        : "local_device",
    coding_tools: Array.isArray(row.coding_tools ?? row.codingTools)
      ? ((row.coding_tools ?? row.codingTools) as unknown[]).map(String)
      : [],
    owner_type: ownerType,
    owner_id: String(row.owner_id ?? row.ownerId ?? ""),
    owner_name: String(row.owner_name ?? row.ownerName ?? ""),
    status: (row.status ??
      "offline") as CollaborationExecutionEnvironment["status"],
    can_use: (row.can_use ?? row.canUse) !== false,
    unavailable_reason: nullableString(
      row.unavailable_reason ?? row.unavailableReason,
    ),
    updated_at: String(row.updated_at ?? row.updatedAt ?? ""),
  };
}

export function mapCollaborationOwnedAgentDto(
  input: WorkspaceDto,
): CollaborationOwnedAgent {
  const row = asRecord(input);
  const resourceId = nullableString(row.resource_id ?? row.resourceId);
  const teamId = finiteNullableNumber(
    row.team_id ?? row.teamId ?? row.resource_id ?? row.resourceId,
  );
  const ownerType =
    (row.owner_type ?? row.ownerType) === "workspace" ? "workspace" : "user";
  return {
    id: String(resourceId ?? teamId ?? row.id),
    ...(row.technical_name ? { technicalName: String(row.technical_name) } : {}),
    can_edit: (row.can_edit ?? row.canEdit) === true,
    ...(row.capability_description ? { capabilityDescription: String(row.capability_description) } : {}),
    ...(row.category ? { category: String(row.category) } : {}),
    ...(typeof row.example === "string" ? { example: row.example } : {}),
    ...(typeof row.runtime === "string" ? { runtime: row.runtime } : {}),
    ...(typeof row.completed_tasks_30d === "number" ? { completedTasks30d: row.completed_tasks_30d } : {}),
    ...(row.has_fixed_device === true ? { hasFixedDevice: true } : {}),
    ...(row.has_fixed_model === true ? { hasFixedModel: true } : {}),
    ...(Array.isArray(row.connector_slugs) ? { connectorSlugs: row.connector_slugs.filter((slug): slug is string => typeof slug === "string") } : {}),
    ...(row.can_delegate === true ? { canDelegate: true } : {}),
    ...(row.can_maintain === true ? { canMaintain: true } : {}),
    ...(typeof row.shared === "boolean" ? { shared: row.shared } : {}),
    ...(Array.isArray(row.workspace_ids) ? { workspaceIds: row.workspace_ids.map(String) } : {}),
    name: String(row.name ?? ""),
    ...((row.agent_id ?? row.agentId)
      ? { agent_id: String(row.agent_id ?? row.agentId) }
      : {}),
    ...(teamId == null ? {} : { team_id: teamId }),
    ...(Number.isFinite(Number(row.version))
      ? { version: Number(row.version) }
      : {}),
    owner_type: ownerType,
    owner_id: String(row.owner_id ?? row.ownerId ?? ""),
    owner_name: String(row.owner_name ?? row.ownerName ?? ""),
    status:
      row.status === "unchecked"
        ? "unchecked"
        : row.status === "available"
          ? "available"
          : "unavailable",
    execution_environment_ids: Array.isArray(
      row.execution_environment_ids ?? row.executionEnvironmentIds,
    )
      ? (
          (row.execution_environment_ids ??
            row.executionEnvironmentIds) as unknown[]
        ).map(String)
      : [],
  };
}

export function mapCollaborationPlatformResourcesDto(
  input: WorkspaceDto,
): CollaborationPlatformResources {
  const row = asRecord(input);
  const agents = row.agents;
  const environments = row.execution_environments ?? row.executionEnvironments;
  return {
    agents: Array.isArray(agents)
      ? agents.map((agent) =>
          mapCollaborationOwnedAgentDto(agent as WorkspaceDto),
        )
      : [],
    execution_environments: Array.isArray(environments)
      ? environments.map((environment) =>
          mapCollaborationExecutionEnvironmentDto(environment as WorkspaceDto),
        )
      : [],
  };
}

export function mapWorkspaceGitRepositoryDto(
  input: WorkspaceDto,
): WorkspaceGitRepository {
  const row = asRecord(input);
  return {
    id: Number(camelOrSnake(row, "gitRepoId", "git_repo_id") ?? 0),
    name: String(row.name ?? ""),
    fullName: String(camelOrSnake(row, "gitRepo", "git_repo") ?? ""),
    cloneUrl: String(camelOrSnake(row, "gitUrl", "git_url") ?? ""),
    gitDomain: String(camelOrSnake(row, "gitDomain", "git_domain") ?? ""),
    provider: String(row.type ?? ""),
  };
}

export function mapWorkspaceGitBranchDto(
  input: WorkspaceDto,
): WorkspaceGitBranch {
  const row = asRecord(input);
  return {
    name: String(row.name ?? ""),
    default: row.default === true,
  };
}

function dispatchReceipt(input: unknown): DirectHumanAssignmentReceipt | null {
  if (!input || typeof input !== "object") return null;
  const row = asRecord(input);
  const states: DirectHumanAssignmentReceipt["state"][] = [
    "queued",
    "waiting_device",
    "blocked_policy",
    "running",
    "waiting_user",
    "completed",
    "failed",
    "cancelled",
  ];
  const state = states.find((state) => state === row.state);
  if (
    !state ||
    typeof row.projectId !== "string" ||
    typeof row.issueId !== "string" ||
    typeof row.humanAssignmentId !== "string" ||
    typeof row.ownerUserId !== "number" ||
    typeof row.updatedAt !== "string"
  )
    return null;
  return {
    projectId: row.projectId,
    issueId: row.issueId,
    humanAssignmentId: row.humanAssignmentId,
    ownerUserId: row.ownerUserId,
    state,
    reasonCode: nullableString(row.reasonCode),
    failureCode: nullableString(row.failureCode),
    runtimeTaskId: nullableString(row.runtimeTaskId),
    deliveryId: nullableString(row.deliveryId),
    publicMessageId: nullableString(row.publicMessageId),
    updatedAt: row.updatedAt,
  };
}

export function mapCollaborationAssignmentDto(
  input: WorkspaceDto,
): CollaborationAssignment {
  const row = asRecord(input);
  const rawType = row.target_type ?? row.targetType;
  const createdAt = String(row.created_at ?? row.createdAt ?? "");
  return {
    ...(row.dispatch_receipt !== undefined
      ? { dispatch_receipt: dispatchReceipt(row.dispatch_receipt) }
      : {}),
    id: String(row.id),
    issue_id: String(row.issue_id ?? row.issueId ?? row.loop_item_id ?? ""),
    target_type: rawType === "agent" ? "agent" : "human",
    ...(row.receipt_tracking !== undefined
      ? { receipt_tracking: row.receipt_tracking === true }
      : {}),
    ...(row.human_read_at !== undefined
      ? { human_read_at: nullableString(row.human_read_at) }
      : {}),
    ...(row.stand_in_received_at !== undefined
      ? { stand_in_received_at: nullableString(row.stand_in_received_at) }
      : {}),
    target_id: String(row.target_id ?? row.targetId ?? ""),
    target_name: String(row.target_name ?? row.targetName ?? ""),
    body: String(row.body ?? ""),
    comment_id: nullableString(row.comment_id ?? row.commentId),
    created_by_user_id: Number(
      row.created_by_user_id ?? row.createdByUserId ?? 0,
    ),
    created_by_user_name: nullableString(
      row.created_by_user_name ?? row.createdByUserName,
    ),
    status:
      row.status === "completed" || row.status === "cancelled"
        ? row.status
        : "active",
    created_at: createdAt,
    updated_at: String(row.updated_at ?? row.updatedAt ?? createdAt),
  };
}
