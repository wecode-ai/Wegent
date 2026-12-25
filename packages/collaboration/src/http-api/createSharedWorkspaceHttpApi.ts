// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  mapCollaborationAssignmentDto,
  mapCollaborationExecutionEnvironmentDto,
  mapCollaborationOwnedAgentDto,
  mapCollaborationPlatformResourcesDto,
  mapCollaborationWorkspaceDto,
  mapCollaborationWorkspaceNavigationContextDto,
  mapWorkspaceGitBranchDto,
  mapWorkspaceGitRepositoryDto,
} from "../dto-mappers";
import { filterClaudeCodeDevices } from "@wegent/chat-core/device-capabilities";
import type { DeviceInfo } from "@wegent/chat-core/execution-project";
import { getClientRequestCache } from "@wegent/chat-core/request-cache";
import type {
  AgentAccessGroupPage,
  AgentResourceOptions,
  AgentProjectOptions,
  AgentGrantPage,
  AgentProfile,
  SharedCollaborationResourcesApi,
  SharedCollaborationWorkspacesApi,
  SharedWorkspaceAgentsApi,
  SharedWorkspaceAssignmentsApi,
  SharedWorkspaceCommentsApi,
  SharedWorkspaceGitRepositoriesApi,
  SharedWorkspaceProjectsApi,
  WorkspaceProjectAgent,
  ProjectAssistantDispatchInput,
  ProjectAssistantDispatchResult,
  ProjectAssistantRosterEntry,
  ProjectAssistantRosterInput,
  AssistantParticipation,
  AssistantParticipationWorkroom,
  SharedWorkspaceApi,
} from "../ports/SharedWorkspaceApi";
import type {
  CollaborationGroup,
  CollaborationComment,
  CollaborationIssue,
  CollaborationWorkspaceMember,
} from "../types";

export interface SharedWorkspaceHttpTransport {
  getCacheScope?(): unknown;
  get<T>(endpoint: string, options?: { cache?: RequestCache; signal?: AbortSignal }): Promise<T>
  post<T>(endpoint: string, data?: unknown): Promise<T>;
  patch<T>(endpoint: string, data?: unknown): Promise<T>;
  delete<T>(endpoint: string, data?: unknown): Promise<T>;
}

export interface SharedWorkspaceHttpApi {
  milestones: import("../milestones/types").MilestonesApi;
  metrics: import("../metrics/types").CollaborationMetricsApi;
  workspaces: SharedCollaborationWorkspacesApi;
  resources: SharedCollaborationResourcesApi;
  gitRepositories: SharedWorkspaceGitRepositoriesApi;
  projects: Pick<
    SharedWorkspaceProjectsApi,
    | "listCollaborationGroups"
    | "addCollaborationGroup"
    | "createCollaborationGroup"
    | "updateCollaborationGroup"
    | "removeCollaborationGroup"
    | "listAssistantRoster"
    | "saveAssistantRosterEntry"
    | "createAssistantDispatch"
    | "backfillAssistantParticipations"
    | "listExecutionEnvironments"
    | "addExecutionEnvironment"
    | "removeExecutionEnvironment"
  >;
  issues: Required<
    Pick<
      SharedWorkspaceApi["issues"],
      | "list"
      | "submitRound"
      | "decideRound"
      | "listAssistantParticipations"
      | "readAssistantParticipation"
      | "backfillAssistantParticipations"
    >
  >;
  comments: SharedWorkspaceCommentsApi;
  assignments: SharedWorkspaceAssignmentsApi;
  agents: SharedWorkspaceAgentsApi;
}

function encoded(value: string | number): string {
  return encodeURIComponent(String(value));
}

// Matches the backend /git/repositories page-size cap.
const GIT_REPOSITORY_FETCH_LIMIT = 5000;

function snakeCaseKey(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export function workspaceHttpRequestBody(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(workspaceHttpRequestBody);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      const wireKey = snakeCaseKey(key);
      // Runtime/provider option names are opaque API values.
      return [
        wireKey,
        ["model_options", "board_views", "mcp_servers"].includes(wireKey)
          ? nested
          : workspaceHttpRequestBody(nested),
      ];
    }),
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function camelCaseKey(key: string): string {
  return key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function keysToCamelCase(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(keysToCamelCase);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      const viewKey = camelCaseKey(key);
      return [
        viewKey,
        [
          "modelOptions",
          "modelPolicy",
          "executionPolicy",
          "mcpServers",
        ].includes(viewKey)
          ? nested
          : keysToCamelCase(nested),
      ];
    }),
  );
}

