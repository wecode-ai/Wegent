// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { normalizeProjectAgent } from '../project-agent-config/model'
import { SelectField } from '../controls/SelectField'
import type { CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { useCollaborationPortalTheme } from '../theme'
import type {
  CollaborationGroup,
  CollaborationGroupStage,
  CollaborationOwnedAgent,
  CollaborationWorkspace,
} from '../types'
import type { AgentProject } from './ProjectAgentPages'
import { marketPermissions } from './agentMarketModel'
import { agentTeamMessages } from './agentTeamMessages'
import { AgentTeamRoleEditor, type RoleModelContext } from './AgentTeamRoleEditor'
import { LeadSummary, TeamTree } from './AgentTeamTree'
import {
  canManageWorkspaceTeams,
  collaborationGroupAgentId,
  createLeaderTeamIndex,
  createTeamGroups,
  firstTeamName,
  projectGroupBindings,
  reviseTeamRoles,
  teamCandidates,
  teamRoleDirectory,
  teamRoles,
} from './agentTeamRoles'
import { resourceId } from './issueAgentChoices'
import { createTeamParticipants, RootTeamEditor } from './PlatformRootTeamEditor'
import { usePanelData } from './usePanelData'
import type { CollaborationPlatformHostAdapter } from './types'
import styles from './AgentTeamPanel.module.css'

interface TeamProps {
  agent?: CollaborationOwnedAgent
  project?: Pick<AgentProject, 'id' | 'agents' | 'groups' | 'refresh'> & {
    agentId: string
  }
  draftName?: string
  startAdding?: boolean
  onEditBasics?(): void
  onCreateAgent?(): void
  onInvite?(): void
  api: SharedWorkspaceApi
  host: CollaborationPlatformHostAdapter
  workspaces: CollaborationWorkspace[]
  locale: CollaborationLocale
  onSaved(): Promise<void>
}

type ExistingTeamProps = TeamProps & {
  agent: CollaborationOwnedAgent
  startAdding: boolean
}

function TeamFeedback({ locale, retry }: { locale: CollaborationLocale; retry?: () => void }) {
  const copy = agentTeamMessages[locale]
  return retry ? (
    <p role="alert" className="flex items-center gap-2 py-4 text-sm text-destructive">
      {copy.loadFailed}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="agent-team-retry"
        onClick={retry}
      >
        {copy.retry}
      </Button>
    </p>
  ) : (
    <p role="status" className="py-4 text-sm text-text-secondary">
      {copy.loading}
    </p>
  )
}

export function AgentTeamPanel(props: TeamProps) {
  const { agent, onCreateAgent } = props
  const [startAdding, setStartAdding] = useState(props.startAdding ?? false)
  if (props.project)
    return (
      <div className={styles.panel} data-testid="agent-team-panel">
        <ScopedTeam
          key={props.project.agentId}
          {...props}
          scopeId={props.project.id}
          startAdding={startAdding}
        />
      </div>
    )
  if (agent)
    return (
      <ExistingTeam
        key={`${props.host.currentUser?.id}:${agent.location}:${agent.id}`}
        {...props}
        agent={agent}
        startAdding={startAdding}
      />
    )
  return (
    <EmptyTeam
      {...props}
      onAdd={
        onCreateAgent &&
        (() => {
          setStartAdding(true)
          onCreateAgent()
        })
      }
    />
  )
}

function EmptyTeam({
  agent,
  draftName,
  locale,
  onEditBasics,
  onAdd,
}: TeamProps & { onAdd?(): void }) {
  const copy = agentTeamMessages[locale]
  const name = agent?.name || draftName?.trim() || copy.unnamed
  return (
    <div className={styles.panel} data-testid="agent-team-panel">
      <div className={styles.split}>
        <TeamTree
          copy={onAdd ? { ...copy, add: agent ? copy.invite : copy.createAndAdd } : copy}
          name={name}
          onAdd={onAdd}
        />
        <section className={styles.sheet} data-testid="agent-team-inspector">
          <LeadSummary copy={copy} name={name} agent={agent} onEditBasics={onEditBasics} />
          <p className={styles.hint}>
            {agent ? copy.noWorkspace : onAdd ? copy.createHint : copy.saveFirst}
          </p>
        </section>
      </div>
    </div>
  )
}

function ExistingTeam(props: ExistingTeamProps) {
  const { agent, api, workspaces, host, locale } = props
  const copy = agentTeamMessages[locale]
  const location = agent.location ?? 'cloud'
  const canManage = marketPermissions(agent, host.currentUser?.id).manage
  const teamId = agent.team_id
  const projectOptions = api.resources?.agentAccess?.projectOptions
  const loadProjects = useCallback(async () => {
    if (!teamId || !projectOptions) return []
    return (await projectOptions(teamId)).projects
  }, [teamId, projectOptions])
  const projects = usePanelData(
    loadProjects,
    canManage &&
      location === 'cloud' &&
      !!teamId &&
      !!projectOptions &&
      !!api.projects.listCollaborationGroups &&
      agent.owner_type === 'user' &&
      agent.owner_id === String(host.currentUser?.id)
  )
  const findTeams = useCallback(async () => {
    const entries = await api.resources!.listIssueGroups!()
    const leaderId = collaborationGroupAgentId(agent)
    return entries.filter(item => item.leader.kind === 'agent' && item.leader.id === leaderId)
  }, [api, agent])
  const directory = usePanelData(
    findTeams,
    canManage &&
      location === 'cloud' &&
      !!api.workspaces &&
      !!api.resources?.listIssueGroups &&
      !agent.workspaceIds &&
      workspaces.length > 1
  )
  const scopes = useMemo(() => {
    // Keep previously granted workspace scopes. Editing collaborators must
    // never grant a workspace access to a new agent.
    const bound = new Set(agent.workspaceIds)
    if (agent.owner_type === 'workspace') bound.add(agent.owner_id)
    for (const group of directory.data ?? []) bound.add(group.workspace_id)
    const spaces = api.workspaces
      ? workspaces.filter(
          space => space.location === location && (location === 'local' || bound.has(space.id))
        )
      : []
    return [
      ...(projects.data ?? []).map(project => ({
        value: 'project:' + project.id,
        label: copy.project + ' · ' + project.name,
        id: project.id,
        workspace: undefined,
      })),
      ...spaces.map(workspace => ({
        value: 'workspace:' + workspace.id,
        label: copy.workspace + ' · ' + workspace.name,
        id: workspace.id,
        workspace,
      })),
    ]
  }, [api.workspaces, agent, location, workspaces, projects.data, directory.data, copy])
  const [selectedId, select] = useState('')
  if (!canManage) return <p className="py-4 text-sm text-text-secondary">{copy.readOnly}</p>
  if (projects.error) return <TeamFeedback locale={locale} retry={projects.refresh} />
  if (directory.error) return <TeamFeedback locale={locale} retry={directory.refresh} />
  if (projects.loading || directory.loading) return <TeamFeedback locale={locale} />
  const scope = scopes.find(item => item.value === selectedId) ?? scopes[0]
  if (!scope) return <EmptyTeam {...props} onAdd={props.onInvite} />
  return (
    <div className={styles.panel} data-testid="agent-team-panel">
      <SelectField
        testId="agent-team-workspace"
        accessibleLabel={copy.scope}
        value={scope.value}
        options={scopes}
        onChange={select}
        density="compact"
        className="mb-3 max-w-xs"
      />
      <ScopedTeam key={scope.value} {...props} scopeId={scope.id} workspace={scope.workspace} />
    </div>
  )
}

type ScopedTeamProps = TeamProps & {
  startAdding: boolean
  scopeId: string
  workspace?: CollaborationWorkspace
}

const TeamSelect = memo(SelectField<string>)

function ScopedTeam(props: ScopedTeamProps) {
  const { workspace, scopeId, agent, api, locale } = props
  const copy = agentTeamMessages[locale]
  const target = workspace ? api.workspaces! : api.projects
  const projectGroups = props.project?.groups
  const resource = useMemo(
    () =>
      projectGroups ?? createTeamGroups(scopeId, () => target.listCollaborationGroups!(scopeId)),
    [projectGroups, target, scopeId]
  )
  const userId = props.host.currentUser?.id
  const projectAgents = props.project?.agents
  const workspaceParticipants = useMemo(
    () => workspace && createTeamParticipants(api, scopeId, userId),
    [api, scopeId, userId, workspace]
  )
  const participants = useMemo(
    () =>
      workspaceParticipants ??
      createAsyncResource(scopeId, async () => {
        const [members, agents] = await Promise.all([
          api.members.list(scopeId),
          projectAgents ?? api.agents.list(scopeId),
        ])
        return {
          members: members.filter(member => member.can_be_assignee !== false),
          agents: agents.filter(row => row.status === 'active'),
        }
      }),
    [api, scopeId, workspaceParticipants, projectAgents]
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getRosterSnapshot)
  const roster = useSyncExternalStore<ReturnType<typeof participants.getSnapshot>>(
    participants.subscribe,
    participants.getSnapshot
  )
  const bindings = useMemo(
    () => (!workspace && roster.data ? projectGroupBindings(roster.data.agents) : undefined),
    [roster.data, workspace]
  )
  const [chosenBinding, chooseBinding] = useState('')
  const [teamId, select] = useState('')
  const selectBinding = useCallback((id: string) => {
    chooseBinding(id)
    select('')
  }, [])
  const leaderOptions = useMemo(() => {
    if (workspace || props.project || !agent?.team_id || !roster.data) return []
    const id = String(agent.team_id)
    return roster.data.agents
      .filter(row => resourceId(row) === id)
      .map(row => ({
        value: row.id,
        label: row.name + ' · #' + row.id,
        testId: 'agent-team-binding-option-' + row.id,
      }))
  }, [workspace, props.project, agent?.team_id, roster.data])
  const selectedBinding = bindings?.byId.get(chosenBinding)
  const leaderId =
    props.project?.agentId ??
    (workspace && agent
      ? collaborationGroupAgentId(agent)
      : leaderOptions.length === 1
        ? leaderOptions[0].value
        : selectedBinding && resourceId(selectedBinding) === String(agent?.team_id)
          ? selectedBinding.id
          : undefined)
  const owner = workspace ? 'workspace' : 'project'
  const checking = projectGroups && !projectGroups.local && snapshot.status === 'loading'
  const teamsForLeader = useMemo(
    () => snapshot.data && createLeaderTeamIndex(snapshot.data, scopeId, owner, bindings),
    [snapshot.data, scopeId, owner, bindings]
  )
  const teams = !checking && leaderId !== undefined ? teamsForLeader?.(leaderId) : undefined
  const team = useSyncExternalStore(resource.subscribe, () =>
    resource.getTeam(teams?.byId.get(teamId) ?? teams?.first)
  )
  const candidates = useMemo(
    () => roster.data && teamCandidates(roster.data, bindings),
    [roster.data, bindings]
  )
  const aliases = useMemo(() => bindings?.candidateAliases(team ?? null), [bindings, team])
  const directory = useMemo(
    () => candidates && teamRoleDirectory(candidates, aliases),
    [candidates, aliases]
  )
  const modelHost = props.host.projectAgentConfiguration
  const projectModels = useMemo(() => {
    if (!bindings || !modelHost) return
    const agents: RoleModelContext['agents'] = new Map()
    return {
      agents,
      resolveAgent(id: string) {
        const row = bindings.projectAgent(id)
        if (!row) return
        const cached = agents.get(row.id)
        if (cached) return cached
        const model = normalizeProjectAgent({ ...row })
        agents.set(row.id, model)
        return model
      },
      host: modelHost,
      projectId: scopeId,
      location: api.projects.location ?? 'cloud',
    }
  }, [bindings, modelHost, scopeId, api.projects])
  const [refreshFailed, setRefreshFailed] = useState(false)
  const refreshCatalog = async () => {
    if (!resource.hasSubscribers()) return
    setRefreshFailed(false)
    try {
      await props.onSaved()
    } catch {
      if (resource.hasSubscribers()) setRefreshFailed(true)
    }
  }
  if (snapshot.status === 'error' || roster.status === 'error') {
    const retry = () => {
      if (snapshot.status === 'error') void resource.reload()
      if (roster.status === 'error') void participants.reload()
    }
    return <TeamFeedback locale={locale} retry={retry} />
  }
  if (!snapshot.data || !directory || checking) return <TeamFeedback locale={locale} />
  const bindingPicker = leaderOptions.length > 1 && (
    <TeamSelect
      testId="agent-team-binding"
      accessibleLabel={copy.projectAgent}
      placeholder={copy.projectAgent}
      options={leaderOptions}
      value={leaderId ?? ''}
      onChange={selectBinding}
      density="compact"
      className="mb-3 max-w-xs"
    />
  )
  if (bindingPicker && !leaderId) return bindingPicker
  return (
    <>
      {bindingPicker}
      {refreshFailed && (
        <p role="alert" className="text-sm text-text-secondary">
          {copy.refreshFailed}
        </p>
      )}
      {team && teams && teams.options.length > 1 && (
        <TeamSelect
          testId="agent-team-select"
          accessibleLabel={copy.team}
          value={team.id}
          options={teams.options}
          onChange={select}
          density="compact"
          className="mb-3 max-w-xs"
        />
      )}
      <TeamDetails
        key={team?.id ?? 'solo:' + leaderId}
        {...props}
        projectModels={projectModels}
        getGroups={resource.getGroups}
        participants={workspaceParticipants}
        directory={directory}
        team={team}
        refreshGroups={resource.reload}
        refreshCatalog={refreshCatalog}
        leaderId={team?.leader.id ?? leaderId}
        apply={saved => {
          if (!resource.hasSubscribers()) return
          resource.saveTeam(saved, !team)
          select(saved.id)
          props.host.notify?.(copy.saved, 'success')
          void props.project?.refresh()
        }}
      />
    </>
  )
}

function TeamDetails({
  projectModels,
  project,
  agent,
  api,
  host,
  workspace,
  locale,
  team,
  getGroups,
  participants,
  directory,
  apply,
  refreshGroups,
  refreshCatalog,
  scopeId,
  leaderId,
  startAdding,
  draftName,
  onEditBasics,
}: ScopedTeamProps & {
  team?: CollaborationGroup
  projectModels?: Omit<RoleModelContext, 'saved'>
  getGroups(): CollaborationGroup[]
  participants?: ReturnType<typeof createTeamParticipants>
  directory: ReturnType<typeof teamRoleDirectory>
  apply(group: CollaborationGroup): void
  refreshCatalog(): Promise<void>
  refreshGroups(): Promise<void>
  leaderId?: string
}) {
  const theme = useCollaborationPortalTheme()
  const copy = agentTeamMessages[locale]
  const leaderKey = 'agent:' + leaderId
  const mayManage = !workspace || canManageWorkspaceTeams(workspace)
  const leader = directory.get(leaderKey)
  const name = draftName?.trim() || agent?.name || copy.unnamed
  const modelContext = useMemo(
    () =>
      projectModels && {
        ...projectModels,
        saved: new Map(
          team?.members.filter(m => m.kind === 'agent').map(m => [m.id, m.model_override])
        ),
      },
    [projectModels, team]
  )
  const roles = useMemo(() => teamRoles(team, directory, copy.unknown), [team, directory, copy])
  const assigned = useMemo(() => directory.assigned(roles), [directory, roles])
  const [selected, select] = useState<string | undefined>(
    startAdding && leader && !team && mayManage ? 'new' : undefined
  )
  const [advanced, showAdvanced] = useState<{ groupId?: string; groups: CollaborationGroup[] }>()
  const [pending, setPending] = useState(false)
  const [canReload, setCanReload] = useState(false)
  const adding = selected === 'new'
  const role = selected ? roles.get(selected) : roles.values().next().value
  const editable = mayManage && !team?.personal_team_managed && !team?.binding_required
  const canEdit = editable && Boolean(leader)
  const target = workspace ? api.workspaces! : api.projects
  const save = async (next: CollaborationGroupStage | null) => {
    if (!leader || !canEdit || pending) return
    const person = next?.assignee
    // Model edits are authorized against the project agent, not its historic Team ID.
    const binding =
      person?.kind === 'agent' && 'model_override' in person
        ? projectModels?.resolveAgent(person.id)?.id
        : undefined
    const roster = reviseTeamRoles(team, leader, roles, role, next, binding)
    if (
      roster.stages.length > 50 ||
      roster.members.some(member => member.responsibility?.length > 2000)
    )
      throw new Error(copy.limits)
    setPending(true)
    try {
      if (team ? !target.updateCollaborationGroup : !target.createCollaborationGroup)
        throw new Error(copy.failed)
      const saved = team
        ? await target.updateCollaborationGroup!(scopeId, team.id, {
            version: team.version,
            ...roster,
          })
        : await target.createCollaborationGroup!(scopeId, {
            name: firstTeamName(name, getGroups()),
            leader,
            coordinationMode: 'manager',
            ...roster,
          })
      select(next?.id)
      setCanReload(false)
      apply(saved)
    } catch (error) {
      if (project?.groups && !project.groups.local) {
        project.groups.invalidate()
        setCanReload(true)
      }
      throw error
    } finally {
      setPending(false)
    }
  }
  return (
    <div className={styles.split}>
      <TeamTree
        copy={copy}
        name={name}
        onAdd={canEdit ? () => select('new') : undefined}
        roles={roles}
        selected={adding ? 'new' : role?.id}
        candidates={assigned}
        pending={pending}
        onSelect={select}
      />
      <section className={styles.sheet} data-testid="agent-team-inspector">
        {adding || role ? (
          <AgentTeamRoleEditor
            key={role ? `${role.id}:${team?.version}` : 'new'}
            modelContext={modelContext}
            role={role}
            directory={directory}
            leaderKey={leaderKey}
            copy={copy}
            editable={canEdit}
            pending={pending}
            onCancel={() => select('lead')}
            onSave={save}
          />
        ) : (
          <>
            <LeadSummary
              copy={copy}
              name={name}
              agent={agent}
              hasRoles={roles.size > 0}
              onEditBasics={onEditBasics}
            />
            {canEdit && workspace && (
              <div className="flex flex-wrap gap-2">
                {team && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="agent-team-settings"
                    onClick={() => showAdvanced({ groupId: team.id, groups: getGroups() })}
                  >
                    {copy.more}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="agent-team-create"
                  onClick={() => showAdvanced({ groups: getGroups() })}
                >
                  {copy.addTeam}
                </Button>
              </div>
            )}
          </>
        )}
        {canReload && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="agent-team-reload"
            disabled={pending}
            onClick={() => void refreshGroups()}
          >
            {locale === 'zh-CN' ? '放弃修改并重新加载' : 'Discard changes and reload'}
          </Button>
        )}
        {!editable ? (
          <p className={styles.hint}>{copy.readOnly}</p>
        ) : !leader ? (
          <p className={styles.hint}>{copy.access}</p>
        ) : null}
      </section>
      {advanced &&
        workspace &&
        canEdit &&
        createPortal(
          <div {...theme} className={`${theme.className} fixed inset-0 z-modal`}>
            <RootTeamEditor
              api={api}
              host={host}
              workspace={workspace}
              groups={advanced.groups}
              participantSource={participants}
              teamLeader={agent}
              locale={locale}
              groupId={advanced.groupId}
              onClose={() => showAdvanced(undefined)}
              onCreated={refreshGroups}
              onAgentAdded={refreshCatalog}
            />
          </div>,
          document.body
        )}
    </div>
  )
}
