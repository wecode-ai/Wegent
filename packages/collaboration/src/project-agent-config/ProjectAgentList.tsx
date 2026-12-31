// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { agentTeamMessages } from '../platform/agentTeamMessages'
import { ProjectRunCells } from './ProjectRunCells'
import { Bot, CornerDownRight, Sparkles } from 'lucide-react'
import { projectAgentTree } from './projectAgentTree'
import { useCallback, useMemo, useState, useContext, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createPortal } from 'react-dom'
import { AgentAvatar } from '../agent-form/AgentAvatar'
import { Button } from '../markdown/Button'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { createAgentSearch, searchCandidates, useAgentSearch } from '../platform/agentSearch'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { ListPagination } from '../controls/ListPagination'
import { useExecutionEnvironmentList } from '../execution-environment/useExecutionEnvironmentList'
import type { CollaborationGroup } from '../types'
import type { CollaborationTranslate } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { ProjectAgentPageContext, type ProjectAgentGroups } from '../platform/ProjectAgentPages'
import { AgentProfileLayout } from '../platform/AgentMarketCard'
import { agentMarketMessages, marketPermissions } from '../platform/agentMarketModel'
import market from '../platform/AgentMarket.module.css'
import { listIssueAgents } from '../platform/issueParticipantDirectory'
import { usePanelData, PanelFeedback } from '../platform/usePanelData'
import { canCopyProjectAgent, type ProjectAgentConfigurationRecord as Agent } from './model'
import type { ProjectAgentConfigurationHost } from './types'
import type { createProjectAgentConfigurationState } from './projectAgentConfigurationState'
import { projectAgentRunDetails, indexDeviceNames } from './projectAgentRunDetails'
import styles from './ProjectAgentConfiguration.module.css'
import { Tooltip } from '../controls/Tooltip'

function executorLabel(executorType: Agent['executorType'], translate: CollaborationTranslate) {
  switch (executorType) {
    case 'codex':
      return translate('todo.codex_agent', 'Codex')
    case 'claude_code':
      return 'Claude Code'
    case 'acp':
      return 'ACP'
    case 'external':
      return translate('todo.external_agent', '外部智能体')
    case null:
      return translate('todo.agent_executor_from_definition', '执行器由智能体定义')
  }
}

interface Props {
  header: React.ReactNode
  leader: React.ReactNode
  leaderId?: string | null
  groups?: ProjectAgentGroups
  localRoster?: CollaborationGroup[]
  agentRevision: number
  api: SharedWorkspaceApi
  projectId: string
  local: boolean
  canAssign: boolean
  scope: 'workspace' | 'project'
  canManage: boolean
  host?: ProjectAgentConfigurationHost
  resource: ReturnType<typeof createProjectAgentConfigurationState>
  agents: readonly Agent[]
  query: string
  archivingId: string | null
  translate: CollaborationTranslate
}

function statusReason(agent: Agent, translate: CollaborationTranslate) {
  if (agent.status === 'archived') return translate('todo.agent_disabled', '已停用')
  if (agent.canUse) return ''
  if (!agent.unavailableReason)
    return translate('todo.agent_permission_readonly', '只读账号无法执行')
  const revoked = translate('todo.agent_authorization_revoked', '资源授权已失效')
  if (agent.unavailableReason === 'resource_sharing_required')
    return (
      revoked +
      ' · ' +
      translate('todo.agent_resource_sharing_required', '需要资源所有者共享到分组')
    )
  if (agent.unavailableReason === 'private_binding_requires_explicit_share')
    return (
      revoked +
      ' · ' +
      translate('todo.agent_private_share_required', '原私有绑定需要明确共享后启用')
    )
  return revoked
}

function needsAuthorization(agent: Agent) {
  return !agent.canUse && agent.unavailableReason === 'resource_authorization_revoked'
}