function mapWorkspaceMemberDto(input: unknown): CollaborationWorkspaceMember {
  const row = record(input);
  return {
    id: Number(row.id),
    user_id: Number(row.user_id ?? row.userId),
    user_name: String(row.user_name ?? row.userName ?? ""),
    email: row.email == null ? null : String(row.email),
    role: (row.role === "Reporter"
      ? "Viewer"
      : (row.role ?? "Developer")) as CollaborationWorkspaceMember["role"],
    ...((row.capability_description ?? row.capabilityDescription) == null
      ? {}
      : {
          capability_description: String(
            row.capability_description ?? row.capabilityDescription,
          ),
        }),
  };
}

function mapCollaborationGroupDto(input: unknown): CollaborationGroup {
  const row = record(input);
  const members = Array.isArray(row.members) ? row.members : [];
  const stages = Array.isArray(row.stages) ? row.stages : [];
  const executionRequirements = record(
    row.execution_requirements ?? row.executionRequirements,
  );
  const requiredTags =
    executionRequirements.required_tags ?? executionRequirements.requiredTags;
  const source = record(row.template_source ?? row.templateSource);
  const leader = record(row.leader);
  const mapStage = (stage: unknown) => {
    const value = record(stage);
    const assignee = value.assignee == null ? null : record(value.assignee);
    return {
      id: String(value.id),
      name: String(value.name ?? ""),
      description: String(value.description ?? ""),
      assignee:
        assignee === null
          ? null
          : {
              kind:
                assignee.kind === "human"
                  ? ("human" as const)
                  : ("agent" as const),
              id: String(assignee.id),
              ...(assignee.name ? { name: String(assignee.name) } : {}),
              responsibility: String(assignee.responsibility ?? ""),
            },
    };
  };
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id ?? row.workspaceId),
    ...(typeof source.name === 'string' && typeof source.version === 'string'
      ? {
          template_source: {
            name: source.name,
            version: source.version,
            responsibilities: record(source.responsibilities) as Record<string, string>,
          },
        }
      : {}),
    owner_type:
      (row.owner_type ?? row.ownerType) === "project" ? "project" : "workspace",
    owner_id: String(row.owner_id ?? row.ownerId),
    ...(row.personal_team_managed === true || row.personalTeamManaged === true ? { personal_team_managed: true } : {}),
    ...(row.binding_required === true || row.bindingRequired === true ? { binding_required: true } : {}),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    instructions: String(row.instructions ?? ""),
    leader: {
      kind: leader.kind === "human" ? "human" : "agent",
      id: String(leader.id),
      ...(leader.name ? { name: String(leader.name) } : {}),
      responsibility: String(leader.responsibility ?? ""),
    },
    members: members.map((member) => {
      const value = record(member);
      return {
        kind: value.kind === "human" ? "human" : "agent",
        id: String(value.id),
        ...(value.name ? { name: String(value.name) } : {}),
        ...(value.model_override ? { model_override: value.model_override as import('../agent-form/runnerRouting').RunnerModelIdentity } : {}),
        responsibility: String(value.responsibility ?? ""),
      };
    }),
    coordination_mode: "manager",
    stages: stages.map(mapStage),
    execution_requirements: {
      required_tags: Array.isArray(requiredTags)
        ? requiredTags.map(String)
        : [],
    },
    version: Number(row.version ?? 1),
    created_by_user_id: Number(
      row.created_by_user_id ?? row.createdByUserId ?? 0,
    ),
    created_at: String(row.created_at ?? row.createdAt ?? ""),
    updated_at: String(row.updated_at ?? row.updatedAt ?? ""),
  };
}

function mapProjectAgentDto(input: unknown): WorkspaceProjectAgent {
  const row = keysToCamelCase(input) as Record<string, unknown>;
  const teamId = row.teamId ?? row.wegentTeamId;
  return {
    ...row,
    id: String(row.id),
    name: String(row.name ?? ""),
    ...(row.agentId == null ? {} : { agent_id: String(row.agentId) }),
    ...(teamId == null ? {} : { team_id: Number(teamId) }),
  };
}

