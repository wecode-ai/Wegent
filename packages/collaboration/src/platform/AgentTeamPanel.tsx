// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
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
  draftName?: string
  startAdding?: boolean
  onEditBasics?(): void
  onCreateAgent?(): void
  api: SharedWorkspaceApi
  host: CollaborationPlatformHostAdapter
  workspaces: CollaborationWorkspace[]
  locale: CollaborationLocale
  onSaved(): Promise<void>
}

type ExistingTeamProps = TeamProps & { agent: CollaborationOwnedAgent; startAdding: boolean }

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
  const { agent, onEditBasics, onCreateAgent } = props
  const [startAdding, setStartAdding] = useState(props.startAdding ?? false)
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
      onAdd={() => {
        if (!onCreateAgent) return onEditBasics?.()
        setStartAdding(true)
        onCreateAgent()
      }}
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
        <TeamTree copy={copy} name={name} onAdd={onAdd} />
        <section className={styles.sheet} data-testid="agent-team-inspector">
          <LeadSummary copy={copy} name={name} agent={agent} onEditBasics={onEditBasics} />
          <p className={styles.hint}>{agent ? copy.noWorkspace : copy.createHint}</p>
        </section>
      </div>
    </div>
  )
}

function ExistingTeam(props: ExistingTeamProps) {
  const { agent, api, workspaces, host, locale } = props
  const copy = agentTeamMessages[locale]
  const location = agent.location ?? 'cloud'
  const leaderId = collaborationGroupAgentId(agent)
  const canManage = marketPermissions(agent, host.currentUser?.id).manage
  const spaces = useMemo(() => {
    const eligible = workspaces.filter(space => space.location === location)
    return {
      byId: new Map(eligible.map(space => [space.id, space])),
      options: eligible.map(space => ({ value: space.id, label: space.name })),
    }
  }, [workspaces, location])
  const [selectedId, select] = useState('')
  // A single cloud directory read locates the lead's workspaces. Only the
  // selected workspace needs a full roster, assignments and version for writes.
  const findTeams = useCallback(async () => {
    const entries = await api.resources!.listIssueGroups!()
    return entries.filter(item => item.leader.kind === 'agent' && item.leader.id === leaderId)
  }, [api, leaderId])
  const directory = usePanelData(
    findTeams,
    canManage &&
      !!api.workspaces &&
      location === 'cloud' &&
      !!api.resources?.listIssueGroups &&
      spaces.byId.size > 1
  )
  const preferred = useMemo(
    () =>
      directory.data?.find(entry => spaces.byId.has(entry.workspace_id))?.workspace_id ??
      (agent.owner_type === 'workspace' ? spaces.byId.get(agent.owner_id)?.id : undefined) ??
      agent.workspaceIds?.find(id => spaces.byId.has(id)) ??
      spaces.options[0]?.value,
    [directory.data, agent.owner_type, agent.owner_id, agent.workspaceIds, spaces]
  )
  if (!canManage) return <p className="py-4 text-sm text-text-secondary">{copy.readOnly}</p>
  if (directory.error) return <TeamFeedback locale={locale} retry={directory.refresh} />
  if (directory.loading) return <TeamFeedback locale={locale} />
  const workspace = spaces.byId.get(selectedId) ?? spaces.byId.get(preferred)
  if (!workspace || !api.workspaces) return <EmptyTeam {...props} />
  return (
    <div className={styles.panel} data-testid="agent-team-panel">
      {spaces.options.length > 1 && (
        <SelectField
          testId="agent-team-workspace"
          accessibleLabel={copy.workspace}
          value={workspace.id}
          options={spaces.options}
          onChange={select}
          density="compact"
          className="mb-3 max-w-xs"
        />
      )}
      <WorkspaceTeam key={workspace.id} {...props} workspace={workspace} />
    </div>
  )
}

type WorkspaceTeamProps = ExistingTeamProps & { workspace: CollaborationWorkspace }

