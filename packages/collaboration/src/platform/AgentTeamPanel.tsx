// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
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
import { AgentTeamRoleEditor } from './AgentTeamRoleEditor'
import { LeadSummary, TeamTree } from './AgentTeamTree'
import {
  canManageWorkspaceTeams,
  collaborationGroupAgentId,
  firstTeamName,
  reviseTeamRoles,
  teamCandidates,
  teamRoles,
} from './agentTeamRoles'
import { createTeamParticipants, RootTeamEditor } from './PlatformRootTeamEditor'
import { usePanelData } from './usePanelData'
import type { CollaborationPlatformHostAdapter } from './types'
import styles from './AgentTeamPanel.module.css'

interface TeamProps {
  agent?: CollaborationOwnedAgent
  project?: Pick<AgentProject, 'id' | 'agents' | 'refresh'> & {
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

function ScopedTeam(props: ScopedTeamProps) {
  const { workspace, scopeId, agent, api, locale } = props
  const copy = agentTeamMessages[locale]
  const target = workspace ? api.workspaces! : api.projects
  const resource = useMemo(
    () => createAsyncResource(scopeId, () => target.listCollaborationGroups!(scopeId)),
    [target, scopeId]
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
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const roster = useSyncExternalStore<ReturnType<typeof participants.getSnapshot>>(
    participants.subscribe,
    participants.getSnapshot
  )
  // Project assignments reference project agent IDs, never cloud team IDs.
  const leaderId = useMemo(
    () =>
      props.project?.agentId ??
      (workspace && agent
        ? collaborationGroupAgentId(agent)
        : agent?.team_id
          ? roster.data?.agents.find(row => row.team_id === agent.team_id)?.id
          : undefined),
    [workspace, roster.data, agent, props.project?.agentId]
  )
  const candidates = useMemo(() => {
    if (!roster.data) return
    if (workspace) return teamCandidates(roster.data)
    return teamCandidates({
      members: roster.data.members,
      agents: roster.data.agents.map(({ id, name }) => ({ id, name })),
    })
  }, [roster.data, workspace])
  const projectModels = useMemo(() => {
    if (workspace || !roster.data || !props.host.projectAgentConfiguration) return
    const agents = new Map(
      roster.data.agents.map(agent => [String(agent.id), normalizeProjectAgent({ ...agent })])
    )
    return {
      agents,
      host: props.host.projectAgentConfiguration,
      projectId: scopeId,
      location: api.projects.location ?? 'cloud',
    }
  }, [workspace, roster.data, props.host.projectAgentConfiguration, scopeId, api.projects])
  const [teamId, select] = useState('')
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
  const teams = useMemo(() => {
    const managed =
      snapshot.data?.filter(
        group =>
          group.owner_type === (workspace ? 'workspace' : 'project') &&
          group.owner_id === scopeId &&
          group.leader.kind === 'agent' &&
          group.leader.id === leaderId
      ) ?? []
    return {
      first: managed[0],
      byId: new Map(managed.map(team => [team.id, team])),
      options: managed.map(team => ({ value: team.id, label: team.name })),
    }
  }, [snapshot.data, leaderId, scopeId, workspace])
  if (snapshot.status === 'error' || roster.status === 'error') {
    const retry = () => {
      if (snapshot.status === 'error') void resource.reload()
      if (roster.status === 'error') void participants.reload()
    }
    return <TeamFeedback locale={locale} retry={retry} />
  }
  if (!snapshot.data || !candidates) return <TeamFeedback locale={locale} />
  const team = teams.byId.get(teamId) ?? teams.first
  return (
    <>
      {refreshFailed && (
        <p role="alert" className="text-sm text-text-secondary">
          {copy.refreshFailed}
        </p>
      )}
      {teams.options.length > 1 && (
        <SelectField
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
        key={team?.id ?? 'solo'}
        {...props}
        projectModels={projectModels}
        groups={snapshot.data}
        participants={workspaceParticipants}
        candidates={candidates}
        team={team}
        refreshGroups={resource.reload}
        refreshCatalog={refreshCatalog}
        leaderId={leaderId}
        apply={saved => {
          if (!resource.hasSubscribers()) return
          resource.update(
            current =>
              current &&
              (team
                ? current.map(group => (group.id === saved.id ? saved : group))
                : [...current, saved])
          )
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
  agent,
  api,
  host,
  workspace,
  locale,
  team,
  groups,
  participants,
  candidates,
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
  projectModels?: Omit<import('./AgentMemberModel').MemberModelContext, 'saved'>
  groups: CollaborationGroup[]
  participants?: ReturnType<typeof createTeamParticipants>
  candidates: ReturnType<typeof teamCandidates>
  apply(group: CollaborationGroup): void
  refreshCatalog(): Promise<void>
  refreshGroups(): Promise<void>
  leaderId?: string
}) {
  const theme = useCollaborationPortalTheme()
  const copy = agentTeamMessages[locale]
  const leaderKey = 'agent:' + leaderId
  const mayManage = !workspace || canManageWorkspaceTeams(workspace)
  const leader = candidates.get(leaderKey)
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
  const roles = useMemo(() => teamRoles(team, candidates, copy.unknown), [team, candidates, copy])
  const [selected, select] = useState<string | undefined>(
    startAdding && leader && !team && mayManage ? 'new' : undefined
  )
  const [advanced, showAdvanced] = useState<'create' | 'edit'>()
  const [pending, setPending] = useState(false)
  const adding = selected === 'new'
  const role = selected ? roles.get(selected) : roles.values().next().value
  const editable = mayManage && !team?.personal_team_managed && !team?.binding_required
  const canEdit = editable && Boolean(leader)
  const target = workspace ? api.workspaces! : api.projects
  const save = async (next: CollaborationGroupStage | null) => {
    if (!leader || !canEdit || pending) return
    const roster = reviseTeamRoles(team, leader, roles, role, next)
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
            name: firstTeamName(name, groups),
            leader,
            coordinationMode: 'manager',
            ...roster,
          })
      select(next?.id)
      apply(saved)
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
        candidates={candidates}
        pending={pending}
        onSelect={select}
      />
      <section className={styles.sheet} data-testid="agent-team-inspector">
        {adding || role ? (
          <AgentTeamRoleEditor
            key={role ? `${role.id}:${team?.version}` : 'new'}
            modelContext={modelContext}
            role={role}
            candidates={candidates}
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
                    onClick={() => showAdvanced('edit')}
                  >
                    {copy.more}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="agent-team-create"
                  onClick={() => showAdvanced('create')}
                >
                  {copy.addTeam}
                </Button>
              </div>
            )}
          </>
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
              groups={groups}
              participantSource={participants}
              teamLeader={agent}
              locale={locale}
              groupId={advanced === 'edit' ? team?.id : undefined}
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