export function createSharedWorkspaceHttpApi(
  transport: SharedWorkspaceHttpTransport,
  cache = getClientRequestCache(transport),
): SharedWorkspaceHttpApi {
  const invalidateExecutionEnvironments = () =>
    cache.invalidate("/v1/resources/execution-environments");
  const get = <T>(endpoint: string, maxAgeMs?: number) => {
    // A save-time revalidation must not join an older in-flight catalog read.
    if (maxAgeMs === 0) cache.invalidate(endpoint);
    return cache.get(endpoint, () => transport.get<T>(endpoint), maxAgeMs);
  };
  const invalidateAgents = (projectId?: string) => {
    if (projectId)
      cache.invalidate(`/v1/cloud-projects/${encoded(projectId)}/chat-agents`);
    cache.invalidate("/v1/workspaces/");
    cache.invalidate("/v1/resources");
  };
  return {
    metrics: {
      project: (projectId) =>
        transport.get(
          `/v1/cloud-projects/${encoded(projectId)}/collaboration-metrics`,
        ),
      personal: () => transport.get("/v1/collaboration-metrics/me"),
      recordEvidence: (projectId, record) =>
        transport.post(
          `/v1/cloud-projects/${encoded(projectId)}/collaboration-metrics/evidence`,
          record,
        ),
    },
    milestones: {
      getCacheScope: () => transport.getCacheScope?.() ?? transport,
      list: (projectId) =>
        transport.get(`/v1/cloud-projects/${encoded(projectId)}/milestones`),
      create: (projectId, input) =>
        transport.post(
          `/v1/cloud-projects/${encoded(projectId)}/milestones`,
          input,
        ),
      update: (projectId, id, input) =>
        transport.patch(
          `/v1/cloud-projects/${encoded(projectId)}/milestones/${encoded(id)}`,
          input,
        ),
      remove: (projectId, id, version) =>
        transport.delete(
          `/v1/cloud-projects/${encoded(projectId)}/milestones/${encoded(id)}`,
          { version },
        ),
    },
    workspaces: {
      async transferOwnership(workspaceId, input) {
        return mapCollaborationWorkspaceDto(
          await transport.post(
            `/v1/workspaces/${encoded(workspaceId)}/transfer-ownership`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      registerRunner(workspaceId, name) {
        return transport.post(
          `/v1/workspaces/${encoded(workspaceId)}/runners`,
          { name },
        );
      },
      async list() {
        const response = await transport.get<{ items: unknown[] }>(
          "/v1/workspaces",
        );
        return response.items.map((item) =>
          mapCollaborationWorkspaceDto(record(item)),
        );
      },
      async get(workspaceId) {
        return mapCollaborationWorkspaceDto(
          await transport.get(`/v1/workspaces/${encoded(workspaceId)}`),
        );
      },
      async getNavigationContext(workspaceId) {
        return mapCollaborationWorkspaceNavigationContextDto(
          await transport.get(
            `/v1/workspaces/${encoded(workspaceId)}/navigation-context`,
          ),
        );
      },
      async create(input) {
        return mapCollaborationWorkspaceDto(
          await transport.post(
            "/v1/workspaces",
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async update(workspaceId, input) {
        return mapCollaborationWorkspaceDto(
          await transport.patch(
            `/v1/workspaces/${encoded(workspaceId)}`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async archive(workspaceId, version) {
        await transport.delete(
          `/v1/workspaces/${encoded(workspaceId)}?version=${encoded(version)}`,
        );
      },
      async listMembers(workspaceId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/workspaces/${encoded(workspaceId)}/members`,
        );
        return response.items.map(mapWorkspaceMemberDto);
      },
      async addMember(workspaceId, input) {
        return mapWorkspaceMemberDto(
          await transport.post(
            `/v1/workspaces/${encoded(workspaceId)}/members`,
            workspaceHttpRequestBody({
              userId: input.userId,
              role: input.role ?? "Developer",
            }),
          ),
        );
      },
      async updateMember(workspaceId, userId, input) {
        return mapWorkspaceMemberDto(
          await transport.patch(
            `/v1/workspaces/${encoded(workspaceId)}/members/${encoded(userId)}`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async removeMember(workspaceId, userId) {
        await transport.delete(
          `/v1/workspaces/${encoded(workspaceId)}/members/${encoded(userId)}`,
        );
      },
      async listAgents(workspaceId, options) {
        const response = await get<{ items: unknown[] }>(
          `/v1/workspaces/${encoded(workspaceId)}/agents?include_readiness=false`,
          options?.forceRefresh ? 0 : undefined,
        );
        return response.items.map((item) =>
          mapCollaborationOwnedAgentDto(record(item)),
        );
      },
      async addAgent(workspaceId, input) {
        const result = mapCollaborationOwnedAgentDto(
          await transport.post(
            `/v1/workspaces/${encoded(workspaceId)}/agents`,
            workspaceHttpRequestBody({ teamId: input.teamId }),
          ),
        );
        invalidateAgents();
        return result;
      },
      async removeAgent(workspaceId, teamId) {
        await transport.delete(
          `/v1/workspaces/${encoded(workspaceId)}/agents/${encoded(teamId)}`,
        );
        invalidateAgents();
      },
      async listCollaborationGroups(workspaceId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/workspaces/${encoded(workspaceId)}/collaboration-groups`,
        );
        return response.items.map(mapCollaborationGroupDto);
      },
      async createCollaborationGroup(workspaceId, input) {
        return mapCollaborationGroupDto(
          await transport.post(
            `/v1/workspaces/${encoded(workspaceId)}/collaboration-groups`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async updateCollaborationGroup(workspaceId, groupId, input) {
        return mapCollaborationGroupDto(
          await transport.patch(
            `/v1/workspaces/${encoded(workspaceId)}/collaboration-groups/${encoded(groupId)}`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async removeCollaborationGroup(workspaceId, groupId) {
        await transport.delete(
          `/v1/workspaces/${encoded(workspaceId)}/collaboration-groups/${encoded(groupId)}`,
        );
      },
      async listExecutionEnvironments(workspaceId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/workspaces/${encoded(workspaceId)}/execution-environments`,
        );
        return response.items.map((item) =>
          mapCollaborationExecutionEnvironmentDto(record(item)),
        );
      },
      async addExecutionEnvironment(workspaceId, input) {
        const saved = await transport.post(
          `/v1/workspaces/${encoded(workspaceId)}/execution-environments`,
          workspaceHttpRequestBody({ deviceId: input.deviceId }),
        );
        invalidateExecutionEnvironments();
        return mapCollaborationExecutionEnvironmentDto(record(saved));
      },
      async removeExecutionEnvironment(workspaceId, deviceId) {
        await transport.delete(
          `/v1/workspaces/${encoded(workspaceId)}/execution-environments/${encoded(deviceId)}`,
        );
        invalidateExecutionEnvironments();
      },
      async initializeExecutionEnvironment(workspaceId, input) {
        return mapCollaborationWorkspaceDto(
          await transport.post(
            `/v1/workspaces/${encoded(workspaceId)}/execution-environment/initialize`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
    },
    resources: {
      agentAccess: {
        agreements: {
          count: () => transport.get('/v1/agent-project-agreements?view=count'),
          policy: (team, project) => transport.get('/v1/agent-project-agreements?' + new URLSearchParams({
            view: project ? 'terms':'policy', team:String(team), ...(project ? {project}:{}),
          })),
          list: (view,team,project,before) => transport.get('/v1/agent-project-agreements?' + new URLSearchParams({
            view, ...(team ? {team:String(team)}:{}), ...(project ? {project}:{}), ...(before ? {before}:{}),
          })),
          async change(body) {
            const result = await transport.post<{ status?: string }>('/v1/agent-project-agreements', body)
            if (result.status === 'accepted' || result.status === 'left') {
              invalidateAgents('project' in body ? body.project : undefined)
              if (body.action === 'accept') cache.invalidate('/v1/cloud-projects/')
            }
            return result
          },
        },
        resourceOptions(teamId, signal, namespace = 'default') {
          const path =
            teamId === undefined
              ? '/v1/collaboration-agents/resource-options?' + new URLSearchParams({ namespace })
              : `/v1/collaboration-agents/${teamId}/resource-options`
          return transport.get<AgentResourceOptions>(path, { signal })
        },
        projectOptions(teamId, signal) {
          return transport.get<AgentProjectOptions>(
            `/v1/collaboration-agents/${teamId}/project-options`,
            { signal }
          )
        },
        listGroups({ q, cursor, signal } = {}) {
          const path = '/v1/collaboration-agents/access-groups'
          const params = new URLSearchParams()
          if (q) params.set('q', q)
          if (cursor) params.set('cursor', cursor)
          return transport.get<AgentAccessGroupPage>(params.size ? path + '?' + params : path, {
            signal,
          })
        },
        list(teamId, query) {
          const path = `/v1/collaboration-agents/${teamId}/access`
          if (!query) return transport.get<AgentGrantPage>(path)
          const params = new URLSearchParams()
          if ('targets' in query) {
            const targets = query.targets.map(target => target.entity_type + ':' + target.entity_id)
            params.set('targets', targets.join(','))
          } else {
            params.set('role', query.role)
            params.set('cursor', query.cursor)
          }
          return transport.get<AgentGrantPage>(path + '?' + params)
        },
        async change(teamId, changes, options) {
          const body = options?.clearDevelopers ? { changes, clear_developers: true } : { changes }
          await transport.patch(`/v1/collaboration-agents/${teamId}/access`, body)
          cache.invalidate('/v1/resources')
        },
        profile(teamId) {
          return transport.get<AgentProfile>(`/v1/collaboration-agents/${teamId}/profile`)
        },
        async saveProfile(teamId, profile) {
          await transport.patch(`/v1/collaboration-agents/${teamId}/profile`, profile)
          cache.invalidate('/v1/resources')
          cache.invalidate('/v1/workspaces/')
          cache.invalidate('/v1/cloud-projects/')
        },
      },
      devices: {
        async cloud() {
          const response = await transport.get<{ items: DeviceInfo[] }>(
            "/devices",
          );
          return filterClaudeCodeDevices(response.items).map((device) => ({
            id: String(device.id),
            device_id: device.id,
            device_key: device.device_id,
            ...(device.app_device_id
              ? { app_device_id: device.app_device_id }
              : {}),
            ...(device.runtime_instance_id
              ? { runtime_instance_id: device.runtime_instance_id }
              : {}),
            name: device.name,
            last_seen_at: device.last_seen_at ?? null,
            workspace_ids: device.workspace_ids ?? [],
            kind:
              device.device_type === "cloud" || device.device_type === "remote"
                ? ("cloud_host" as const)
                : ("local_device" as const),
            coding_tools: ["claude_code", "codex"],
            // /devices lists the signed-in user's devices; the host supplies their identity.
            owner_type: "user" as const,
            owner_id: "",
            owner_name: "",
            status:
              device.status === "busy" ? ("online" as const) : device.status,
            updated_at: "",
          }));
        },
      },
      async removeDevice(device) {
        if (
          !Number.isSafeInteger(device.device_id) ||
          Number(device.device_id) <= 0
        ) {
          throw new Error("Device registration ID is required");
        }
        await transport.delete(
          `/devices/records/${device.device_id}?offline_only=true`,
        );
        cache.invalidate("/v1/resources");
        cache.invalidate("/v1/workspaces/");
        cache.invalidate("/v1/cloud-projects/");
      },
      async list(options) {
        const endpoint = options?.market
          ? "/v1/resources?catalog=agents"
          : "/v1/resources?include_readiness=false";
        const data = options?.projectId
          ? await transport.get<object>(
              `${endpoint}&project_id=${encoded(options.projectId)}`,
            )
          : await get<object>(options?.discovery ? endpoint + "&include_activity=true" : endpoint);
        return mapCollaborationPlatformResourcesDto(data);
      },
      async listIssueGroups(projectId, groupId) {
        const query = new URLSearchParams({ catalog: 'groups' })
        if (projectId) query.set('project_id', projectId)
        if (groupId != null) query.set('group_id', String(groupId))
        const response = await transport.get<{ collaboration_groups: unknown[] }>(
          `/v1/resources?${query}`,
        )
        return response.collaboration_groups.map(mapCollaborationGroupDto);
      },
      async removeAgent(agent) {
        if (agent.team_id == null) {
          throw new Error("Cloud agent is missing its team id");
        }
        const query = new URLSearchParams({
          force: "true",
          confirm_name: agent.technicalName ?? agent.name,
        });
        await transport.delete(
          `/teams/${encoded(agent.team_id)}?${query.toString()}`,
        );
        invalidateAgents();
      },
    },
    gitRepositories: {
      async list() {
        const items = await transport.get<unknown[]>(
          `/git/repositories?limit=${GIT_REPOSITORY_FETCH_LIMIT}`,
        );
        return items.map((item) => mapWorkspaceGitRepositoryDto(record(item)));
      },
      async listBranches(repository) {
        const query = new URLSearchParams({
          git_repo: repository.fullName,
          type: repository.provider,
          git_domain: repository.gitDomain,
        });
        const items = await transport.get<unknown[]>(
          `/git/repositories/branches?${query.toString()}`,
        );
        return items.map((item) => mapWorkspaceGitBranchDto(record(item)));
      },
    },
    issues: {
      async list(projectId, filters) {
        const query = new URLSearchParams()
        if (filters?.assigneeType) query.set('assignee_type', filters.assigneeType)
        if (filters?.assigneeId != null) query.set('assignee_id', String(filters.assigneeId))
        if (filters?.executionState) query.set('execution_state', filters.executionState)
        if (filters?.hierarchy) query.set('hierarchy', 'true')
        const suffix = query.size ? `?${query}` : ''
        const path = `/v1/cloud-projects/${encoded(projectId)}/loop-items${suffix}`
        const response = await transport.get<{ items: CollaborationIssue[] }>(
          path, ...(filters?.signal ? [{ signal: filters.signal }] as const : [])
        )
        return response.items
      },
      async submitRound(projectId, input) {
        await transport.post(`/v1/cloud-projects/${encoded(projectId)}/executions/batch`, input);
      },
      async decideRound(projectId, input) {
        await transport.post(`/v1/cloud-projects/${encoded(projectId)}/executions/manager-decision`, input);
      },
      listAssistantParticipations(issueId) {
        return transport.get<AssistantParticipation[]>(
          `/v1/loop-items/${encoded(issueId)}/assistant-participations`,
        );
      },
      readAssistantParticipation(issueId, participationId) {
        return transport.get<AssistantParticipationWorkroom>(
          `/v1/loop-items/${encoded(issueId)}/assistant-participations/${encoded(participationId)}`,
        );
      },
      backfillAssistantParticipations(issueId, input) {
        return transport.post<{
          dryRun: boolean;
          created: number;
          existing: number;
          items: AssistantParticipation[];
        }>(
          `/v1/loop-items/${encoded(issueId)}/assistant-participations/backfill`,
          {
            dryRun: input?.dryRun ?? true,
          },
        );
      },
    },
    projects: {
      async listExecutionEnvironments(projectId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/cloud-projects/${encoded(projectId)}/execution-environments`,
        );
        return response.items.map((item) =>
          mapCollaborationExecutionEnvironmentDto(record(item)),
        );
      },
      async addExecutionEnvironment(projectId, deviceId) {
        const saved = await transport.post(
          `/v1/cloud-projects/${encoded(projectId)}/execution-environments`,
          { device_id: deviceId },
        );
        invalidateExecutionEnvironments();
        return mapCollaborationExecutionEnvironmentDto(record(saved));
      },
      async removeExecutionEnvironment(projectId, deviceId) {
        await transport.delete(
          `/v1/cloud-projects/${encoded(projectId)}/execution-environments/${encoded(deviceId)}`,
        );
        invalidateExecutionEnvironments();
      },
      listAssistantRoster(projectId) {
        return transport.get<ProjectAssistantRosterEntry[]>(
          `/v1/cloud-projects/${encoded(projectId)}/assistant-roster`,
        );
      },
      saveAssistantRosterEntry(projectId, input: ProjectAssistantRosterInput) {
        return transport.post<ProjectAssistantRosterEntry>(
          `/v1/cloud-projects/${encoded(projectId)}/assistant-roster`,
          input,
        );
      },
      createAssistantDispatch(projectId, input: ProjectAssistantDispatchInput) {
        return transport.post<ProjectAssistantDispatchResult>(
          `/v1/cloud-projects/${encoded(projectId)}/assistant-dispatches`,
          input,
        );
      },
      backfillAssistantParticipations(projectId, input) {
        return transport.post<{
          dryRun: boolean;
          created: number;
          existing: number;
          items: AssistantParticipation[];
        }>(
          `/v1/cloud-projects/${encoded(projectId)}/assistant-participations/backfill`,
          {
            dryRun: input?.dryRun ?? true,
          },
        );
      },
      async listCollaborationGroups(projectId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/cloud-projects/${encoded(projectId)}/collaboration-groups`,
        );
        return response.items.map(mapCollaborationGroupDto);
      },
      async addCollaborationGroup(projectId, groupId) {
        return mapCollaborationGroupDto(
          await transport.post(
            `/v1/cloud-projects/${encoded(projectId)}/collaboration-groups/${encoded(groupId)}`,
          ),
        );
      },
      async createCollaborationGroup(projectId, input) {
        return mapCollaborationGroupDto(
          await transport.post(
            `/v1/cloud-projects/${encoded(projectId)}/collaboration-groups`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async updateCollaborationGroup(projectId, groupId, input) {
        return mapCollaborationGroupDto(
          await transport.patch(
            `/v1/cloud-projects/${encoded(projectId)}/collaboration-groups/${encoded(groupId)}`,
            workspaceHttpRequestBody(input),
          ),
        );
      },
      async removeCollaborationGroup(projectId, groupId) {
        await transport.delete(
          `/v1/cloud-projects/${encoded(projectId)}/collaboration-groups/${encoded(groupId)}`,
        );
      },
    },
    comments: {
      list(issueId) {
        return transport.get<CollaborationComment[]>(
          `/v1/loop-items/${encoded(issueId)}/comments`,
        );
      },
      create(issueId, body, options) {
        if (options?.assistantSource && !options.projectId)
          throw new Error(
            "Assistant publication requires an exact project scope",
          );
        if (options?.projectId) {
          return transport.post<CollaborationComment>(
            `/v1/cloud-projects/${encoded(options.projectId)}/loop-items/${encoded(issueId)}/activity-comments`,
            {
              body,
              ...(options.clientMessageId
                ? { client_message_id: options.clientMessageId }
                : {}),
              ...(options.assistantSource
                ? {
                    assistant_source: {
                      device_id: options.assistantSource.deviceId,
                      task_id: options.assistantSource.taskId,
                    },
                  }
                : {}),
            },
          );
        }
        return transport.post<CollaborationComment>(
          `/v1/loop-items/${encoded(issueId)}/comments`,
          {
            body,
          },
        );
      },
      createAssistantPublication(issueId, body, options) {
        return transport.post<CollaborationComment>(
          `/v1/cloud-projects/${encoded(options.projectId)}/loop-items/${encoded(issueId)}/activity-comments`,
          {
            body,
            client_message_id: options.clientMessageId,
            assistant_source: {
              device_id: options.assistantSource.deviceId,
              task_id: options.assistantSource.taskId,
            },
          },
        );
      },
    },
    assignments: {
      async list(issueId) {
        const response = await transport.get<{ items: unknown[] }>(
          `/v1/loop-items/${encoded(issueId)}/assignments`,
        );
        return response.items.map((item) =>
          mapCollaborationAssignmentDto(record(item)),
        );
      },
      async create(issueId, input) {
        const response = await transport.post<{
          assignment: unknown;
          comment: CollaborationComment | null;
          issue: CollaborationIssue;
        }>(
          `/v1/loop-items/${encoded(issueId)}/assignments`,
          workspaceHttpRequestBody(input),
        );
        const assignment = mapCollaborationAssignmentDto(
          record(response.assignment),
        );
        const comment =
          response.comment && response.comment.id !== assignment.id
            ? response.comment
            : null;
        return {
          assignment,
          comment,
          issue: response.issue,
        };
      },
    },
    agents: {
      async remove(projectId, agentId, version) {
        await transport.delete(
          `/v1/cloud-projects/${encoded(projectId)}/chat-agents/${encoded(agentId)}`,
          { version },
        );
        invalidateAgents(projectId);
      },
      async list(projectId, options) {
        const response = await get<unknown[]>(
          `/v1/cloud-projects/${encoded(projectId)}/chat-agents${options?.includeArchived ? "?include_archived=true" : ""}`,
          options?.forceRefresh ? 0 : undefined,
        );
        return response.map(mapProjectAgentDto);
      },
      async create(projectId, input) {
        const agent = mapProjectAgentDto(
          await transport.post(
            `/v1/cloud-projects/${encoded(projectId)}/chat-agents`,
            workspaceHttpRequestBody(input),
          ),
        );
        invalidateAgents(projectId);
        return agent;
      },
      async update(projectId, agentId, input) {
        const agent = mapProjectAgentDto(
          await transport.patch(
            `/v1/cloud-projects/${encoded(projectId)}/chat-agents/${encoded(agentId)}`,
            workspaceHttpRequestBody(input),
          ),
        );
        invalidateAgents(projectId);
        return agent;
      },
    },
  };
}
