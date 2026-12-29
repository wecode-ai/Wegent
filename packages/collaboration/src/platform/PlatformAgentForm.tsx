// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementListView } from './AgreementCenter'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AgentStudioContext,
  type AgentStudio,
  type StudioTab,
} from '../agent-form/AgentManagementPage'
import type { CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import type { AgentGrantChange, SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { agentOwnerOptions } from './agentOwnerOptions'
import type { CollaborationOwnedAgent, CollaborationWorkspace } from '../types'
import type { AccessDraft } from './agentAccessDraft'
import { AgentAccessPanel, createGrantResource } from './AgentAccessPanel'
import { AgentTeamPanel } from './AgentTeamPanel'
import { ConfirmDialog } from './ConfirmDialog'
import { MaintainedAgentForm } from './MaintainedAgentForm'
import { agentAccessMessages } from './agentAccessMessages'
import { AgentInstancePanel } from './AgentInstancePanel'
import { agentMarketMessages, marketPermissions } from './agentMarketModel'
import type { AgentProject } from './ProjectAgentPages'
import { platformMessages, type PlatformMessages } from './platformMessages'
import type { CollaborationPlatformHostAdapter } from './types'

export type RootAgentForm = {
  namespace: string
  ownerLabel: string
  invitedProject?: { id: string; name: string }
} & ({ mode: 'create'; agent?: never } | { mode: 'edit'; agent: CollaborationOwnedAgent })

export function createRootAgent(labels: PlatformMessages): RootAgentForm {
  return {
    mode: 'create',
    namespace: 'default',
    ownerLabel: labels.cloudPersonal,
  }
}

export function editRootAgent(
  agent: CollaborationOwnedAgent,
  host: CollaborationPlatformHostAdapter
): RootAgentForm {
  return {
    mode: 'edit',
    namespace: agent.owner_type === 'user' ? 'default' : agent.owner_id,
    ownerLabel:
      agent.owner_type === 'user'
        ? agent.owner_name
        : (host.workspaceOwnerOptions?.find(option => option.namespace === agent.owner_id)?.label ??
          agent.owner_name),
    agent,
  }
}

interface Props {
  form: RootAgentForm
  api: SharedWorkspaceApi
  host: CollaborationPlatformHostAdapter
  locale: CollaborationLocale
  workspaces: CollaborationWorkspace[]
  onClose(): void
  onSaved(): Promise<void>
  onRefresh(): Promise<void>
  onEdit(agent: CollaborationOwnedAgent): void
  project?: AgentProject
  onInvite?(agent: CollaborationOwnedAgent): void
  isCurrent(): boolean
}

const messages = {
  'zh-CN': {
    me: '我',
    groups: '已关联分组',
    invite: '邀请到项目',
    version: '当前版本',
    saveFirst: '保存智能体后即可邀请到项目。',
    noGroups: '暂未关联分组',
    partial: '智能体已创建，共享权限未保存。',
    pendingProject: '智能体已创建，共享权限未保存。重试成功后将自动加入项目。',
    discard: '放弃更改',
    leave: '权限变更尚未保存，确定放弃吗？',
  },
  en: {
    me: 'Me',
    groups: 'Linked workspaces',
    invite: 'Invite to project',
    version: 'Current version',
    saveFirst: 'Save your agent to invite it to a project.',
    noGroups: 'No linked workspaces',
    partial: 'The agent was created but the access changes could not be saved.',
    pendingProject: 'Agent created. Retry saving access to finish inviting it to the project.',
    discard: 'Discard',
    leave: 'Discard unsaved access changes?',
  },
}

function LocalAgentAccess({ host, locale }: Props) {
  const zh = locale === 'zh-CN'
  const cloud = host.cloudAccess
  return (
    <section className="space-y-3 py-4" data-testid="agent-studio-local-access">
      <h3 className="font-medium">{zh ? '仅自己可用' : 'Only you'}</h3>
      <p className="text-sm text-text-secondary">
        {zh
          ? '本地智能体保存在这台设备上。如需分享给个人或组，请在云端创建智能体。'
          : 'Local agents stay on this device. Create a cloud agent to share it with people or groups.'}
      </p>
      {cloud && !cloud.authenticated && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="agent-studio-sign-in"
          onClick={() => cloud.requestLogin()}
        >
          {zh ? '登录 Wegent' : 'Sign in to Wegent'}
        </Button>
      )}
    </section>
  )
}

function AgentProjects({ form: { agent }, locale, host, workspaces, onInvite }: Props) {
  const [revision, refreshJoined] = useState(0)
  const copy = messages[locale]
  if (!agent) return <p className="py-4 text-sm text-text-secondary">{copy.saveFirst}</p>
  const ids = new Set(agent.workspaceIds)
  const groups = workspaces.filter(space => ids.has(space.id))
  return (
    <section className="space-y-4 py-4" data-testid="agent-studio-projects">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{locale === 'zh-CN' ? '项目管理' : 'Projects'}</h3>
        {onInvite && marketPermissions(agent, host.currentUser?.id).invite && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="agent-studio-invite"
            onClick={() => onInvite(agent)}
          >
            {copy.invite}
          </Button>
        )}
      </div>
      {agent.team_id &&
      agent.location !== 'local' &&
      agent.owner_type === 'user' &&
      agent.owner_id === String(host.currentUser?.id) ? (
        <>
          <AgreementListView
            onAccepted={() => refreshJoined(v => v + 1)}
            view="team"
            team={agent.team_id}
          />
          <AgreementListView key={revision} view="joined" team={agent.team_id} />
        </>
      ) : null}
      <h3 className="font-medium">{copy.groups}</h3>
      {groups.length ? (
        <ul className="divide-y divide-border">
          {groups.map(group => (
            <li className="py-3" key={group.id}>
              {group.name}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-text-secondary">{copy.noGroups}</p>
      )}
      {agent.version != null && (
        <p>
          {copy.version} · {agent.version}
        </p>
      )}
    </section>
  )
}

export function PlatformAgentForm(props: Props) {
  const { form, host, api, workspaces, locale, onSaved, onClose, onRefresh, onEdit, isCurrent } =
    props
  const { project } = props
  const { agent } = form
  const [tab, select] = useState<StudioTab>(form.invitedProject ? 'access' : 'basics')
  const [dirtyPolicy, setDirtyPolicy] = useState(false)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [dirtyAccess, setDirtyAccess] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [projectAgentId, setProjectAgentId] = useState(project?.editor?.id)
  const [adding, setAdding] = useState(false)
  const [savingAccess, setSavingAccess] = useState(false)
  const [pending, setPending] = useState<AgentGrantChange[]>([])
  const [draftMaintainers, setDraftMaintainers] = useState<AccessDraft['Maintainer']['entries']>()
  const [scopeRevision, setScopeRevision] = useState(0)
  const staged = useRef<((revision: number) => AgentGrantChange[]) | null>(null)
  const configuration = host.projectAgentConfiguration
  const user = host.currentUser
  const access = api.resources?.agentAccess
  const teamId = agent?.team_id
  const local = project?.local ?? agent?.location === 'local'
  const permissions = agent && marketPermissions(agent, user?.id)
  // Only Wegent groups can own an agent. The host may finish loading them after the form opens.
  const ownerOptions = useMemo(
    () => agentOwnerOptions(platformMessages[locale], host.workspaceOwnerOptions),
    [locale, host.workspaceOwnerOptions]
  )
  const creating = form.mode === 'create' && !projectAgentId
  // A storage destination such as "Personal resource" is not an access principal.
  const ownerName = creating || local ? user?.name.trim() || messages[locale].me : form.ownerLabel
  const shared = permissions?.shared
  const canGrant =
    Boolean(configuration) &&
    permissions?.manage !== false &&
    !shared &&
    !project?.editor &&
    !local &&
    access &&
    user &&
    (!agent || (agent.owner_type === 'user' && agent.owner_id === String(user.id)))
  const ownerId = user?.id
  // Only the owner can read grants. Share one bounded page with the access tab.
  const grants = useMemo(
    () =>
      canGrant && access && ownerId && teamId
        ? createGrantResource(access, ownerId, teamId)
        : undefined,
    [canGrant, access, ownerId, teamId]
  )
  const current = useSyncExternalStore(
    grants?.subscribe ?? subscribeIdleResource,
    grants?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const maintainers = creating ? draftMaintainers : current.data?.Maintainer.entries
  const first = maintainers?.slice(0, 1)[0]
  const more =
    grants && (!current.data || current.data.Maintainer.cursor)
      ? ' …'
      : maintainers && maintainers.size > 1
        ? ' +' + (maintainers.size - 1)
        : ''
  const summary = first ? (locale === 'zh-CN' ? '、' : ', ') + first.display_name : ''
  if ((!configuration && !project?.editor) || (permissions && !permissions.manage)) return null
  const close = () => {
    if (savingAccess || savingPolicy) return
    if (dirtyAccess || dirtyPolicy) setDiscard(true)
    else onClose()
  }

  async function created({ name, teamId }: { name: string; teamId: number }) {
    if (!isCurrent()) return
    const changes = staged.current?.(scopeRevision) ?? []
    let accessFailed = false
    let nextTab = tab
    if (access && teamId && changes.length) {
      try {
        await access.change(teamId, changes)
        if (!isCurrent()) return
        staged.current = null
        setDirtyAccess(false)
      } catch {
        if (!isCurrent()) return
        setPending(changes)
        setDirtyAccess(true)
        accessFailed = true
        nextTab = 'access'
      }
    }
    if (!isCurrent()) return
    // Complete access before binding. A failed binding replaces this page with the picker.
    if (project?.bind && !accessFailed) {
      const id = await project.bind({ name, teamId })
      if (!id || !isCurrent()) return
      setProjectAgentId(id)
    }
    if (!isCurrent()) return
    if (nextTab === 'basics') return onSaved()
    setAdding(nextTab === 'team')
    select(nextTab)
    onEdit({
      id: String(teamId),
      name,
      team_id: teamId,
      owner_type: 'user',
      owner_id: String(user?.id ?? ''),
      owner_name: ownerName,
      location: 'cloud',
      execution_environment_ids: [],
      status: 'unchecked',
    })
    if (!project) await onRefresh()
  }
  async function retryAccess() {
    if (!access || !teamId || savingAccess) return
    setSavingAccess(true)
    try {
      await access.change(teamId, pending)
      if (!isCurrent()) return
      staged.current = null
      setPending([])
      setDirtyAccess(false)
    } catch {
      host.notify?.(agentAccessMessages[locale].failedAccess, 'error')
      return
    } finally {
      setSavingAccess(false)
    }
    if (
      project?.bind &&
      agent &&
      isCurrent() &&
      (await project.bind({ name: agent.name, teamId })) &&
      isCurrent()
    ) {
      await onSaved()
    }
  }
  const studio: AgentStudio = {
    locale,
    tab,
    select,
    creating,
    projectName: project?.name,
    backLabel: project?.editor?.backLabel,
    dirtyAccess: dirtyAccess || dirtyPolicy,
    savingAccess: savingAccess || savingPolicy,
    ownerType: agent?.owner_type,
    maintainer: project?.editor ? project.name : ownerName + summary + more,
    instance:
      !creating && !project && !local && teamId && host.agentInstances && tab === 'basics' ? (
        <AgentInstancePanel
          key={teamId}
          team={teamId}
          api={host.agentInstances}
          copy={agentMarketMessages[locale].instance}
          manage
        />
      ) : null,
    delegate:
      permissions?.delegate && teamId && host.delegateIssue
        ? () => host.delegateIssue?.({ kind: 'agent', id: teamId })
        : undefined,
    team:
      shared || (project && !creating && !projectAgentId)
        ? undefined
        : (name, save) => (
            <AgentTeamPanel
              api={api}
              host={host}
              agent={agent}
              locale={locale}
              draftName={name}
              project={
                project && projectAgentId ? { ...project, agentId: projectAgentId } : undefined
              }
              startAdding={adding}
              onCreateAgent={save}
              onInvite={
                agent && permissions?.invite && props.onInvite
                  ? () => props.onInvite?.(agent)
                  : undefined
              }
              onEditBasics={() => select('basics')}
              workspaces={workspaces}
              onSaved={onRefresh}
            />
          ),
    projects:
      shared || project ? undefined : <>{tab === 'projects' && <AgentProjects {...props} />}</>,
    onNamespaceChange: () => setScopeRevision(value => value + 1),
    access:
      local && !creating && !project
        ? () => <LocalAgentAccess {...props} />
        : canGrant
          ? (busy, namespace) =>
              pending.length ? (
                <div className="flex items-center gap-3 py-4" role="alert">
                  {project ? messages[locale].pendingProject : messages[locale].partial}
                  <Button
                    type="button"
                    size="sm"
                    data-testid="agent-studio-retry-access"
                    disabled={savingAccess}
                    onClick={() => void retryAccess()}
                  >
                    {agentAccessMessages[locale].retry}
                  </Button>
                </div>
              ) : (
                <AgentAccessPanel
                  onPolicyDirty={setDirtyPolicy}
                  onPolicySaving={setSavingPolicy}
                  invitedProject={form.invitedProject}
                  grants={grants}
                  namespace={namespace}
                  revision={scopeRevision}
                  teamId={teamId}
                  ownerId={user.id}
                  ownerLabel={ownerName}
                  access={access}
                  members={api.members}
                  locale={locale}
                  savingAgent={busy}
                  onSavingChange={setSavingAccess}
                  onDirtyChange={setDirtyAccess}
                  onDraftChange={(getChanges, dirty, maintainers) => {
                    staged.current = dirty ? getChanges : null
                    setDirtyAccess(dirty)
                    setDraftMaintainers(maintainers)
                  }}
                />
              )
          : undefined,
  }
  const saved = async () => {
    if (!dirtyAccess && !dirtyPolicy) return onSaved()
    select('access')
    await onRefresh()
  }
  function renderForm() {
    if (project?.editor) return project.editor.content
    if (shared || (!local && !creating && !configuration?.renderAgentEditor))
      return access && teamId ? (
        <MaintainedAgentForm
          access={access}
          locale={locale}
          ownerLabel={form.ownerLabel}
          teamId={teamId}
          onClose={close}
          onSaved={saved}
        />
      ) : null
    if (local && creating) {
      return configuration?.renderLocalAgentCreator?.({
        projectId: project?.id,
        onCreated: async id => {
          if (!isCurrent()) return
          if (!id || tab !== 'team') return onSaved()
          await onRefresh()
          if (!isCurrent()) return
          setProjectAgentId(id)
          setAdding(true)
        },
        onClose: close,
      })
    }
    const resourceId = projectAgentId ?? agent?.id
    if (local && resourceId) {
      return configuration?.renderProjectAgentEditor?.({
        projectId: project?.id,
        resourceId,
        onClose: close,
        onSaved: saved,
      })
    }
    const base = {
      projectId: project?.id,
      namespace: form.namespace,
      workspaceName: form.ownerLabel,
      onClose: close,
    }
    if (creating)
      return configuration?.renderAgentCreator?.({
        ...base,
        ownerOptions,
        onCreated: created,
      })
    return teamId
      ? configuration?.renderAgentEditor?.({
          ...base,
          agent: { teamId },
          onSaved: saved,
        })
      : null
  }
  return (
    <AgentStudioContext.Provider value={studio}>
      {renderForm()}
      <ConfirmDialog
        open={discard}
        title={messages[locale].discard}
        description={messages[locale].leave}
        cancelLabel={agentAccessMessages[locale].cancel}
        confirmLabel={messages[locale].discard}
        confirmTestId="agent-access-discard"
        cancelTestId="agent-access-keep"
        destructive
        focusCancel
        onClose={() => setDiscard(false)}
        onConfirm={onClose}
      />
    </AgentStudioContext.Provider>
  )
}
