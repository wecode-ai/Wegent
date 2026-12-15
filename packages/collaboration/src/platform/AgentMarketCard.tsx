// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { pluginNameInitial } from '@wegent/chat-core/plugin-reference'
import { ChevronLeft, ChevronRight, FolderPlus, Layers, Monitor, Trash2 } from 'lucide-react'
import { useRef } from 'react'
import { useFocusRequest } from '../dom-events'
import { Button } from '../markdown/Button'
import type { CollaborationOwnedAgent } from '../types'
import type { MarketCopy, MarketEntry } from './agentMarketModel'
import type { PlatformMessages } from './platformMessages'
import type { ResourceScope } from './resourceCatalogModel'
import styles from './AgentMarket.module.css'

export interface MarketActions {
  onDelegateAgent?(agent: CollaborationOwnedAgent): void
  onInviteAgent?(agent: CollaborationOwnedAgent): void
  onManage(agent: CollaborationOwnedAgent): void
  onDelete(id: string): void
  onBind(id: string): void
}

interface AgentProps {
  item: MarketEntry
  scope: ResourceScope
  copy: MarketCopy
  messages: PlatformMessages
  actions: MarketActions
}

export function MarketAvatar({ item }: Pick<AgentProps, 'item'>) {
  return (
    <span className={styles.avatar} data-owner={item.agent.owner_type} aria-hidden="true">
      {pluginNameInitial(item.name)}
    </span>
  )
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
    <span className="collaboration-resource-row-status" data-tone={agent.status} title={hint}>
      {label}
    </span>
  )
}

function ProfileActions({ item: { agent, permissions, name }, copy, actions }: AgentProps) {
  const invite = permissions.invite ? actions.onInviteAgent : undefined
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
  if (!permissions.bind && !permissions.remove) return null
  return (
    <div className={styles.management}>
      {permissions.bind && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`collaboration-agents-bind-${agent.id}`}
          onClick={() => actions.onBind(agent.id)}
        >
          <FolderPlus aria-hidden="true" />
          {messages.addToSpace}
        </Button>
      )}
      {permissions.remove && (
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
      )}
    </div>
  )
}

function attribution({ item, scope, copy, messages }: AgentProps) {
  const owner =
    item.owner ||
    (item.agent.owner_type === 'user' ? messages.personalOwner : messages.currentWorkspace)
  const template = scope === 'shared' ? copy.sharedBy : copy.maintainedBy
  return template.replace('{{name}}', () => owner)
}

export function AgentMarketCard(props: AgentProps & { showCategory: boolean; onOpen(): void }) {
  const { item, copy, scope, onOpen, showCategory } = props
  const { agent, name, categoryName, permissions } = item
  const extra = showCategory ? categoryName : permissions.shared ? copy.sharedWithMe : ''
  const manage = scope === 'mine' && permissions.manage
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
          <strong>{name}</strong>
          {item.description && <span className={styles.description}>{item.description}</span>}
          <span className={styles.attribution}>
            <span>
              {version}
              {attribution(props)}
              {extra && ` · ${extra}`}
            </span>
            <ResourceFlags item={item} copy={copy} />
          </span>
        </span>
        <ChevronRight
          className={styles.cardAction}
          aria-hidden="true"
          data-testid={manage ? `collaboration-agents-manage-${agent.id}` : undefined}
        />
      </Button>
    </article>
  )
}

export function AgentProfile(props: AgentProps & { onBack(): void }) {
  const { item, copy, messages, onBack } = props
  const { agent, name, workspaces, permissions } = item
  const back = useRef<HTMLButtonElement>(null)
  useFocusRequest(back, agent.id, { restoreFocus: true, preventScroll: true })
  const access =
    permissions.delegate && props.actions.onDelegateAgent
      ? permissions.manage
        ? copy.canManage
        : copy.canDelegate
      : permissions.manage
        ? ''
        : copy.readOnly
  return (
    <div className={styles.profile} data-testid="collaboration-agent-profile">
      <header className={styles.backBar}>
        <Button
          ref={back}
          type="button"
          variant="ghost"
          size="sm"
          data-testid="collaboration-agent-profile-back"
          onClick={onBack}
        >
          <ChevronLeft aria-hidden="true" />
          {copy.backToAgents}
        </Button>
      </header>
      <section className={styles.profileBody}>
        <div className={styles.identity}>
          <MarketAvatar item={item} />
          <div className={styles.name}>
            <h1>{name}</h1>
            <p>
              {attribution(props)} ·{' '}
              {agent.location === 'local' ? messages.localSource : messages.cloudSource}
              {agent.version != null && ` · V${agent.version}`}
            </p>
          </div>
          <ProfileActions {...props} />
        </div>
        {item.description && <p className={styles.about}>{item.description}</p>}
        <h2>{copy.info}</h2>
        <dl className={styles.details}>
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
          {(agent.hasFixedDevice || agent.hasFixedModel) && (
            <div>
              <dt>{copy.configuration}</dt>
              <dd>
                <ResourceFlags {...props} />
                {agent.hasFixedDevice && !agent.hasFixedModel && <p>{copy.modelHint}</p>}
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
        </dl>
        <ManagementActions {...props} />
      </section>
    </div>
  )
}