function managementActions(
  agent: Agent,
  { canManage, host, resource, scope, translate, archivingId, local }: Props,
  onStatusChange: (agent: Agent, activate: boolean) => void,
  reviewAgent: () => void
) {
  const actions: ActionMenuItem[] = []
  const archived = agent.status === 'archived'
  const editable =
    agent.definitionSource === 'project'
      ? agent.executorType !== 'external' && host?.renderProjectAgentEditor
      : host?.renderAgentEditor && agent.wegentTeamId !== null
  const edit =
    canManage && agent.canEdit && editable ? () => resource.editAgent(agent.id) : undefined
  if (canManage) {
    if (edit)
      actions.push({
        testId: 'project-agent-edit-' + agent.id,
        label: translate('todo.edit_project_agent', '编辑'),
        onSelect: edit,
      })
    if (scope === 'project' && edit && !archived && host?.reviewWorkingMethods)
      actions.push({
        testId: 'project-agent-working-methods-' + agent.id,
        label: translate('todo.project_adjust_methods', '用 AI 调整工作方式'),
        onSelect: reviewAgent,
      })
    if (
      scope === 'project' &&
      (archived || (needsAuthorization(agent) && agent.canEdit && resource.canCreate()))
    )
      actions.push({
        testId: 'project-agent-reactivate-' + agent.id,
        label: local
          ? translate('todo.project_agent_enable', '启用')
          : archived
            ? translate('todo.agent_reactivate_share', '授权并重新启用')
            : translate('todo.project_agent_reauthorize', '重新授权'),
        onSelect: () => onStatusChange(agent, true),
      })
    if (agent.deletable && !archived)
      actions.push({
        testId: 'project-agent-archive-' + agent.id,
        label:
          archivingId === agent.id
            ? translate('common.saving', '处理中…')
            : scope === 'workspace'
              ? translate('todo.remove_workspace_agent', '移出分组')
              : translate('todo.archive_project_agent', '停用'),
        onSelect: () => onStatusChange(agent, false),
      })
    if (scope === 'project' && agent.deletable)
      actions.push({
        testId: 'project-agent-delete-' + agent.id,
        label:
          agent.definitionSource === 'shared_agent'
            ? translate('todo.project_remove_binding', '移出项目')
            : translate('todo.delete_project_agent', '删除'),
        danger: true,
        onSelect: () => resource.requestRemoval(agent),
      })
  }
  return { actions, edit }
}

function DutyText({ text, testId }: { text: string; testId: string }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <Button
      type="button"
      variant="unstyled"
      className={styles.dutyText}
      data-testid={testId}
      aria-expanded={expanded}
      title={text}
      onClick={() => setExpanded(current => !current)}
    >
      {text}
    </Button>
  )
}

function AgentSummary({
  agent,
  compact,
  parent,
  isLeader,
  translate,
}: {
  agent: Agent
  compact: boolean
  isLeader: boolean
  parent?: Agent
  translate: CollaborationTranslate
}) {
  const mcpCount = Object.keys(agent.mcpServers).length
  return (
    <>
      {compact ? (
        <Bot className={styles.agentIcon} aria-hidden="true" />
      ) : (
        <AgentAvatar name={agent.displayName} />
      )}
      <span className="block min-w-0 text-left">
        <span className={styles.agentName}>{agent.displayName}</span>
        <span className={styles.metadata}>
          {isLeader && translate('todo.project_leader_agent', '项目负责人')}
          {parent &&
            translate('todo.project_assists_agent', '{{name}}的协作成员', {
              name: parent.displayName,
            })}
          {(!compact || (!parent && !isLeader) || agent.capabilityDescription) && (
            <>
              {(parent || isLeader) && ' · '}
              {!compact && <>{executorLabel(agent.executorType, translate)} · </>}
              {agent.capabilityDescription ||
                (agent.definitionSource === 'shared_agent'
                  ? translate('todo.shared_agent', '共享智能体')
                  : translate('todo.project_owned_agent', '项目智能体'))}
            </>
          )}
          {agent.definitionSource === 'project' &&
            agent.executorType !== 'external' &&
            (agent.additionalSkills.length > 0 || mcpCount > 0) && (
              <span data-testid={'project-agent-capabilities-' + agent.id}>
                {' '}
                · {agent.additionalSkills.length}{' '}
                {translate('todo.project_agent_skills', 'Skill · 项目空间 MCP')}
                {mcpCount ? ' + ' + mcpCount + ' MCP' : ''}
              </span>
            )}
        </span>
      </span>
    </>
  )
}

