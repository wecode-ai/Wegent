// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ActionMenu } from '../controls/ActionMenu'
import { canRequestAgreement } from '../project-agent-config/agentInvitation'
import { AgentInstancePanel } from './AgentInstancePanel'
import { AgentAvatar } from '../agent-form/AgentAvatar'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import section from './CollaborationSection.module.css'
import { Bot, Layers, Monitor, Trash2 } from 'lucide-react'
import { agentEditorMessages } from '../agent-form/agentEditorMessages'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { SharedMcpConnections, AgentMcpConnections } from '../agent-form/AgentMcpConnection'
import { useContext, useRef, type ReactNode } from 'react'
import { useFocusRequest } from '../dom-events'
import { Button } from '../markdown/Button'
import type { CollaborationOwnedAgent } from '../types'
import type { MarketCopy, MarketEntry } from './agentMarketModel'
import type { PlatformMessages } from './platformMessages'
import type { ResourceScope } from './resourceCatalogModel'
import styles from './AgentMarket.module.css'
import { Tooltip } from '../controls/Tooltip'

export interface MarketActions {
  copyToAssistant?: import('../project-agent-config/types').ProjectAgentConfigurationHost['copyToAssistant']
  agentInstances?: import('./agentInstance').AgentInstances
  onDelegateAgent?(agent: CollaborationOwnedAgent, instanceId?: string): void
  onInviteAgent?(agent: CollaborationOwnedAgent): void
  onManage(agent: CollaborationOwnedAgent): void
  onDelete(id: string): void
}

interface AgentProps {
  item: MarketEntry
  scope: ResourceScope
  copy: MarketCopy
  messages: PlatformMessages
  actions: MarketActions
}

function MarketAvatar({ item }: Pick<AgentProps, 'item'>) {
  return <AgentAvatar name={item.name} ownerType={item.agent.owner_type} />
}

function ResourceFlags({ item: { agent }, copy }: Pick<AgentProps, 'item' | 'copy'>) {
  if (!agent.hasFixedDevice && !agent.hasFixedModel) return null
  return (
    <span className={styles.flags}>
      {agent.hasFixedDevice && (
        <span>
          <Monitor aria-hidden="true" />
          {copy.device}
        </span>
      )}
      {agent.hasFixedModel && (
        <span>
          <Layers aria-hidden="true" />
          {copy.model}
        </span>
      )}
    </span>
  )
}

function MarketStatus({ item: { agent }, messages }: Pick<AgentProps, 'item' | 'messages'>) {
  const labels = {
    available: [messages.available, messages.agentAvailableHint],
    unavailable: [messages.unavailable, messages.agentUnavailableHint],
    unchecked: [messages.selectable, messages.agentUncheckedHint],
  }
  const [label, hint] = labels[agent.status]
  return (
    <Tooltip label={hint ?? ''} onlyWhenTruncated="not-full">
      <span className="collaboration-resource-row-status" data-tone={agent.status}>
        {label}
      </span>
    </Tooltip>
  )
}

function ProfileActions({ item: { agent, permissions, name }, copy, actions }: AgentProps) {
  const invite =
    permissions.invite || canRequestAgreement(agent) ? actions.onInviteAgent : undefined
  const delegate = permissions.delegate ? actions.onDelegateAgent : undefined
  return (
    <div className={styles.actions}>
      {permissions.manage && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid={`collaboration-agent-profile-manage-${agent.id}`}
          onClick={() => actions.onManage(agent)}
        >
          {copy.manage}
        </Button>
      )}
      {invite && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={`collaboration-agent-profile-invite-${agent.id}`}
          aria-label={`${copy.invite} · ${name}`}
          showTooltip={false}
          onClick={() => invite(agent)}
        >
          {copy.invite}
        </Button>
      )}
      {delegate && (
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid={`collaboration-agent-profile-delegate-${agent.id}`}
          aria-label={`${copy.delegateOnce} · ${name}`}
          showTooltip={false}
          onClick={() => delegate(agent)}
        >
          {copy.delegateOnce}
        </Button>
      )}
    </div>
  )
}

