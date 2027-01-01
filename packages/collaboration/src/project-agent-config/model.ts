// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { WorkspaceProjectAgent } from "../ports/SharedWorkspaceApi";
import type { CollaborationOwnedAgent } from "../types";

export interface ProjectAgentConfigurationRecord {
  id: string;
  name: string;
  displayName: string;
  deletable: boolean;
  createdByUserId?: number
  canEdit: boolean;
  canUse: boolean;
  unavailableReason: string | null;
  definitionSource: "project" | "shared_agent";
  executorType: "codex" | "claude_code" | "acp" | "external" | null;
  status: "active" | "archived";
  version: number;
  projectOnly?: boolean;
  wegentTeamId: number | null;
  teamRef?: string
  capabilityDescription: string;
  executionEnvironment: "local" | "cloud";
  executionDeviceId: string | null;
  executionPolicy?: WorkspaceProjectAgent['executionPolicy']
  modelPolicy?: WorkspaceProjectAgent['modelPolicy']
  model: string | null;
  runtimeProfileId: string | null;
  additionalSkills: unknown[];
  mcpServers: Record<string, unknown>;
}

export function canCopyProjectAgent(agent: ProjectAgentConfigurationRecord) {
  return (
    agent.canEdit && agent.canUse && agent.status === 'active' && agent.executorType !== 'external'
  )
}

/** Discovery permits selection; execution still checks current readiness. */
export function isSelectableAgentResource(
  agent: Pick<CollaborationOwnedAgent, "status">,
): boolean {
  return agent.status === "available" || agent.status === "unchecked";
}

function value(
  row: WorkspaceProjectAgent,
  camel: string,
  snake: string,
): unknown {
  return row[camel] ?? row[snake];
}

export function normalizeProjectAgent(
  row: WorkspaceProjectAgent,
): ProjectAgentConfigurationRecord {
  const runtime = value(row, "runtime", "runtime");
  const status = value(row, "status", "status");
  const executionEnvironment = value(
    row,
    "executionEnvironment",
    "execution_environment",
  );
  const rawTeamId = value(row, "wegentTeamId", "wegent_team_id");
  const teamRef = value(row, 'teamRef', 'team_ref')
  const rawDeviceId = value(row, "executionDeviceId", "execution_device_id");
  const name = String(row.name ?? "");
  const configuredDisplayName = String(
    value(row, "displayName", "display_name") ?? "",
  ).trim();
  const displayName = configuredDisplayName || name;
  return {
    id: String(row.id),
    ...(value(row, "authorizationVersion", "authorization_version") === 3
      ? { projectOnly: true }
      : {}),
    name,
    displayName,
    deletable: row.deletable !== false,
    createdByUserId: Number(value(row,'createdByUserId','created_by_user_id')) || undefined,
    canEdit: value(row, "canEdit", "can_edit") === true,
    canUse: value(row, "canUse", "can_use") !== false,
    unavailableReason:
      value(row, "unavailableReason", "unavailable_reason") == null
        ? null
        : String(value(row, "unavailableReason", "unavailable_reason")),
    definitionSource: rawTeamId == null ? "project" : "shared_agent",
    executorType:
      runtime === "codex" ||
      runtime === "claude_code" ||
      runtime === "acp" ||
      runtime === "external"
        ? runtime
        : null,
    status: status === "archived" ? "archived" : "active",
    version: Number(value(row, "version", "version") ?? 1),
    wegentTeamId: rawTeamId == null ? null : Number(rawTeamId),
    teamRef: typeof teamRef === 'string' ? teamRef : undefined,
    capabilityDescription: String(
      value(row, "capabilityDescription", "capability_description") ?? "",
    ),
    executionEnvironment: executionEnvironment === "cloud" ? "cloud" : "local",
    executionDeviceId:
      rawDeviceId == null || rawDeviceId === "" ? null : String(rawDeviceId),
    executionPolicy: value(
      row,
      'executionPolicy',
      'execution_policy'
    ) as WorkspaceProjectAgent['executionPolicy'],
    modelPolicy: value(row, 'modelPolicy', 'model_policy') as WorkspaceProjectAgent['modelPolicy'],
    model: typeof row.model === "string" && row.model.trim() ? row.model : null,
    runtimeProfileId:
      String(
        value(row, "defaultRuntimeProfileId", "default_runtime_profile_id") ||
          "",
      ) || null,
    additionalSkills: Array.isArray(
      value(row, "additionalSkills", "additional_skills"),
    )
      ? (value(row, "additionalSkills", "additional_skills") as unknown[])
      : [],
    mcpServers:
      typeof value(row, "mcpServers", "mcp_servers") === "object" &&
      value(row, "mcpServers", "mcp_servers") !== null
        ? (value(row, "mcpServers", "mcp_servers") as Record<string, unknown>)
        : {},
  };
}

type BindingScope = "project" | "workspace" | "existing";

export function createSharedAgentBindingInput(
  team: Pick<CollaborationOwnedAgent, "name" | "team_id">,
  scope: BindingScope = "project",
): Record<string, unknown> {
  if (!team.team_id) {
    throw new Error("Selected Wegent Agent is missing team_id");
  }
  return {
    name: team.name,
    runtime: "wegent",
    wegentTeamId: team.team_id,
    shareWithWorkspace: scope === "workspace",
    ...(scope === "project" ? { shareWithProject: true } : {}),
  };
}

export function createResourceAgentBindingInput(
  agent: CollaborationOwnedAgent,
  scope: BindingScope = "project",
): Record<string, unknown> {
  if (agent.project_binding_input && !agent.team_id)
    return { ...agent.project_binding_input };
  // An existing workspace grant permits binding, not granting new access.
  // The market declares ownership via shared. Older workspace rows only provide can_edit.
  const existingOnly = scope === "project" && (agent.shared ?? agent.can_edit === false);
  return createSharedAgentBindingInput(agent, existingOnly ? "existing" : scope);
}