const pageSize = 50

function useRosterResources({
  agents,
  agentRevision,
  api,
  scope,
  projectId,
  canAssign,
  groups,
  host,
  localRoster,
}: Props) {
  const platform = useContext(ProjectAgentPageContext)
  const pages = scope === 'project' ? platform : null
  const userId = pages?.host.currentUser?.id
  const directoryApi = pages?.api
  const sources = useMemo(
    () => ({
      devices: agents.some(a => a.executionPolicy?.environment_id || a.executionDeviceId),
      delegatable: agents.some(a => a.status === 'active' && a.canUse && a.wegentTeamId !== null),
    }),
    [agents]
  )
  const deviceList = useExecutionEnvironmentList(
    api,
    'project',
    projectId,
    !!pages && sources.devices
  )
  const offline = agentTeamMessages[pages?.locale ?? 'zh-CN'].offlineDevice
  const deviceNames = useMemo(
    () => indexDeviceNames(deviceList.items ?? null, offline),
    [deviceList.items, offline]
  )
  // Membership grants and personal delegation rights have independent lifetimes.
  const loadDirectory = useMemo(
    () =>
      userId && sources.delegatable && directoryApi?.resources && canAssign
        ? async () => {
            const entries = await listIssueAgents(directoryApi, projectId)
            return new Map(entries.map(agent => [agent.team_id, agent]))
          }
        : undefined,
    [directoryApi, userId, projectId, canAssign, sources.delegatable, agentRevision]
  )
  const directory = usePanelData(loadDirectory, !!pages)
  const subscribeMethods = host?.subscribeWorkingMethods
  const subscribeRoster = useCallback(
    (listener: () => void) =>
      groups?.subscribeRoster(listener, localRoster, subscribeMethods) ?? subscribeIdleResource(),
    [groups, localRoster, subscribeMethods]
  )
  const roster = useSyncExternalStore(
    subscribeRoster,
    groups?.getRosterSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return { pages, deviceNames, deviceList, directory, roster }
}

export function ProjectAgentList(props: Props) {
  const { scope, projectId, agents, translate, query, archivingId } = props
  const { pages, directory, deviceNames, deviceList, roster } = useRosterResources(props)
  const groups = roster.data?.groups ?? props.localRoster
  const tree = useMemo(
    () =>
      groups?.length || props.leaderId
        ? projectAgentTree(agents, groups ?? [], props.leaderId)
        : undefined,
    [agents, groups, props.leaderId]
  )
  const review =
    scope === 'project' && props.canManage ? props.host?.reviewWorkingMethods : undefined
  const showDuties = !!(pages && review && tree?.duties.size)
  const source = groups?.length === 1 && showDuties ? groups[0].template_source : undefined
  const ordered = tree?.order ?? agents
  const copy = agentMarketMessages[pages?.locale ?? 'zh-CN']
  const [editingBinding, setEditingBinding] = useState<{
    id: string
    version: number
  }>()
  const bindingCopy = agentTeamMessages[pages?.locale ?? translate.locale ?? 'zh-CN']
  const [profile, setProfile] = useState<string>()
  const [cursor, setCursor] = useState({ query: '', index: 0 })
  const filter = query.trim().toLocaleLowerCase()
  const [pending, setPending] = useState<{
    agent: Agent
    activate: boolean
    resource: Props['resource']
  }>()
  const requestStatus = (agent: Agent, activate: boolean) => {
    if (pages) setPending({ agent, activate, resource: props.resource })
    else void props.resource.archiveAgent(agent, activate)
  }
  const catalog = !directory.loading && !directory.error ? directory.data : undefined
  const runDetails = useMemo(
    () => (agent: Agent) => {
      const details = projectAgentRunDetails({ agent, deviceNames, translate })
      const offer =
        agent.status === 'active' && agent.canUse && agent.wegentTeamId != null
          ? catalog?.get(agent.wegentTeamId)
          : undefined
      if (!offer || props.local || agent.executorType === 'external') return { ...details, offer }
      const select = translate('todo.project_run_choose', '委托时选择')
      return {
        offer,
        device:
          offer.hasFixedDevice &&
          !agent.executionPolicy?.environment_id &&
          agent.executionPolicy?.mode !== 'project_pool'
            ? copy.projectDevice
            : agent.executionPolicy || agent.executionDeviceId
              ? details.device
              : select,
        model:
          offer.hasFixedModel && !agent.modelPolicy?.model
            ? copy.projectModel
            : agent.modelPolicy || agent.model
              ? details.model
              : select,
      }
    },
    [catalog, deviceNames, translate, props.local, copy]
  )
  const fields = useMemo(
    () => (agent: Agent) => {
      const { device, model } = runDetails(agent)
      return [agent.name, agent.displayName, agent.capabilityDescription, device, model]
    },
    [runDetails]
  )
  const index = useMemo(() => createAgentSearch(ordered, fields), [ordered, fields])
  const search = useAgentSearch(index, filter)
  const rows = useMemo(() => {
    if (!filter) return ordered
    if (!search.data) return []
    return searchCandidates(search.data, filter).filter(agent =>
      fields(agent).some(field => field.toLocaleLowerCase().includes(filter))
    )
  }, [ordered, fields, filter, search.data])
  const pagesCount = Math.ceil(rows.length / pageSize)
  const page = Math.min(cursor.query === filter ? cursor.index : 0, Math.max(0, pagesCount - 1))
  const labelDevice = translate('todo.project_roster_device', '运行设备')
  const labelModel = translate('todo.project_run_model', '模型')
  const labelStatus = translate('todo.project_roster_status', '项目状态')
  if (!agents.length)
    return (
      <p className={styles.empty} data-testid="project-agent-list-empty">
        {scope === 'workspace'
          ? translate('todo.no_workspace_agents', '当前分组还没有智能体。')
          : translate('todo.no_project_agents', '当前项目还没有智能体。')}
      </p>
    )

  function preview(agents: readonly Agent[]) {
    return agents.slice(0, 3).flatMap(agent => {
      const entry = tree?.duties.get(agent.id)?.[0]
      if (!entry) return []
      const group = props.groups?.getSavedTeam(entry.group) ?? entry.group
      const member = entry.index < 0 ? group.leader : group.members[entry.index]
      return [{ name: agent.displayName, responsibility: member.responsibility }]
    })
  }

  function renderRow(agent: Agent) {
    const { id, displayName, wegentTeamId } = agent
    const reason = statusReason(agent, translate)
    const { device, model, offer } = runDetails(agent)
    const delegate = props.canAssign && pages?.host.delegateIssue
    const onDelegate =
      delegate &&
      wegentTeamId != null &&
      Number.isSafeInteger(wegentTeamId) &&
      wegentTeamId > 0 &&
      offer &&
      marketPermissions(offer, pages?.host.currentUser?.id).delegate
        ? () => delegate({ kind: 'agent', id: wegentTeamId }, projectId)
        : undefined
    const status =
      reason ||
      (onDelegate
        ? translate('todo.project_can_delegate', '可委托')
        : translate('todo.project_agent_joined', '已加入'))
    const { actions, edit } = managementActions(agent, props, requestStatus, () =>
      review?.({ id, name: displayName }, preview([agent]))
    )
    const duties = showDuties ? tree?.duties.get(id) : undefined
    const adjust = edit && agent.status !== 'archived' ? review : undefined
    const canBind =
      pages &&
      (agent.definitionSource === 'shared_agent' || agent.executorType !== null) &&
      props.canManage &&
      !props.local &&
      scope === 'project' &&
      agent.executorType !== 'external' &&
      (agent.definitionSource === 'project'
        ? agent.canEdit
        : agent.createdByUserId != null && agent.createdByUserId === pages?.host.currentUser?.id) &&
      agent.status === 'active' &&
      agent.canUse &&
      props.host?.listTemplateAgentEnvironments
    if (canBind && agent.definitionSource === 'shared_agent')
      actions.push({
        testId: 'project-agent-binding-' + id,
        label: bindingCopy.binding,
        onSelect: () => setEditingBinding({ id, version: agent.version }),
      })
    const menu: ActionMenuItem[] = [
      {
        testId: 'project-agent-details-' + id,
        label: copy.details,
        onSelect: () => setProfile(id),
      },
    ]
    const copyToAssistant = props.host?.copyToAssistant
    if (scope === 'project' && copyToAssistant && canCopyProjectAgent(agent)) {
      const item = {
        testId: 'project-agent-copy-assistant-' + id,
        label: translate('todo.copy_to_assistant', '复制为我的助理'),
        onSelect: () => copyToAssistant({ projectId, id }),
      }
      if (pages) menu.push(item)
      else actions.push(item)
    }
    if (onDelegate)
      menu.push({
        testId: 'project-agent-delegate-' + id,
        label: translate('todo.project_delegate_issue', '委托事项'),
        onSelect: onDelegate,
      })
    const { parent, depth, isCollaborator } = tree?.position.get(id) ?? {
      depth: 0,
    }
    const busy = archivingId === id
    const summary = (
      <AgentSummary
        isLeader={id === props.leaderId}
        agent={agent}
        parent={isCollaborator ? parent : undefined}
        compact={!!pages}
        translate={translate}
      />
    )
    return (
      <div
        key={id}
        className={pages ? styles.agent : styles.simpleRow}
        data-testid={'project-agent-row-' + id}
        data-depth={depth}
        data-leader-id={parent?.id}
      >
        {pages ? (
          <>
            <div
              className={styles.profile}
              style={{ paddingInlineStart: parent ? Math.min(depth - 1, 3) * 12 + 22 : 0 }}
            >
              <Button
                type="button"
                variant="unstyled"
                className={styles.identity}
                data-testid={'project-agent-profile-' + id}
                onClick={() => setProfile(id)}
              >
                {parent && <CornerDownRight aria-hidden="true" className={styles.branch} />}
                {summary}
              </Button>
              {showDuties && duties && (
                <div className={styles.methods} data-testid={'project-methods-' + id}>
                  {duties?.map(({ group, index }) => {
                    const saved = props.groups?.getSavedTeam(group) ?? group
                    const member = index < 0 ? saved.leader : saved.members[index]
                    const duty = member.responsibility
                    const original = saved.template_source?.responsibilities[member.id]
                    const changed = typeof original === 'string' && original !== duty
                    const empty = translate('todo.project_methods_empty', '未指定职责')
                    return (
                      <div key={group.id}>
                        {!source && (saved.template_source || duties.length > 1) && (
                          <div className="text-xs text-text-secondary">
                            {saved.template_source
                              ? translate('todo.project_methods_source', '来自「{{name}}」模板', {
                                  name: saved.template_source.name,
                                })
                              : saved.name}
                          </div>
                        )}
                        <div className={styles.dutyLine}>
                          <DutyText
                            text={duty || empty}
                            testId={'project-duty-' + id + '-' + group.id}
                          />
                          {adjust && (
                            <Button
                              variant="unstyled"
                              type="button"
                              data-testid={'project-method-adjust-' + id + '-' + group.id}
                              className="shrink-0 text-xs text-primary hover:underline"
                              onClick={() =>
                                adjust({ id, name: displayName, groupId: group.id }, [
                                  { name: displayName, responsibility: duty },
                                ])
                              }
                            >
                              {translate('todo.project_methods_adjust', '调整')}
                            </Button>
                          )}
                        </div>
                        {changed && (
                          <div className={styles.original}>
                            <span className="mr-2 text-primary">
                              {translate('todo.project_methods_changed', '已调整')}
                            </span>
                            {translate('todo.project_methods_original', '模板原文')} ·{' '}
                            {original || empty}
                          </div>
                        )}
                      </div>
                    )
                  }) ?? '—'}
                </div>
              )}
            </div>
            {canBind && props.host ? (
              <ProjectRunCells
                key={agent.version}
                agent={agent}
                projectId={projectId}
                copy={bindingCopy}
                host={props.host}
                devices={deviceList}
                legacyDevice={
                  agent.executionDeviceId ? deviceNames.get(agent.executionDeviceId)?.id : undefined
                }
                device={device}
                model={model}
                offeredDevice={offer?.hasFixedDevice}
                offeredModel={offer?.hasFixedModel}
                combined={editingBinding?.id === id && editingBinding.version === agent.version}
                closeCombined={() => setEditingBinding(undefined)}
                save={value => props.resource.saveBinding(agent, value)}
              />
            ) : (
              <>
                <Tooltip label={device ?? ''} onlyWhenTruncated="not-full">
                  <span className={styles.device}>
                    <span className="sr-only">{labelDevice} </span>
                    {device}
                  </span>
                </Tooltip>
                <Tooltip label={model ?? ''} onlyWhenTruncated="not-full">
                  <span className={styles.model}>
                    <span className="sr-only">{labelModel} </span>
                    {model}
                  </span>
                </Tooltip>
              </>
            )}
          </>
        ) : (
          <div className={styles.identity}>{summary}</div>
        )}
        {(pages || reason) && (
          <Tooltip label={status ?? ''} onlyWhenTruncated="not-full">
            <span
              className={styles.status}
              data-state={reason ? 'inactive' : onDelegate ? 'ready' : 'joined'}
              data-testid={
                reason ? 'project-agent-unavailable-' + id : 'project-agent-status-' + id
              }
            >
              {status}
            </span>
          </Tooltip>
        )}
        {pages ? (
          <ActionMenu
            placement="bottom-end"
            density="compact"
            testId={'project-agent-actions-' + id}
            disabled={busy}
            ariaLabel={translate('common.more', '更多') + ' · ' + displayName}
            items={menu.concat(actions)}
          />
        ) : (
          <div className={styles.agentActions}>
            {actions.map(action => (
              <Button
                key={action.testId}
                type="button"
                variant="ghost"
                size="sm"
                data-testid={action.testId}
                disabled={busy}
                onClick={action.onSelect}
              >
                {action.label}
              </Button>
            ))}
          </div>
        )}
        {pages?.target &&
          profile === id &&
          createPortal(
            <div className={market.page}>
              <AgentProfileLayout
                agentKey={id}
                name={displayName}
                avatar={<AgentAvatar name={displayName} />}
                byline={executorLabel(agent.executorType, translate)}
                description={agent.capabilityDescription}
                backLabel={translate('todo.invite_back_members', '返回项目成员')}
                onBack={() => setProfile(undefined)}
                info={copy.info}
                actions={
                  <div className={styles.agentActions}>
                    {edit && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid={'project-agent-profile-edit-' + id}
                        onClick={() => {
                          setProfile(undefined)
                          edit()
                        }}
                      >
                        {translate('todo.edit_project_agent', '编辑')}
                      </Button>
                    )}
                    {onDelegate && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        data-testid={'project-agent-profile-delegate-' + id}
                        onClick={onDelegate}
                      >
                        {translate('todo.project_delegate_issue', '委托事项')}
                      </Button>
                    )}
                  </div>
                }
              >
                <div>
                  <dt>{labelStatus}</dt>
                  <dd>{status}</dd>
                </div>
                <div>
                  <dt>{labelDevice}</dt>
                  <dd>{device}</dd>
                </div>
                <div>
                  <dt>{labelModel}</dt>
                  <dd>{model}</dd>
                </div>
                {!props.local && agent.definitionSource === 'shared_agent' && (
                  <div>
                    <dt>{copy.configuration}</dt>
                    <dd>{copy.projectScope}</dd>
                  </div>
                )}
                {!reason && !onDelegate && delegate && !directory.loading && !directory.error && (
                  <div>
                    <dt>{copy.permissions}</dt>
                    <dd>
                      {translate(
                        'todo.project_agent_joined_hint',
                        '加入项目不会自动授予个人委托权限。'
                      )}
                    </dd>
                  </div>
                )}
              </AgentProfileLayout>
            </div>,
            pages.target
          )}
      </div>
    )
  }
  return (
    <div className={styles.list} data-testid="project-agent-list">
      {(props.leader || review) && (
        <div className={styles.settingsLine}>
          {props.leader}
          {review && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                <h3 className="text-sm font-medium">
                  {translate('todo.project_methods', '工作方式')}
                </h3>
                {source && (
                  <span className="text-xs text-text-secondary">
                    {translate('todo.project_methods_source', '来自「{{name}}」模板', {
                      name: source.name,
                    })}
                  </span>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={styles.adjust}
                data-testid="project-working-methods"
                onClick={() => review(undefined, preview(ordered))}
              >
                <Sparkles aria-hidden="true" className="size-4" />
                {translate('todo.project_review_methods', '和 AI 一起调整')}
              </Button>
            </div>
          )}
        </div>
      )}
      {props.header}
      {pending && pending.resource === props.resource && props.canManage && (
        <ConfirmationDialog
          title={
            pending.activate
              ? translate('todo.project_agent_enable_title', '授权智能体在项目中运行？')
              : translate('todo.project_agent_disable_title', '停用项目智能体？')
          }
          subject={pending.agent.displayName}
          description={
            pending.activate
              ? props.local
                ? translate(
                    'todo.project_agent_enable_local',
                    '启用后可在这个本地项目中使用该智能体。'
                  )
                : translate(
                    'todo.project_agent_enable_hint',
                    '将为项目所属空间恢复运行授权。个人委托权限仍按智能体的共享设置判断。'
                  )
              : translate(
                  'todo.project_agent_disable_hint',
                  '新事项将无法再选择此智能体。使用它的自动处理规则可能无法执行。'
                )
          }
          labels={{
            cancel: translate('common.cancel', '取消'),
            confirm: pending.activate
              ? props.local
                ? translate('todo.project_agent_enable', '启用')
                : translate('todo.agent_reactivate_share', '授权并重新启用')
              : translate('todo.archive_project_agent', '停用'),
            pending: translate('common.saving', '处理中…'),
            failed: translate('todo.update_project_agent_failed', '更新项目智能体失败'),
          }}
          testIdPrefix="project-agent-change-status"
          onClose={() => setPending(undefined)}
          onConfirm={() => pending.resource.archiveAgent(pending.agent, pending.activate)}
        />
      )}
      {roster.status === 'error' && props.groups && (
        <PanelFeedback
          state={{
            error: roster.error,
            loading: false,
            refresh: props.groups.reload,
          }}
          translate={translate}
          testId="project-agent-roster"
          errorMessage={translate('todo.load_collaboration_data_failed', '加载协作数据失败')}
        />
      )}
      {directory.error != null && (
        <PanelFeedback
          state={directory}
          translate={translate}
          testId="project-agent-permissions"
          errorMessage={translate('todo.project_delegate_load_failed', '暂时无法确认委托权限。')}
        />
      )}
      {pages && (
        <div className={styles.columns} aria-hidden="true">
          <span>
            {translate('todo.project_roster_agent', '智能体名称')}
            {showDuties && ' / ' + translate('todo.project_methods_current', '当前做法')}
          </span>
          <span>{labelDevice}</span>
          <span>{labelModel}</span>
          <span>{labelStatus}</span>
        </div>
      )}
      {rows.slice(page * pageSize, (page + 1) * pageSize).map(renderRow)}
      {!rows.length && (
        <p className={styles.empty} role="status">
          {!search.data && !search.error
            ? translate('common.loading', '加载中…')
            : search.error != null
              ? translate('todo.load_collaboration_data_failed', '加载协作数据失败')
              : copy.noSearchMatch}
        </p>
      )}
      <ListPagination
        page={page}
        pages={pagesCount}
        testId="project-agent"
        navigation={{
          previous: translate('todo.invite_previous', '上一页'),
          next: translate('todo.invite_next', '下一页'),
        }}
        openPage={index => setCursor({ query: filter, index })}
      />
    </div>
  )
}