function ManagementActions({ item, actions, messages }: AgentProps) {
  const { agent, permissions } = item
  if (!permissions.remove) return null
  return (
    <div className={styles.management}>
      <Button
        type="button"
        variant="destructive-ghost"
        size="sm"
        data-testid={`collaboration-agents-delete-${agent.id}`}
        onClick={() => actions.onDelete(agent.id)}
      >
        <Trash2 aria-hidden="true" />
        {messages.deleteAgent}
      </Button>
    </div>
  )
}

function attribution({ item, scope, copy, messages }: AgentProps) {
  if (item.agent.location === 'local') return messages.localStorage
  const personal = item.agent.owner_type === 'user'
  const owner = personal ? item.owner : item.agent.createdByUserName
  if (!owner) return item.owner || (personal ? messages.personalOwner : messages.currentWorkspace)
  const template = scope === 'shared' ? copy.sharedBy : copy.createdBy
  return template.replace('{{name}}', () => owner)
}

export function AgentMarketCard(props: AgentProps & { showCategory: boolean; onOpen(): void }) {
  const { item, copy, scope, onOpen, showCategory } = props
  const { agent, name, categoryName, permissions } = item
  const extra = [
    scope !== 'shared' && permissions.shared && copy.sharedWithMe,
    showCategory && categoryName,
  ]
    .filter(Boolean)
    .join(' · ')
  const manage = scope === 'mine' && permissions.manage
  const source = permissions.assistantSource
  const action = manage ? copy.manage : copy.details
  const version = scope === 'mine' && agent.version != null ? `V${agent.version} · ` : ''
  return (
    <article
      className={styles.card}
      data-source={agent.location ?? 'cloud'}
      data-testid={`collaboration-agents-row-${agent.id}`}
    >
      <Button
        type="button"
        variant="unstyled"
        className={styles.preview}
        data-testid={`collaboration-agents-profile-${agent.id}`}
        onClick={manage ? () => props.actions.onManage(agent) : onOpen}
        aria-label={action + ' · ' + name}
        showTooltip={false}
      >
        <MarketAvatar item={item} />
        <span className={styles.summary}>
          <span className={styles.headline}>
            <Tooltip label={name} onlyWhenTruncated>
              <strong>{name}</strong>
            </Tooltip>
            {scope === 'all' && agent.completedTasks30d != null && (
              <span className={styles.activity}>
                {copy.completed.replace('{{count}}', String(agent.completedTasks30d))}
              </span>
            )}
          </span>
          {item.description && (
            <Tooltip label={item.description} onlyWhenTruncated>
              <span className={styles.description}>{item.description}</span>
            </Tooltip>
          )}
          <span className={styles.attribution}>
            <span>
              {version}
              {attribution(props)}
              {extra && ` · ${extra}`}
            </span>
            <ResourceFlags item={item} copy={copy} />
          </span>
        </span>
        <span
          className={styles.cardAction}
          aria-hidden="true"
          data-testid={manage ? `collaboration-agents-manage-${agent.id}` : undefined}
        >
          {action}
        </span>
      </Button>
      {manage && source && props.actions.copyToAssistant ? (
        <ActionMenu
          placement="bottom-end"
          density="compact"
          testId={'market-agent-more-' + agent.id}
          ariaLabel={copy.more + ' · ' + name}
          items={[
            {
              testId: 'market-agent-copy-assistant-' + agent.id,
              label: copy.copyAssistant,
              onSelect: () => props.actions.copyToAssistant?.(source),
            },
          ]}
        />
      ) : null}
    </article>
  )
}

export function AgentProfileLayout({
  agentKey,
  name,
  byline,
  description,
  avatar,
  actions,
  backLabel,
  parentTitle,
  info,
  children,
  footer,
  onBack,
}: {
  agentKey: string
  name: string
  byline: ReactNode
  description?: string
  avatar: ReactNode
  actions: ReactNode
  backLabel: string
  parentTitle?: string
  info: string
  children: ReactNode
  footer?: ReactNode
  onBack(): void
}) {
  const back = useRef<HTMLButtonElement>(null)
  useFocusRequest(back, agentKey, { restoreFocus: true, preventScroll: true })
  return (
    <div className={styles.profile} data-testid="collaboration-agent-profile">
      <CollaborationSectionHeader
        icon={Bot}
        title={name}
        parent={{
          label: parentTitle ?? backLabel,
          backLabel,
          icon: Bot,
          testId: 'collaboration-agent-profile-back',
          buttonRef: back,
          onBack,
        }}
      />
      <section className={styles.profileBody}>
        <div className={section.body}>
          <div className={styles.identity}>
            {avatar}
            <div className={styles.name}>
              <h1>{name}</h1>
              <p>{byline}</p>
            </div>
            {actions}
          </div>
          {description && <p className={styles.about}>{description}</p>}
          <h2>{info}</h2>
          <dl className={styles.details}>{children}</dl>
          {footer}
        </div>
      </section>
    </div>
  )
}

