// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { useMemo } from 'react'
import { templateMessages } from '../templates/messages'
import { materializeTemplateAgents } from '../templates/agents'
import type { CollaborationTemplate } from '../templates/types'
import {
  prepareTemplateProject,
  configureTemplateProject,
  templateSource,
} from '../templates/projectConfiguration'
import { ensureWorkspaceEnvironmentSharing } from '../execution-environment/ensureWorkspaceEnvironmentSharing'
import { type PlatformMessages } from './platformMessages'
import { type CollaborationLocale } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { createResourceAgentBindingInput } from '../project-agent-config'
import {
  normalizeCollaborationGroupDraftForPersistence,
  ProjectCreateDialog,
  projectCreateLabels,
} from '../project-create'
import type {
  CollaborationGroup,
  CollaborationWorkspaceMember,
  CollaborationOwnedAgent,
  CollaborationWorkspace,
} from '../types'
import type { CollaborationDomain, CollaborationPlatformHostAdapter } from './types'
import { isCurrentDeviceCollaborationAgent } from './useGroupConfiguration'
import type { createPlatformCreationState } from './platformCreationState'
import type { useCollaborationPlatformController } from './useCollaborationPlatformController'

interface ProjectDialogInput {
  api: SharedWorkspaceApi
  creation: ReturnType<typeof createPlatformCreationState>
  commands: ReturnType<typeof useCollaborationPlatformController>['commands']
  state: ReturnType<typeof useCollaborationPlatformController>['state']
  host: CollaborationPlatformHostAdapter
  locale: CollaborationLocale
  messages: PlatformMessages
  projectDialogOpen: boolean
  projectDialogOpener: HTMLElement | null
  projectTemplate: CollaborationTemplate | null
  projectCreateLocation: CollaborationDomain
  projectWorkspaceId: string | null
  defaultProjectWorkspace: CollaborationWorkspace | undefined
  projectWorkspace: CollaborationWorkspace | null
  projectWorkspaceOwnerLabel: string | null
  projectWorkspaceMembers: CollaborationWorkspaceMember[]
  selectedProjectResourceAgents: CollaborationOwnedAgent[]
  defaultProjectAgentResourceIds: string[]
  projectWorkspaceGroups: CollaborationGroup[]
  projectCreationResources: import('../types').CollaborationPlatformResources
  projectEnvironmentLoading: boolean
  projectEnvironmentError: boolean
}
export function PlatformProjectCreateDialog({
  api,
  creation,
  commands,
  state,
  host,
  locale,
  messages,
  projectDialogOpen,
  projectDialogOpener,
  projectTemplate,
  projectCreateLocation,
  projectWorkspaceId,
  defaultProjectWorkspace,
  projectWorkspace,
  projectWorkspaceOwnerLabel,
  projectWorkspaceMembers,
  selectedProjectResourceAgents,
  defaultProjectAgentResourceIds,
  projectWorkspaceGroups,
  projectCreationResources,
  projectEnvironmentLoading,
  projectEnvironmentError,
}: ProjectDialogInput) {
  const defaultId = defaultProjectWorkspace?.id
  const workspaceOptions = useMemo(() => {
    const options = new Map<string, string>()
    if (!projectDialogOpen || projectCreateLocation !== 'cloud') return options
    if (!defaultId) options.set('', messages.defaultProjectWorkspace)
    for (const workspace of state.workspaces) {
      if (
        workspace.location === 'cloud' &&
        (workspace.access_role === 'Owner' ||
          workspace.access_role === 'Maintainer' ||
          workspace.access_role === 'Developer')
      ) {
        options.set(
          workspace.id,
          workspace.id === defaultId ? messages.defaultProjectWorkspace : workspace.name
        )
      }
    }
    return options
  }, [
    defaultId,
    messages.defaultProjectWorkspace,
    projectCreateLocation,
    projectDialogOpen,
    state.workspaces,
  ])
  return (
    <>
      {' '}
      {projectDialogOpen ? (
        <ProjectCreateDialog
          initialTemplate={projectTemplate}
          returnFocus={projectDialogOpener}
          targets={[
            {
              location: projectCreateLocation,
              create: input => commands.createProject(input, projectWorkspaceId),
            },
          ]}
          defaultLocation={projectCreateLocation}
          allowDingTalkAITable={host.capabilities.dingtalkAitable}
          labels={projectCreateLabels[locale]}
          workspaceSelection={
            projectCreateLocation === 'cloud'
              ? {
                  label: messages.chooseProjectWorkspace,
                  value: projectWorkspaceId ?? defaultProjectWorkspace?.id ?? '',
                  options: workspaceOptions,
                  onChange: workspaceId => {
                    creation.selectProjectWorkspace(workspaceId)
                  },
                }
              : undefined
          }
          workspaceContext={
            projectWorkspace && projectWorkspaceOwnerLabel
              ? {
                  name: projectWorkspace.name,
                  owner: `${messages.owner}${
                    locale === 'zh-CN' ? '：' : ': '
                  }${projectWorkspaceOwnerLabel}`,
                }
              : undefined
          }
          resourceSetup={{
            onCreationStep: host.onProjectCreationStep,
            modelHost: host.projectAgentConfiguration,
            location: projectCreateLocation,
            currentUser: host.currentUser ?? {
              id: projectWorkspace?.created_by_user_id ?? 0,
              name: projectCreateLabels[locale].currentUser,
            },
            members: projectWorkspaceMembers,
            searchUsers: projectCreateLocation === 'cloud' ? api.members.searchUsers : undefined,
            agents: selectedProjectResourceAgents,
            defaultAgentResourceIds: defaultProjectAgentResourceIds,
            groups: projectWorkspaceGroups,
            executionEnvironments: projectCreationResources.execution_environments,
            executionEnvironmentLoading: projectEnvironmentLoading,
            executionEnvironmentError: projectEnvironmentError
              ? templateMessages[locale].failed
              : undefined,
            retryExecutionEnvironments: () => creation.refreshResources(),
            loadCollaborationGroupGenerationModels:
              host.loadProjectCollaborationGroupGenerationModels,
            generateCollaborationGroupDraft: host.generateProjectCollaborationGroupDraft,
            configure: async (project, selection) => {
              creation.assertProjectCreationActive()
              if (selection.template) {
                await prepareTemplateProject(api, project.id, selection.template, locale, project)
              }
              creation.assertProjectCreationActive()
              const existingMembers = await api.members.list(project.id)
              const existingMemberIds = new Set(existingMembers.map(member => member.user_id))
              creation.assertProjectCreationActive()
              const selectedAgents = selectedProjectResourceAgents.filter(agent =>
                selection.agentResourceIds.includes(agent.id)
              )
              const sharedDeviceIds = new Set<number>(
                projectCreateLocation === 'cloud' && selection.executionEnvironmentDeviceIds.length
                  ? (
                      await api.workspaces!.listExecutionEnvironments(project.workspace_id!)
                    ).flatMap(environment =>
                      environment.device_id == null ? [] : [environment.device_id]
                    )
                  : []
              )
              creation.assertProjectCreationActive()
              await Promise.all([
                ...selection.memberUserIds
                  .filter(userId => !existingMemberIds.has(userId))
                  .map(userId => api.members.add(project.id, userId, 'Developer')),
                ...(projectCreateLocation === 'cloud'
                  ? selection.executionEnvironmentDeviceIds
                  : []
                ).map(async deviceId => {
                  await ensureWorkspaceEnvironmentSharing(
                    api,
                    project.workspace_id!,
                    deviceId,
                    sharedDeviceIds
                  )
                  creation.assertProjectCreationActive()
                  return api.projects.addExecutionEnvironment(project.id, deviceId)
                }),
              ])
              creation.assertProjectCreationActive()
              const selectedDefaultAgent = selectedAgents.find(isCurrentDeviceCollaborationAgent)
              const projectDefaultAgent = selectedDefaultAgent
                ? (await api.agents.list(project.id)).find(isCurrentDeviceCollaborationAgent)
                : undefined
              creation.assertProjectCreationActive()
              const createdAgents = [
                ...(selectedDefaultAgent && projectDefaultAgent
                  ? [
                      {
                        resourceId: selectedDefaultAgent.id,
                        projectAgent: projectDefaultAgent,
                      },
                    ]
                  : []),
                ...(await Promise.all(
                  selectedAgents
                    .filter(agent => agent.id !== selectedDefaultAgent?.id || !projectDefaultAgent)
                    .map(async agent => ({
                      resourceId: agent.id,
                      projectAgent: await api.agents.create(
                        project.id,
                        createResourceAgentBindingInput(agent)
                      ),
                    }))
                )),
              ]
              creation.assertProjectCreationActive()
              const resolvedTemplate = selection.template
                ? await materializeTemplateAgents(
                    api,
                    project.id,
                    selection.template,
                    selection.collaborationGroupDrafts,
                    templateMessages[locale].partial,
                    undefined,
                    selection.templateRouting
                  )
                : {
                    drafts: selection.collaborationGroupDrafts,
                    agentIds: new Set<string>(),
                    createdBindings: new Map<string, string>(),
                  }
              creation.assertProjectCreationActive()
              const bindingsByResource = new Map<string, string>()
              for (const { resourceId, projectAgent } of createdAgents) {
                bindingsByResource.set(resourceId, projectAgent.id)
                if (selection.template) {
                  resolvedTemplate.createdBindings.set(projectAgent.id, projectAgent.id)
                }
              }
              const templateGroups: CollaborationGroup[] = []
              for (const rawGroupDraft of resolvedTemplate.drafts) {
                creation.assertProjectCreationActive()
                const groupDraft = normalizeCollaborationGroupDraftForPersistence(rawGroupDraft)
                if (!api.projects.createCollaborationGroup) {
                  throw new Error(
                    locale === 'zh-CN'
                      ? '当前项目不支持添加协作成员'
                      : 'This project does not support assistants'
                  )
                }
                const mapParticipant = (participant: typeof groupDraft.leader) => {
                  if (participant.kind === 'human') {
                    return participant
                  }
                  if (resolvedTemplate.agentIds.has(participant.id)) return participant
                  const bindingId = bindingsByResource.get(participant.id)
                  if (!bindingId) {
                    throw new Error(
                      locale === 'zh-CN'
                        ? '所选智能体未成功加入项目'
                        : 'A selected Agent was not added to the project'
                    )
                  }
                  return { ...participant, id: bindingId }
                }
                const leader = mapParticipant(groupDraft.leader)
                if (!leader.id) {
                  throw new Error(
                    locale === 'zh-CN'
                      ? '负责人不在当前协作成员中'
                      : 'The owner is not a current collaborator'
                  )
                }
                const createdGroup = await api.projects.createCollaborationGroup(project.id, {
                  name: groupDraft.name,
                  ...(selection.template && {
                    templateSource: templateSource(selection.template),
                  }),
                  description: groupDraft.description,
                  instructions: groupDraft.instructions,
                  leader,
                  members: groupDraft.members.map(mapParticipant),
                  coordinationMode: 'manager',
                  stages: groupDraft.stages.map(stage => ({
                    ...stage,
                    assignee: stage.assignee ? mapParticipant(stage.assignee) : null,
                  })),
                  executionRequirements: groupDraft.executionRequirements,
                })
                templateGroups.push(createdGroup)
              }
              creation.assertProjectCreationActive()
              if (selection.template) {
                const routingEnabled = await configureTemplateProject(
                  api,
                  project.id,
                  selection.template,
                  templateGroups,
                  locale,
                  resolvedTemplate.createdBindings,
                  project
                )
                const configured = await api.projects.get(project.id)
                host.onProjectCreationStep?.(projectCreateLocation, 'template_configured')
                if (typeof routingEnabled === 'boolean') {
                  host.onProjectCreationStep?.(
                    projectCreateLocation,
                    routingEnabled ? 'routing_enabled' : 'routing_disabled'
                  )
                }
                return configured
              }
              const roots = templateGroups.filter(group => group.leader.kind === 'agent')
              if (roots.length === 1) {
                const latest = await api.projects.get(project.id)
                creation.assertProjectCreationActive()
                if (!latest.leader_agent_id) {
                  return api.projects.update(project.id, {
                    version: latest.version,
                    leaderAgentId: roots[0].leader.id,
                  })
                }
                return latest
              }
            },
          }}
          testIds={{
            name: 'collaboration-project-name-input',
            description: 'collaboration-project-description-input',
            confirm: 'collaboration-project-create-confirm',
          }}
          onClose={() => {
            creation.closeProject()
          }}
          onCreated={creation.acceptProjectCreated}
        />
      ) : null}
    </>
  )
}
