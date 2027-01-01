import { DialogSurface } from '../controls/DialogSurface'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useContext, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import { rootLocation } from './CollaborationPrimaryNavigation'
import { PanelFeedback } from './usePanelData'
import { AgentMarket } from './AgentMarket'
import { AgentMarketProjectFilter } from './AgentMarketProjectFilter'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import section from './CollaborationSection.module.css'
import { marketPermissions } from './agentMarketModel'
import { useWorkspaceMemberCatalog } from './useWorkspaceMemberCatalog'
import {
  Bot,
  Cloud,
  Monitor,
  Plus,
  Search,
  Settings,
  Trash2,
  UserRound,
  UsersRound,
  X,
} from 'lucide-react'
import type { CollaborationTranslate } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { agentOwnerOptions } from './agentOwnerOptions'
import type {
  CollaborationExecutionEnvironment,
  CollaborationGroup,
  CollaborationOwnedAgent,
  CollaborationProject,
  CollaborationWorkspace,
} from '../types'
import type { CollaborationDomain, CollaborationPlatformHostAdapter } from './types'
import type { DeviceCatalogState } from './useDeviceCatalog'
import { DeviceCatalogFeedback } from './DeviceCatalogFeedback'
import { ResourceBindingDialog } from './ResourceBindingDialog'
import { DeviceLastSeen, useDeviceLastSeenClock } from './DeviceLastSeen'
import { DeviceDeleteDialog } from './DeviceDeleteDialog'
import { Tooltip } from '../controls/Tooltip'
import {
  ResourceDestinationDialog,
  type ResourceDestinationOption,
} from './ResourceDestinationDialog'
import type { PlatformMessages } from './platformMessages'
import {
  runtimeLabel,
  resourceCatalogCopy,
  canDeleteOfflineDevice,
  isDeviceDeletionProtected,
  type ResourceCatalogKind,
  type ResourceScope,
  type ResourceSource,
} from './resourceCatalogModel'