export function AgentProfile(
  props: AgentProps & { locale: keyof typeof agentEditorMessages; onBack(): void }
) {
  const connections = useContext(AgentMcpConnections)
  const { item, copy, messages, onBack } = props
  const { agent, name, workspaces, permissions } = item
  const access =
    permissions.delegate && props.actions.onDelegateAgent
      ? permissions.manage
        ? copy.canManage
        : copy.canDelegate
      : permissions.manage
        ? ''
        : copy.readOnly
  return (
    <AgentProfileLayout
      agentKey={agent.id}
      name={name}
      avatar={<MarketAvatar item={item} />}
      byline={
        <>
          {attribution(props)}
          {agent.location !== 'local' && ` · ${messages.cloudSource}`}
          {agent.version != null && ` · V${agent.version}`}
        </>
      }
      description={item.description}
      actions={<ProfileActions {...props} />}
      info={copy.info}
      parentTitle={messages.agents}
      backLabel={copy.backToAgents}
      onBack={onBack}
      footer={
        <>
          {permissions.delegate && agent.team_id && props.actions.agentInstances && (
            <AgentInstancePanel
              key={agent.team_id}
              team={agent.team_id}
              api={props.actions.agentInstances}
              copy={copy.instance}
              onContact={
                props.actions.onDelegateAgent
                  ? id => props.actions.onDelegateAgent?.(agent, id)
                  : undefined
              }
            />
          )}
          <ManagementActions {...props} />
        </>
      }
    >
      <div>
        <dt>{copy.category}</dt>
        <dd>{item.categoryName}</dd>
      </div>
      <div>
        <dt>{copy.status}</dt>
        <dd>
          <MarketStatus {...props} />
        </dd>
      </div>
      {access && (
        <div>
          <dt>{copy.permissions}</dt>
          <dd>{access}</dd>
        </div>
      )}
      {(agent.hasFixedDevice ||
        agent.hasFixedModel ||
        (permissions.shared && permissions.delegate)) && (
        <div>
          <dt>{permissions.shared ? copy.resourcesForYou : copy.configuration}</dt>
          <dd>
            <ResourceFlags {...props} />
            {!agent.hasFixedDevice && !agent.hasFixedModel ? (
              <p>{copy.definitionOnly}</p>
            ) : !agent.hasFixedDevice ? (
              <p>{copy.deviceHint}</p>
            ) : !agent.hasFixedModel ? (
              <p>{copy.modelHint}</p>
            ) : null}
            {permissions.shared && (agent.hasFixedDevice || agent.hasFixedModel) && (
              <p>{copy.personalOnly}</p>
            )}
          </dd>
        </div>
      )}
      {permissions.shared && permissions.delegate && connections && (
        <div>
          <dt>{copy.personalApps}</dt>
          <dd>
            <p>{copy.personalAppsHint}</p>
            {agent.connectorSlugs?.length ? (
              <CollapsibleRoot key={agent.id}>
                <CollapsibleTrigger data-testid="collaboration-agent-personal-apps">
                  {copy.manageApps}
                </CollapsibleTrigger>
                <CollapsiblePanel keepMounted={false} className="space-y-3">
                  <SharedMcpConnections
                    adapter={connections}
                    slugs={agent.connectorSlugs}
                    labels={agentEditorMessages[props.locale].mcp}
                  />
                </CollapsiblePanel>
              </CollapsibleRoot>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="collaboration-agent-personal-apps"
                onClick={connections.manage}
              >
                {copy.manageApps}
              </Button>
            )}
          </dd>
        </div>
      )}
      {workspaces.length > 0 && (
        <div>
          <dt>{messages.usedBySpaces}</dt>
          <dd>
            {workspaces.map((group, index) => (
              <div key={index}>{group}</div>
            ))}
          </dd>
        </div>
      )}
    </AgentProfileLayout>
  )
}
