// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import type { WorkspaceProjectAgent } from "../ports/SharedWorkspaceApi";
import type { CollaborationOwnedAgent } from "../types";
import { mapCollaborationOwnedAgentDto } from "../dto-mappers/workspaceDtoMappers";
import { projectAgentTree } from "./projectAgentTree";
import {
  createResourceAgentBindingInput,
  createSharedAgentBindingInput,
  isSelectableAgentResource,
  normalizeProjectAgent,
} from "./model";

const team: CollaborationOwnedAgent = {
  id: "workspace-agent-1",
  name: "研发团队",
  team_id: 12,
  owner_type: "workspace",
  owner_id: "workspace-1",
  owner_name: "研发空间",
  status: "available",
  execution_environment_ids: [],
};

describe("project agent configuration model", () => {
  it.each([
    ["available", true],
    ["unchecked", true],
    ["unavailable", false],
  ] as const)("catalog status %s is selectable: %s", (status, selectable) => {
    expect(isSelectableAgentResource({ status })).toBe(selectable);
  });

  it("normalizes snake_case and camelCase project agent DTOs", () => {
    expect(
      normalizeProjectAgent({
        id: "agent-1",
        name: "Codex",
        runtime: "codex",
        status: "active",
        version: 3,
        execution_environment: "cloud",
        execution_device_id: "cloud-1",
        capability_description: "实现需求",
      } as WorkspaceProjectAgent),
    ).toEqual({
      id: "agent-1",
      name: "Codex",
      displayName: "Codex",
      definitionSource: "project",
      executorType: "codex",
      status: "active",
      version: 3,
      wegentTeamId: null,
      capabilityDescription: "实现需求",
      deletable: true,
      canEdit: false,
      canUse: true,
      unavailableReason: null,
      executionEnvironment: "cloud",
      executionDeviceId: "cloud-1",
      model: null,
      runtimeProfileId: null,
      additionalSkills: [],
      mcpServers: {},
    });
  });

  it("creates a shared Agent binding without treating its source as an executor type", () => {
    expect(createSharedAgentBindingInput(team)).toEqual({
      name: "研发团队",
      runtime: "wegent",
      wegentTeamId: 12,
      shareWithWorkspace: false,
      shareWithProject: true,
    });
  });

  it("uses market ownership even when the response omits can_edit", () => {
    const agent = mapCollaborationOwnedAgentDto({
      team_id: 12,
      owner_type: "user",
      owner_id: "7",
      shared: false,
    });
    expect(createResourceAgentBindingInput(agent)).toMatchObject({
      shareWithProject: true,
      shareWithWorkspace: false,
    });
    expect(createResourceAgentBindingInput({ ...agent, shared: undefined }))
      .not.toHaveProperty("shareWithProject");
  });

  it("uses a shared Agent without granting access on another owner's behalf", () => {
    expect(createResourceAgentBindingInput({ ...team, shared: true })).toEqual({
      name: team.name,
      runtime: "wegent",
      wegentTeamId: team.team_id,
      shareWithWorkspace: false,
    });
  });

  it("preserves the local Agent resource identity and display name", () => {
    expect(
      createResourceAgentBindingInput({
        id: "local-agent",
        name: "Local Agent",
        owner_type: "workspace",
        owner_id: "local-workspace",
        owner_name: "Local workspace",
        status: "available",
        execution_environment_ids: [],
        project_binding_input: {
          name: "local-agent",
          displayName: "Local Agent",
          runtime: "codex",
          model: null,
        },
      }),
    ).toEqual({
      name: "local-agent",
      displayName: "Local Agent",
      runtime: "codex",
      model: null,
    });
  });

  it("uses the referenced Agent identity rather than its execution route as the definition source", () => {
    expect(
      normalizeProjectAgent({
        id: "agent-2",
        name: "共享评审智能体",
        runtime: "wegent",
        status: "active",
        version: 1,
        wegent_team_id: 12,
      } as WorkspaceProjectAgent),
    ).toMatchObject({
      definitionSource: "shared_agent",
      executorType: null,
      wegentTeamId: 12,
    });
  });

  it("does not treat Wegent hosting as an Agent definition source", () => {
    expect(
      normalizeProjectAgent({
        id: "agent-3",
        name: "项目托管智能体",
        runtime: "wegent",
        status: "active",
        version: 1,
      } as WorkspaceProjectAgent),
    ).toMatchObject({
      definitionSource: "project",
      executorType: null,
      wegentTeamId: null,
    });
  });

  it("falls back to the resource name when the display name is blank", () => {
    expect(
      normalizeProjectAgent({
        id: "agent-blank-display-name",
        name: "项目智能体",
        display_name: "   ",
        runtime: "codex",
        status: "active",
        version: 1,
      } as WorkspaceProjectAgent),
    ).toMatchObject({
      name: "项目智能体",
      displayName: "项目智能体",
    });
  });

  it("keeps a shared Agent source independent from a resolved executor type", () => {
    expect(
      normalizeProjectAgent({
        id: "agent-4",
        name: "共享 Codex 智能体",
        runtime: "codex",
        status: "active",
        version: 1,
        wegent_team_id: 12,
      } as WorkspaceProjectAgent),
    ).toMatchObject({
      definitionSource: "shared_agent",
      executorType: "codex",
      wegentTeamId: 12,
    });
  });
});

it('keeps a single project leader and all authorized bindings with stale cyclic roles', () => {
  const agents = [1, 2, 3, 4, 5].map(id =>
    normalizeProjectAgent({ id: 'binding-' + id, wegentTeamId: id } as WorkspaceProjectAgent)
  )
  const role = (id: number) => ({kind: 'agent' as const, id: String(id), responsibility: ''})
  const tree = projectAgentTree(agents, [
    {leader: role(2), members: [role(1), role(3), role(99)]},
    {leader: role(3), members: [role(2)]},
    {leader: role(1), members: [role(4)]},
  ], 'binding-1')
  expect(tree.order.map(agent => [agent.id, tree.position.get(agent.id)?.parent?.id])).toEqual([
    ['binding-1', undefined],
    ['binding-4', 'binding-1'],
    ['binding-5', 'binding-1'],
    ['binding-2', 'binding-1'],
    ['binding-3', 'binding-2'],
  ])
  expect(tree.order.filter(agent => tree.position.get(agent.id)?.isCollaborator)).toEqual([
    agents[3],
    agents[2],
  ])
})