export function ResourceCatalogPage({
  api,
  navigationApis,
  domain,
  onNavigate,
  cloudAccess,
  kind,
  agents,
  unavailableSource,
  loadError,
  agentScope = 'all',
  marketPending,
  onAgentScopeChange,
  onRetry,
  groups,
  environments,
  deviceCatalog,
  teamAgents,
  translate,
  canCreateDevice,
  workspaces,
  projects,
  ownerOptions,
  messages,
  onAddToWorkspace,
  copyToAssistant,
  onCreateAgent,
  onCreateDevice,
  onCreateTeam,
  agentInstances,
  onDelegateAgent,
  onInviteAgent,
  onDeleteAgent,
  onDeleteTeam,
  onDeleteDevice,
  currentUserId,
  locale,
  onManageResource,
  preferences,
}: {
  api: SharedWorkspaceApi
  navigationApis?: SharedWorkspaceApi[]
  preferences?: ReactNode
  domain: CollaborationDomain
  onNavigate?: CollaborationPlatformHostAdapter['navigate']
  kind: ResourceCatalogKind
  cloudAccess: CollaborationPlatformHostAdapter['cloudAccess']
  agents: CollaborationOwnedAgent[]
  unavailableSource?: ResourceSource
  loadError?: string | null
  agentScope?: ResourceScope
  marketPending?: boolean
  onAgentScopeChange?(scope: ResourceScope): void
  onRetry?(): void
  groups: CollaborationGroup[]
  environments: CollaborationExecutionEnvironment[]
  deviceCatalog?: DeviceCatalogState
  teamAgents?: ComponentProps<typeof PanelFeedback>['state']
  translate: CollaborationTranslate
  canCreateDevice: boolean
  workspaces: CollaborationWorkspace[]
  projects: CollaborationProject[]
  ownerOptions: CollaborationPlatformHostAdapter['workspaceOwnerOptions']
  messages: PlatformMessages
  onAddToWorkspace(
    workspaceId: string,
    kind: ResourceCatalogKind,
    resourceId: string
  ): Promise<void>
  copyToAssistant?: import('../project-agent-config/types').ProjectAgentConfigurationHost['copyToAssistant']
  onCreateAgent?(): void
  onCreateDevice(source: ResourceSource, workspaceId?: string): void
  onCreateTeam(workspaceId: string): void
  agentInstances?: CollaborationPlatformHostAdapter['agentInstances']
  onDelegateAgent?(agent: CollaborationOwnedAgent, instanceId?: string): void
  onInviteAgent?(agent: CollaborationOwnedAgent): void
  onDeleteAgent(agent: CollaborationOwnedAgent): Promise<void>
  onDeleteTeam(group: CollaborationGroup): Promise<void>
  onDeleteDevice?(device: CollaborationExecutionEnvironment): Promise<void>
  currentUserId?: number
  locale: string
  onManageResource(kind: ResourceCatalogKind, resourceId?: string, source?: ResourceSource): void
}) {
  const workbench = useContext(ProjectWorkbenchContext)
  const openResource =
    workbench && onNavigate
      ? (target: ResourceCatalogKind) => onNavigate(rootLocation(domain, target))
      : undefined
  const workspaceMembers = useWorkspaceMemberCatalog(api, workspaces, kind === 'teams')
  const agentNames = useMemo(() => {
    const names = new Map<string, string>()
    if (kind === 'teams') {
      for (const agent of agents) {
        for (const id of [agent.id, agent.team_id?.toString(), agent.agent_id]) {
          if (id && !names.has(id)) names.set(id, agent.name)
        }
      }
    }
    return names
  }, [agents, kind])
  const participantName = (member: CollaborationGroup['leader'], workspaceId: string) => {
    // An Agent created in this team editor is already named in the saved roster.
    if (member.kind === 'agent') return agentNames.get(member.id) || member.name || messages.agent
    return workspaceMembers[workspaceId]?.get(member.id) ?? messages.human
  }
  const [scope, setScope] = useState<ResourceScope>('all')
  const [query, setQuery] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [bindingResourceId, setBindingResourceId] = useState<string | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deletingDevice, setDeletingDevice] = useState<CollaborationExecutionEnvironment | null>(
    null
  )
  const now = useDeviceLastSeenClock(kind === 'devices')
  const workspaceLocations = useMemo(
    () => new Map(workspaces.map(workspace => [workspace.id, workspace.location])),
    [workspaces]
  )
  const cloudWorkspaces = workspaces.filter(workspace => workspace.location === 'cloud')
  const cloudGroupWorkspaces = cloudWorkspaces.filter(
    workspace => workspace.namespace !== 'default'
  )
  const resourceOwners = useMemo(
    () => agentOwnerOptions(messages, ownerOptions, workspaces),
    [messages, workspaces, ownerOptions]
  )
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const createOptions: ResourceDestinationOption[] = []
  const chooseDestination = createOpen && domain === 'cloud' && kind !== 'agents'
  if (chooseDestination && cloudAccess && !cloudAccess.authenticated) {
    createOptions.push({
      id: 'cloud-login',
      testId: `collaboration-${kind}-create-cloud-login`,
      label: messages.loginForCloud,
      description: messages.loginForCloudHint,
      icon: <Cloud aria-hidden="true" />,
      onSelect: cloudAccess.requestLogin,
    })
  } else if (chooseDestination && kind === 'devices') {
    createOptions.push({
      id: 'default',
      testId: 'collaboration-devices-create-cloud-personal',
      label: messages.cloudPersonal,
      description: messages.cloudPersonalHint,
      icon: <UserRound aria-hidden="true" />,
      onSelect: () => onCreateDevice('cloud'),
    })
    if (cloudGroupWorkspaces.length) {
      createOptions.push({
        id: 'cloud-groups',
        testId: 'collaboration-devices-create-cloud-groups',
        label: messages.cloudGroups,
        description: messages.cloudGroupsHint,
        icon: <UsersRound aria-hidden="true" />,
        children: cloudGroupWorkspaces.map(workspace => ({
          id: workspace.id,
          testId: `collaboration-devices-create-workspace-${workspace.id}`,
          label: workspace.name,
          description: messages.cloudTeamHint,
          icon: <UsersRound aria-hidden="true" />,
          onSelect: () => onCreateDevice('cloud', workspace.id),
        })),
      })
    }
  } else if (chooseDestination) {
    const ownerDestinationOptions = resourceOwners.map(owner => {
      const personal = owner.namespace === 'default'
      const workspace = cloudWorkspaces.find(candidate => candidate.namespace === owner.namespace)
      const disabled = !workspace
      return {
        id: owner.namespace,
        testId: personal
          ? `collaboration-${kind}-create-cloud-personal`
          : workspace
            ? `collaboration-teams-create-workspace-${workspace.id}`
            : `collaboration-${kind}-create-owner-${owner.namespace}`,
        label: owner.label,
        description: disabled
          ? messages.teamSpaceRequired
          : personal
            ? messages.cloudPersonalHint
            : messages.cloudTeamHint,
        icon: personal ? <UserRound aria-hidden="true" /> : <UsersRound aria-hidden="true" />,
        disabled,
        onSelect: () => {
          if (workspace) onCreateTeam(workspace.id)
        },
      }
    })
    const personalOwner = ownerDestinationOptions.find(option => option.id === 'default')
    if (personalOwner) createOptions.push(personalOwner)
    const groupOwners = ownerDestinationOptions.filter(option => option.id !== 'default')
    if (groupOwners.length) {
      createOptions.push({
        id: 'cloud-groups',
        testId: `collaboration-${kind}-create-cloud-groups`,
        label: messages.cloudGroups,
        description: messages.cloudGroupsHint,
        icon: <UsersRound aria-hidden="true" />,
        children: groupOwners,
      })
    }
  }
  const [navigationScope, setNavigationScope] = useState({
    domain,
    kind,
    currentUserId,
  })
  if (
    navigationScope.domain !== domain ||
    navigationScope.kind !== kind ||
    navigationScope.currentUserId !== currentUserId
  ) {
    setNavigationScope({ domain, kind, currentUserId })
    setScope('all')
    setQuery('')
    setCreateOpen(false)
    setBindingResourceId(null)
    setDeleteId(null)
    setDeletingDevice(null)
  }
  const sharingWorkspaces = navigationApis
    ? navigationApis.find(source => source.projects.location !== 'local')?.workspaces
    : api.workspaces
  const binding =
    kind === 'devices' &&
    bindingResourceId &&
    environments.find(resource => resource.id === bindingResourceId)
  const deletingAgent =
    kind === 'agents' && deleteId
      ? agents.find(
          agent => agent.id === deleteId && marketPermissions(agent, currentUserId).remove
        )
      : null
  const deletingTeam =
    kind === 'teams' && deleteId ? groups.find(group => group.id === deleteId) : null
  const deletion = deletingAgent
    ? {
        kind: 'agent' as const,
        name: deletingAgent.name,
        onDelete: () => onDeleteAgent(deletingAgent),
      }
    : deletingTeam
      ? {
          kind: 'team' as const,
          name: deletingTeam.name,
          onDelete: () => onDeleteTeam(deletingTeam),
        }
      : null
  const resourceDialogs = (
    <>
      {chooseDestination ? (
        <ResourceDestinationDialog
          title={messages.chooseResourceOwner}
          description={messages.chooseResourceOwnerHint}
          closeLabel={messages.cancel}
          options={createOptions}
          onClose={() => setCreateOpen(false)}
        />
      ) : null}
      {binding && sharingWorkspaces ? (
        <ResourceBindingDialog
          workspaceApi={sharingWorkspaces}
          kind={kind}
          messages={messages}
          onClose={() => setBindingResourceId(null)}
          onBind={workspaceId => onAddToWorkspace(workspaceId, kind, binding.id)}
        />
      ) : null}
      {deletion ? (
        <ResourceDeleteDialog {...deletion} messages={messages} onClose={() => setDeleteId(null)} />
      ) : null}
    </>
  )
  if (kind === 'agents') {
    const createAgent =
      cloudAccess?.authenticated === false ? () => cloudAccess.requestLogin() : onCreateAgent
    return (
      <>
        <AgentMarket
          key={`${domain}:${currentUserId}`}
          agents={agents}
          unavailableSource={unavailableSource}
          loadError={loadError}
          scope={agentScope}
          pending={marketPending}
          onScopeChange={onAgentScopeChange}
          onRetry={onRetry}
          workspaces={workspaces}
          messages={messages}
          locale={locale}
          currentUserId={currentUserId}
          onOpenResource={openResource}
          projectFilter={
            onNavigate && api.projects.listCollaborationGroups ? (
              <AgentMarketProjectFilter
                cloudOnly={agentScope !== 'mine'}
                projects={projects}
                value=""
                locale={locale === 'zh-CN' ? 'zh-CN' : 'en'}
                onChange={id =>
                  onNavigate({
                    ...rootLocation(domain, 'agents'),
                    agentTeamProjectId: id || undefined,
                  })
                }
              />
            ) : undefined
          }
          copyToAssistant={copyToAssistant}
          onCreate={createAgent}
          agentInstances={agentInstances}
          onDelegateAgent={onDelegateAgent}
          onInviteAgent={onInviteAgent}
          onManage={agent => onManageResource('agents', agent.id, agent.location ?? 'cloud')}
          onDelete={setDeleteId}
        />
        {resourceDialogs}
      </>
    )
  }

  const localWorkspace = workspaces.find(workspace => workspace.location === 'local')
  const startCreate = () => {
    if (domain === 'cloud') setCreateOpen(true)
    else if (kind === 'teams' && localWorkspace) onCreateTeam(localWorkspace.id)
  }
  const canCreate =
    domain === 'local'
      ? kind === 'teams' && Boolean(localWorkspace)
      : kind === 'teams' || canCreateDevice
  const pageCopy = resourceCatalogCopy(kind, messages)

  const teamRows = groups.map(group => {
    const owningProject =
      group.owner_type === 'project'
        ? projects.find(project => project.id === group.owner_id)
        : null
    const owningWorkspace =
      workspaces.find(
        workspace =>
          workspace.id === group.workspace_id ||
          (group.owner_type === 'workspace' && workspace.id === group.owner_id)
      ) ??
      (owningProject?.workspace_id
        ? workspaces.find(workspace => workspace.id === owningProject.workspace_id)
        : null)
    const participants = Array.from(
      new Map(
        [group.leader, ...group.members].map(member => [`${member.kind}:${member.id}`, member])
      ).values()
    )
    return {
      id: group.id,
      name: group.name,
      source:
        owningWorkspace?.location ??
        workspaceLocations.get(group.workspace_id) ??
        ('cloud' as const),
      scope: 'shared' as const,
      owner: owningProject?.name ?? owningWorkspace?.name ?? group.owner_id,
      ownership:
        group.owner_type === 'project'
          ? messages.projectOwnership.replace('{{name}}', owningProject?.name ?? group.owner_id)
          : messages.workspaceOwnership.replace(
              '{{name}}',
              owningWorkspace?.name ?? group.owner_id
            ),
      detail: `${participants.length} ${messages.memberCount}`,
      access: messages.currentWorkspace,
      workspaceId: group.workspace_id,
      leader: participantName(group.leader, group.workspace_id),
      leaderKind: group.leader.kind,
      participants,
      tools: [] as string[],
      updatedAt: group.updated_at,
      status: messages.available,
      statusTone: 'available',
      workspaceNames: owningWorkspace ? [owningWorkspace.name] : [],
    }
  })
  const deviceRows = environments.map(environment => ({
    id: environment.id,
    name: environment.name,
    source: environment.is_current_device === true ? ('local' as const) : ('cloud' as const),
    scope: environment.owner_type === 'user' ? ('mine' as const) : ('shared' as const),
    owner: environment.owner_name,
    ownership: '',
    detail: `${environment.device_id != null ? `#${environment.device_id} · ` : ''}${environment.coding_tools.length} ${messages.toolCount}`,
    access:
      environment.owner_type === 'workspace' ? messages.currentWorkspace : messages.personalOwner,
    workspaceId: '',
    leader: '',
    participants: [] as CollaborationGroup['members'],
    leaderKind: 'agent',
    tools: environment.coding_tools,
    updatedAt: environment.updated_at,
    status:
      environment.status === 'online'
        ? messages.online
        : environment.status === 'provisioning'
          ? messages.provisioning
          : environment.status === 'error'
            ? messages.errorStatus
            : messages.offline,
    statusTone: environment.status,
    workspaceCount:
      environment.workspace_ids?.length ?? (environment.owner_type === 'workspace' ? 1 : 0),
    workspaceNames: workspaces
      .filter(workspace =>
        environment.owner_type === 'workspace'
          ? workspace.id === environment.owner_id
          : environment.workspace_ids?.includes(workspace.id)
      )
      .map(workspace => workspace.name),
  }))
  const rows = kind === 'teams' ? teamRows : deviceRows
  const visibleRows = rows.filter(
    row =>
      (kind !== 'devices' || row.statusTone === 'online') &&
      (scope === 'all' || row.scope === scope) &&
      (!normalizedQuery ||
        `${row.name} ${row.owner} ${row.workspaceNames.join(' ')}`
          .toLocaleLowerCase()
          .includes(normalizedQuery))
  )
  const PageIcon = kind === 'teams' ? UsersRound : Monitor
  const rowsInSource = kind === 'devices' ? rows.filter(row => row.statusTone === 'online') : rows
  const scopeCounts = {
    all: rowsInSource.length,
    mine: rowsInSource.filter(row => row.scope === 'mine').length,
    shared: rowsInSource.filter(row => row.scope === 'shared').length,
  }
  const formatCount = (template: string, count: number) =>
    template.replace('{{count}}', String(count))
  const workspaceUsage = (row: (typeof rows)[number]) =>
    row.source === 'local'
      ? messages.localSpaces
      : ('workspaceCount' in row ? row.workspaceCount : row.workspaceNames.length)
        ? formatCount(
            messages.addedToSpaceCount,
            'workspaceCount' in row ? row.workspaceCount : row.workspaceNames.length
          )
        : messages.notAddedToSpace
  return (
    <div className="flex h-full min-w-0 flex-col" data-testid={`collaboration-${kind}-page`}>
      <CollaborationSectionHeader
        className="collaboration-resource-collection-header"
        icon={PageIcon}
        title={pageCopy.title}
        parent={
          openResource
            ? {
                icon: Bot,
                label: messages.agents,
                testId: 'collaboration-resources-back-to-agents',
                onBack: () => openResource('agents'),
              }
            : undefined
        }
        actions={
          canCreate ? (
            <ControlButton
              variant="primary"
              type="button"
              className="collaboration-primary-button"
              data-testid={`collaboration-${kind}-create`}
              onClick={startCreate}
            >
              <Plus aria-hidden="true" />
              {pageCopy.create}
            </ControlButton>
          ) : null
        }
      >
        <span className="text-sm text-text-secondary">
          {deviceCatalog && !deviceCatalog.complete && !rowsInSource.length
            ? '—'
            : rowsInSource.length}
        </span>
      </CollaborationSectionHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={`${section.body} collaboration-resource-catalog-page`}>
          <p className="mb-4 text-sm text-text-secondary">{pageCopy.hint}</p>
          {preferences && (
            <section
              className="mb-4 border-b border-border pb-4"
              data-testid="collaboration-device-preferences"
            >
              {preferences}
            </section>
          )}
          <div className="collaboration-resource-catalog-toolbar">
            <div className="collaboration-resource-filter-stack">
              <div
                className="collaboration-resource-scope-filter"
                role="group"
                aria-label={messages.resourceSource}
              >
                {(['all', 'mine', 'shared'] as const).map(candidate => (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className={scope === candidate ? 'active' : undefined}
                    aria-pressed={scope === candidate}
                    data-testid={`collaboration-${kind}-scope-${candidate}`}
                    key={candidate}
                    onClick={() => setScope(candidate)}
                  >
                    {candidate === 'all'
                      ? messages.allSources
                      : candidate === 'mine'
                        ? messages.createdByMe
                        : messages.teamShared}
                    <em>
                      {deviceCatalog && !deviceCatalog.complete && !rows.length
                        ? '—'
                        : scopeCounts[candidate]}
                    </em>
                  </ControlButton>
                ))}
              </div>
            </div>
            <label className="collaboration-resource-catalog-search">
              <Search aria-hidden="true" />
              <ControlInput
                data-testid={`collaboration-${kind}-search`}
                placeholder={pageCopy.search}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </label>
          </div>

          {teamAgents && (
            <PanelFeedback
              state={teamAgents}
              errorMessage={translate('todo.agent_picker_load_failed', '无法加载智能体')}
              translate={translate}
              testId="collaboration-teams-agents"
            />
          )}
          {deviceCatalog ? (
            <DeviceCatalogFeedback catalog={deviceCatalog} translate={translate} />
          ) : null}
          <section className="collaboration-resource-catalog-list" data-kind={kind}>
            {visibleRows.length ? (
              <div className="collaboration-resource-catalog-list-header">
                <span>{pageCopy.title}</span>
                {kind === 'teams' ? (
                  <>
                    <span>{messages.leader}</span>
                    <span>{messages.memberCount}</span>
                    <span>{messages.ownership}</span>
                    <span>{messages.usedBySpaces}</span>
                  </>
                ) : (
                  <>
                    <span>{messages.runStatus}</span>
                    <span>{messages.lastSeen}</span>
                    <span>{messages.toolCount}</span>
                    <span>{messages.usedBySpaces}</span>
                  </>
                )}
                <span aria-hidden="true" />
              </div>
            ) : null}
            {visibleRows.length ? (
              visibleRows.map(row => (
                <article
                  data-source={row.source}
                  data-testid={`collaboration-${kind}-row-${row.id}`}
                  key={row.id}
                >
                  <span className="collaboration-resource-row-icon">
                    {kind === 'teams' ? (
                      <UsersRound aria-hidden="true" />
                    ) : (
                      <Monitor aria-hidden="true" />
                    )}
                  </span>
                  <span className="collaboration-resource-row-copy">
                    <strong>{row.name}</strong>
                    {row.detail ? <small>{row.detail}</small> : null}
                  </span>
                  {kind === 'teams' ? (
                    <>
                      <span className="collaboration-resource-row-leader">
                        {row.leaderKind === 'human' ? (
                          <UserRound aria-hidden="true" />
                        ) : (
                          <Bot aria-hidden="true" />
                        )}
                        <Tooltip label={row.leader ?? ''} onlyWhenTruncated="not-full">
                          <span>{row.leader}</span>
                        </Tooltip>
                      </span>
                      <span className="collaboration-resource-row-members">
                        {row.participants.slice(0, 3).map(member => {
                          const label = participantName(member, row.workspaceId)
                          return (
                            <Tooltip
                              key={`${member.kind}:${member.id}`}
                              label={label ?? ''}
                              onlyWhenTruncated="not-full"
                            >
                              <span aria-label={label}>
                                {member.kind === 'human' ? (
                                  <UserRound aria-hidden="true" />
                                ) : (
                                  <Bot aria-hidden="true" />
                                )}
                              </span>
                            </Tooltip>
                          )
                        })}
                        {row.participants.length > 3 ? (
                          <em>+{row.participants.length - 3}</em>
                        ) : null}
                      </span>
                      <Tooltip label={row.ownership ?? ''} onlyWhenTruncated="not-full">
                        <span
                          className="collaboration-resource-row-ownership"
                          data-testid={`collaboration-team-owner-${row.id}`}
                        >
                          {row.ownership}
                        </span>
                      </Tooltip>
                      <span className="collaboration-resource-row-detail">
                        {workspaceUsage(row)}
                      </span>
                    </>
                  ) : (
                    <>
                      <span
                        className="collaboration-resource-row-status"
                        data-tone={row.statusTone}
                      >
                        {row.status}
                      </span>
                      <DeviceLastSeen
                        device={environments.find(device => device.id === row.id)!}
                        locale={locale}
                        messages={messages}
                        now={now}
                      />
                      <span className="collaboration-resource-row-tools">
                        {row.tools.slice(0, 3).map(tool => (
                          <em key={tool}>{runtimeLabel(tool)}</em>
                        ))}
                        {row.tools.length > 3 ? <em>+{row.tools.length - 3}</em> : null}
                      </span>
                      <span className="collaboration-resource-row-detail">
                        {workspaceUsage(row)}
                      </span>
                    </>
                  )}
                  <span className="collaboration-resource-row-actions">
                    {kind === 'devices' &&
                    onDeleteDevice &&
                    canDeleteOfflineDevice(
                      environments.find(device => device.id === row.id)!,
                      currentUserId
                    ) ? (
                      <Tooltip label={messages.deleteDevice}>
                        <ControlButton
                          variant="unstyled"
                          type="button"
                          className="collaboration-resource-settings-button collaboration-resource-delete-button"
                          aria-label={messages.deleteDevice}
                          data-testid={`collaboration-devices-delete-${row.id}`}
                          onClick={() =>
                            setDeletingDevice(environments.find(device => device.id === row.id)!)
                          }
                        >
                          <Trash2 aria-hidden="true" />
                        </ControlButton>
                      </Tooltip>
                    ) : null}
                    {kind !== 'teams' && row.source === 'cloud' && sharingWorkspaces ? (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        className="collaboration-resource-bind-button"
                        data-testid={`collaboration-${kind}-bind-${row.id}`}
                        onClick={() => {
                          setBindingResourceId(row.id)
                        }}
                      >
                        {messages.addToSpace}
                      </ControlButton>
                    ) : null}
                    {
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        className="collaboration-resource-settings-button"
                        aria-label={messages.resourceSettings}
                        data-testid={`collaboration-${kind}-settings-${row.id}`}
                        onClick={() => onManageResource(kind, row.id, row.source)}
                      >
                        <Settings aria-hidden="true" />
                      </ControlButton>
                    }
                    {kind === 'teams' ? (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        className="collaboration-resource-settings-button collaboration-resource-delete-button"
                        aria-label={messages.deleteTeam}
                        data-testid={`collaboration-teams-delete-${row.id}`}
                        onClick={() => setDeleteId(row.id)}
                      >
                        <Trash2 aria-hidden="true" />
                      </ControlButton>
                    ) : null}
                  </span>
                </article>
              ))
            ) : deviceCatalog && !deviceCatalog.complete ? null : (
              <div className="collaboration-resource-catalog-empty">
                <PageIcon aria-hidden="true" />
                <strong>
                  {kind === 'devices'
                    ? translate('todo.device_catalog_empty', '尚未添加设备')
                    : domain === 'local'
                      ? messages.noLocalTeams
                      : messages.noCloudTeams}
                </strong>
                <p>{pageCopy.hint}</p>
              </div>
            )}
          </section>
        </div>
      </div>
      {resourceDialogs}
      {deletingDevice && onDeleteDevice ? (
        <DeviceDeleteDialog
          device={deletingDevice}
          protectedRegistration={
            !environments.some(
              device => device.id === deletingDevice.id && !isDeviceDeletionProtected(device)
            )
          }
          workspaceNames={
            deviceRows.find(row => row.id === deletingDevice.id)?.workspaceNames ?? []
          }
          locale={locale}
          messages={messages}
          onDelete={onDeleteDevice}
          onClose={() => setDeletingDevice(null)}
        />
      ) : null}
    </div>
  )
}