function WorkspaceTeam(props: WorkspaceTeamProps) {
  const { workspace, agent, api, locale } = props
  const copy = agentTeamMessages[locale]
  const leaderId = collaborationGroupAgentId(agent)
  const resource = useMemo(
    () =>
      createAsyncResource(workspace.id, () =>
        api.workspaces!.listCollaborationGroups(workspace.id)
      ),
    [api, workspace.id]
  )
  const userId = props.host.currentUser?.id
  const participants = useMemo(
    () => createTeamParticipants(api, workspace.id, userId),
    [api, workspace.id, userId]
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const roster = useSyncExternalStore(participants.subscribe, participants.getSnapshot)
  const candidates = useMemo(() => roster.data && teamCandidates(roster.data), [roster.data])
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
          group.owner_type === 'workspace' &&
          group.workspace_id === workspace.id &&
          group.leader.kind === 'agent' &&
          group.leader.id === leaderId
      ) ?? []
    return {
      first: managed[0],
      byId: new Map(managed.map(team => [team.id, team])),
      options: managed.map(team => ({ value: team.id, label: team.name })),
    }
  }, [snapshot.data, leaderId, workspace.id])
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
        groups={snapshot.data}
        participants={participants}
        candidates={candidates}
        team={team}
        refreshGroups={resource.reload}
        refreshCatalog={refreshCatalog}
        onBound={async () => {
          if (!resource.hasSubscribers()) return
          await Promise.all([resource.reload(), participants.reload()])
          await refreshCatalog()
        }}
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
        }}
      />
    </>
  )
}

function TeamDetails({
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
  onBound,
  startAdding,
  onEditBasics,
}: WorkspaceTeamProps & {
  team?: CollaborationGroup
  groups: CollaborationGroup[]
  participants: ReturnType<typeof createTeamParticipants>
  candidates: ReturnType<typeof teamCandidates>
  apply(group: CollaborationGroup): void
  refreshCatalog(): Promise<void>
  refreshGroups(): Promise<void>
  onBound(): Promise<void>
}) {
  const theme = useCollaborationPortalTheme()
  const copy = agentTeamMessages[locale]
  const leaderKey = 'agent:' + collaborationGroupAgentId(agent)
  const leader = candidates.get(leaderKey)
  const roles = useMemo(() => teamRoles(team, candidates, copy.unknown), [team, candidates, copy])
  const [selected, select] = useState<string | undefined>(
    startAdding && leader && !team && canManageWorkspaceTeams(workspace) ? 'new' : undefined
  )
  const [advanced, showAdvanced] = useState<'create' | 'edit'>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const adding = selected === 'new'
  const role = selected ? roles.get(selected) : roles.values().next().value
  const editable =
    canManageWorkspaceTeams(workspace) && !team?.personal_team_managed && !team?.binding_required
  const canEdit = editable && Boolean(leader)
  const canBind = editable && !leader && marketPermissions(agent, host.currentUser?.id).bind
  const bind = async () => {
    if (!canBind || !agent.team_id || pending) return
    setPending(true)
    setFailed(false)
    try {
      await api.workspaces!.addAgent(workspace.id, { teamId: agent.team_id })
      await onBound()
      if (startAdding && !team) select('new')
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }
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
      const saved = team
        ? await api.workspaces!.updateCollaborationGroup(workspace.id, team.id, {
            version: team.version,
            ...roster,
          })
        : await api.workspaces!.createCollaborationGroup(workspace.id, {
            name: firstTeamName(agent.name || copy.unnamed, groups),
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
        name={agent.name}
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
              name={agent.name}
              agent={agent}
              hasRoles={roles.size > 0}
              onEditBasics={onEditBasics}
            />
            {canEdit && (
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
          <>
            <p className={styles.hint}>{copy.access}</p>
            {canBind && (
              <>
                <p className={styles.hint}>
                  {copy.grant.replace('{{name}}', () => workspace.name)}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="agent-team-bind"
                  disabled={pending}
                  onClick={bind}
                >
                  {copy.bind}
                </Button>
              </>
            )}
            {failed && (
              <p role="alert" className="text-destructive">
                {copy.failed}
              </p>
            )}
          </>
        ) : null}
      </section>
      {advanced &&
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
