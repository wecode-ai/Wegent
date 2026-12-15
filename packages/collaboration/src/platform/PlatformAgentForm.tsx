// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from 'react'
import {
  AgentStudioContext,
  type AgentStudio,
  type StudioTab,
} from '../agent-form/AgentManagementPage'
import type { CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import type { AgentGrantChange, SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationOwnedAgent, CollaborationWorkspace } from '../types'
import { AgentAccessPanel } from './AgentAccessPanel'
import { AgentTeamPanel } from './AgentTeamPanel'
import { ConfirmDialog } from './ConfirmDialog'
import { MaintainedAgentForm } from './MaintainedAgentForm'
import { agentAccessMessages } from './agentAccessMessages'
import { marketPermissions } from './agentMarketModel'
import type { PlatformMessages } from './platformMessages'
import type { ResourceSource } from './resourceCatalogModel'
import type { CollaborationPlatformHostAdapter } from './types'

export type RootAgentForm = {
  mode: 'create' | 'edit'
  source: ResourceSource
  namespace: string
  ownerLabel: string
  ownerOptions?: Array<{ namespace: string; label: string }>
  agent?: CollaborationOwnedAgent
}

export function createRootAgent(
  source: ResourceSource,
  labels: PlatformMessages,
  ownerOptions?: RootAgentForm['ownerOptions']
): RootAgentForm {
  return {
    mode: 'create',
    source,
    namespace: 'default',
    ownerLabel:
      source === 'local'
        ? labels.localWorkspaceResource
        : (ownerOptions?.find(owner => owner.namespace === 'default')?.label ??
          labels.personalOwner),
    ownerOptions,
  }
}

export function editRootAgent(
  agent: CollaborationOwnedAgent,
  host: CollaborationPlatformHostAdapter
): RootAgentForm {
  return {
    mode: 'edit',
    source: agent.location ?? 'cloud',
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
  onInvite(agent: CollaborationOwnedAgent): void
  isCurrent(): boolean
}

const messages = {
  'zh-CN': {
    groups: '已关联分组',
    invite: '邀请到项目',
    version: '当前版本',
    saveFirst: '保存智能体后即可邀请到项目。',
    noGroups: '暂未关联协作分组',
    partial: '智能体已创建，共享权限未保存。',
    discard: '放弃更改',
    leave: '权限变更尚未保存，确定放弃吗？',
  },
  en: {
    groups: 'Linked workspaces',
    invite: 'Invite to project',
    version: 'Current version',
    saveFirst: 'Save your agent to invite it to a project.',
    noGroups: 'No linked workspaces',
    partial: 'The agent was created but the access changes could not be saved.',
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
          ? '本地智能体保存在这台设备上。如需分享给个人或分组，请在云端创建智能体。'
          : 'Local agents stay on this device. Create a cloud agent to share it with people or workspaces.'}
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
  const copy = messages[locale]
  if (!agent) return <p className="py-4 text-sm text-text-secondary">{copy.saveFirst}</p>
  const ids = new Set(agent.workspaceIds)
  const groups = workspaces.filter(space => ids.has(space.id))
  return (
    <section className="space-y-4 py-4" data-testid="agent-studio-projects">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{copy.groups}</h3>
        {marketPermissions(agent, host.currentUser?.id).invite && (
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
  const { agent } = form
  const [tab, select] = useState<StudioTab>('basics')
  const [dirtyAccess, setDirtyAccess] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [adding, setAdding] = useState(false)
  const [savingAccess, setSavingAccess] = useState(false)
  const [pending, setPending] = useState<AgentGrantChange[]>([])
  const staged = useRef<(() => AgentGrantChange[]) | null>(null)
  const configuration = host.projectAgentConfiguration
  const user = host.currentUser
  const access = api.resources?.agentAccess
  const teamId = agent?.team_id
  const local = form.source === 'local'
  const permissions = agent && marketPermissions(agent, user?.id)
  const creating = form.mode === 'create'
  const shared = permissions?.shared
  if (!configuration || (permissions && !permissions.manage)) return null
  const close = () => {
    if (savingAccess) return
    if (dirtyAccess) setDiscard(true)
    else onClose()
  }

  async function created(id: string, name: string, teamId?: number) {
    if (!isCurrent()) return
    const changes = staged.current?.() ?? []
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
        nextTab = 'access'
      }
    }
    if (!isCurrent()) return
    if (nextTab === 'basics') return onSaved()
    setAdding(nextTab === 'team')
    select(nextTab)
    onEdit({
      id,
      name,
      team_id: teamId,
      owner_type: 'user',
      owner_id: String(user?.id ?? ''),
      owner_name: form.ownerLabel,
      location: form.source,
      execution_environment_ids: [],
      status: 'unchecked',
    })
    await onRefresh()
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
    } finally {
      setSavingAccess(false)
    }
  }
  const studio: AgentStudio = {
    locale,
    tab,
    select,
    creating,
    dirtyAccess,
    savingAccess,
    maintainer: form.ownerLabel,
    delegate:
      permissions?.delegate && teamId && host.delegateAgent
        ? () => host.delegateAgent?.(teamId)
        : undefined,
    team: shared
      ? undefined
      : (name, save) => (
          <AgentTeamPanel
            api={api}
            host={host}
            agent={agent}
            locale={locale}
            draftName={name}
            startAdding={adding}
            onCreateAgent={save}
            onEditBasics={() => select('basics')}
            workspaces={workspaces}
            onSaved={onRefresh}
          />
        ),
    projects: shared ? undefined : <AgentProjects {...props} />,
    access: local
      ? () => <LocalAgentAccess {...props} />
      : !shared &&
          access &&
          user &&
          (!agent || (agent.owner_type === 'user' && agent.owner_id === String(user.id)))
        ? busy =>
            pending.length ? (
              <div className="flex items-center gap-3 py-4" role="alert">
                {messages[locale].partial}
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
                teamId={teamId}
                ownerId={user.id}
                ownerLabel={user.name}
                access={access}
                members={api.members}
                workspaces={workspaces}
                locale={locale}
                savingAgent={busy}
                onSavingChange={setSavingAccess}
                onDirtyChange={setDirtyAccess}
                onDraftChange={(getChanges, dirty) => {
                  staged.current = dirty ? getChanges : null
                  setDirtyAccess(dirty)
                }}
              />
            )
        : undefined,
  }
  const saved = async () => {
    if (!dirtyAccess) return onSaved()
    select('access')
    await onRefresh()
  }
  function renderForm() {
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
    if (local) {
      return creating
        ? configuration?.renderLocalAgentCreator?.({
            onClose: close,
            onCreated: id => (id ? created(id, '') : onSaved()),
          })
        : configuration?.renderProjectAgentEditor?.({
            resourceId: agent!.id,
            onClose: close,
            onSaved: saved,
          })
    }
    const base = {
      namespace: form.namespace,
      workspaceName: form.ownerLabel,
      onClose: close,
    }
    if (creating)
      return configuration?.renderAgentCreator?.({
        ...base,
        ownerOptions: form.ownerOptions,
        onCreated: ({ name, teamId }) => created(String(teamId), name, teamId),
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