function ResourceDeleteDialog({
  kind,
  name,
  onDelete,
  messages,
  onClose,
}: {
  kind: 'agent' | 'team'
  name: string
  onDelete(): Promise<void>
  messages: PlatformMessages
  onClose(): void
}) {
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const action = kind === 'agent' ? messages.deleteAgent : messages.deleteTeam
  const description = kind === 'agent' ? messages.deleteAgentConfirm : messages.deleteTeamConfirm
  return (
    <div
      className="collaboration-resource-dialog-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !deleteBusy) onClose()
      }}
    >
      <DialogSurface
        kind="alertdialog"
        onClose={deleteBusy ? undefined : onClose}
        render={
          <section
            className="collaboration-resource-dialog collaboration-delete-agent-dialog"
            aria-labelledby={`collaboration-delete-${kind}-title`}
            data-testid={`collaboration-delete-${kind}-dialog`}
          />
        }
      >
        <header>
          <div>
            <h2 id={`collaboration-delete-${kind}-title`}>{action}</h2>
            <p>
              <strong>{name}</strong>
              <br />
              {description}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-resource-dialog-close"
            aria-label={messages.cancel}
            data-testid={`collaboration-delete-${kind}-close`}
            disabled={deleteBusy}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </ControlButton>
        </header>
        {deleteError ? (
          <p role="alert" className="collaboration-resource-form-error">
            {deleteError}
          </p>
        ) : null}
        <div className="collaboration-resource-form-actions collaboration-delete-agent-actions">
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-secondary-button"
            data-testid={`collaboration-delete-${kind}-cancel`}
            disabled={deleteBusy}
            onClick={onClose}
          >
            {messages.cancel}
          </ControlButton>
          <ControlButton
            variant="destructive"
            type="button"
            className="collaboration-primary-button"
            data-testid={`collaboration-delete-${kind}-confirm`}
            disabled={deleteBusy}
            onClick={() => {
              setDeleteBusy(true)
              setDeleteError(null)
              void onDelete()
                .then(onClose)
                .catch(() => setDeleteError(messages.deleteFailed))
                .finally(() => setDeleteBusy(false))
            }}
          >
            {deleteBusy ? messages.deleting : action}
          </ControlButton>
        </div>
      </DialogSurface>
    </div>
  )
}
