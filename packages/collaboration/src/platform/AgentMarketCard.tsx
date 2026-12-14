// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  ArrowLeft,
  BookOpen,
  Bot,
  FilePenLine,
  FolderPlus,
  Layers,
  Monitor,
  PanelsTopLeft,
  Search,
  Settings,
  SquareTerminal,
  Trash2,
} from 'lucide-react'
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

const categoryIcons = new Map([
  ['product', PanelsTopLeft],
  ['dev', SquareTerminal],
  ['content', FilePenLine],
  ['research', Search],
  ['office', BookOpen],
])

export function MarketAvatar({ item }: Pick<AgentProps, 'item'>) {
  const Icon = categoryIcons.get(item.category) ?? Bot
  return (
    <span className={styles.avatar} data-category={item.category} aria-hidden="true">
      <Icon />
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

function AgentActions(props: AgentProps & { profile?: boolean }) {
  const {
    item: { agent, permissions, name },
    profile,
    copy,
    actions,
    scope,
  } = props
  const invite = permissions.invite ? actions.onInviteAgent : undefined
  const delegate = permissions.delegate ? actions.onDelegateAgent : undefined
  const testId = profile ? 'collaboration-agent-profile' : 'collaboration-agents'
  const manage = permissions.manage && (profile || scope === 'mine') && (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-testid={`${testId}-manage-${agent.id}`}
      onClick={() => actions.onManage(agent)}
    >
      {copy.manage}
    </Button>
  )
  return (
    <div className={styles.actions}>
      {profile && manage}
      {invite && (profile || scope !== 'mine') && (
        <Button
          type="button"
          variant={profile ? 'outline' : 'ghost'}
          size="sm"
          className={profile ? undefined : styles.invite}
          data-testid={`${testId}-invite-${agent.id}`}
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
          variant={profile ? 'primary' : 'outline'}
          size="sm"
          data-testid={`${testId}-delegate-${agent.id}`}
          aria-label={`${profile ? copy.delegateOnce : copy.delegate} · ${name}`}
          showTooltip={false}
          onClick={() => delegate(agent)}
        >
          {profile ? copy.delegateOnce : copy.delegate}
        </Button>
      )}
      {!profile && manage}
    </div>
  )
}

function ManagementActions({
  item,
  actions,
  messages,
  profile,
  scope,
}: AgentProps & { profile?: boolean }) {
  const { agent, permissions } = item
  if (!permissions.manage) return null
  const testId = profile ? 'collaboration-agent-profile' : 'collaboration-agents'
  return (
    <div className={styles.management}>
      {!profile && scope !== 'mine' && (
        <Button
          type="button"
          variant="unstyled"
          className="collaboration-resource-settings-button"
          aria-label={messages.resourceSettings}
          title={messages.resourceSettings}
          data-testid={`collaboration-agents-settings-${agent.id}`}
          onClick={() => actions.onManage(agent)}
        >
          <Settings aria-hidden="true" />
        </Button>
      )}
      {permissions.bind && (
        <Button
          type="button"
          variant={profile ? 'ghost' : 'unstyled'}
          size="sm"
          className={profile ? undefined : 'collaboration-resource-settings-button'}
          data-testid={`${testId}-bind-${agent.id}`}
          aria-label={messages.addToSpace}
          showTooltip={!profile}
          onClick={() => actions.onBind(agent.id)}
        >
          <FolderPlus aria-hidden="true" />
          {profile && messages.addToSpace}
        </Button>
      )}
      {permissions.remove && (
        <Button
          type="button"
          variant={profile ? 'destructive-ghost' : 'unstyled'}
          size="sm"
          className={
            profile
              ? undefined
              : 'collaboration-resource-settings-button collaboration-resource-delete-button'
          }
          data-testid={`${testId}-delete-${agent.id}`}
          aria-label={messages.deleteAgent}
          showTooltip={!profile}
          onClick={() => actions.onDelete(agent.id)}
        >
          <Trash2 aria-hidden="true" />
          {profile && messages.deleteAgent}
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
        onClick={onOpen}
      >
        <MarketAvatar item={item} />
        <span className={styles.summary}>
          <strong>{name}</strong>
          <span className={styles.description}>{item.description || copy.noDescription}</span>
          <span className={styles.attribution}>
            <span>
              {version}
              {attribution(props)}
              {extra && ` · ${extra}`}
            </span>
            <MarketStatus {...props} />
          </span>
          <ResourceFlags {...props} />
        </span>
      </Button>
      <div className={styles.cardActions}>
        <AgentActions {...props} />
        <ManagementActions {...props} />
      </div>
    </article>
  )
}

export function AgentProfile(props: AgentProps & { onBack(): void }) {
  const { item, scope, copy, messages, onBack } = props
  const { agent, name, workspaces, permissions } = item
  const back = useRef<HTMLButtonElement>(null)
  useFocusRequest(back, agent.id, { restoreFocus: true, preventScroll: true })
  const access =
    permissions.delegate && props.actions.onDelegateAgent
      ? copy.canManage
      : permissions.manage
        ? ''
        : copy.readOnly
  return (
    <div className={styles.profile} data-testid="collaboration-agent-profile">
      <header className={styles.header}>
        <Button
          ref={back}
          type="button"
          variant="ghost"
          size="sm"
          data-testid="collaboration-agent-profile-back"
          onClick={onBack}
        >
          <ArrowLeft aria-hidden="true" />
          {copy.tabs[scope]}
        </Button>
      </header>
      <section className={styles.profileBody}>
        <div className={styles.identity}>
          <MarketAvatar item={item} />
          <div className={styles.name}>
            <h1>
              {name}
              {agent.version != null && <span>V{agent.version}</span>}
            </h1>
            <p>
              {attribution(props)} ·{' '}
              {agent.location === 'local' ? messages.localSource : messages.cloudSource}
            </p>
          </div>
          <AgentActions {...props} profile />
        </div>
        <p className={styles.about}>{item.description || copy.noDescription}</p>
        <div className={styles.details}>
          {item.categoryName}
          <MarketStatus {...props} />
        </div>
        <ResourceFlags {...props} />
        {agent.hasFixedDevice && !agent.hasFixedModel && <p>{copy.modelHint}</p>}
        {workspaces.length > 0 && (
          <section className={styles.teams}>
            <h2>{messages.usedBySpaces}</h2>
            {workspaces.map(group => (
              <p key={group}>{group}</p>
            ))}
          </section>
        )}
        {access && <p className={styles.access}>{access}</p>}
        <ManagementActions {...props} profile />
      </section>
    </div>
  )
}
