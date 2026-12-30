// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Bot, ChevronRight, Plus, UserRound } from 'lucide-react'
import { Button } from '../markdown/Button'
import type {
  CollaborationGroupMember,
  CollaborationGroupStage,
  CollaborationOwnedAgent,
} from '../types'
import type { AgentTeamCopy } from './agentTeamMessages'
import { participantKey } from './agentTeamRoles'
import styles from './AgentTeamPanel.module.css'

interface TeamTreeProps {
  copy: AgentTeamCopy
  name: string
  roles?: ReadonlyMap<string, CollaborationGroupStage>
  selected?: string
  candidates?: ReadonlyMap<string, CollaborationGroupMember>
  pending?: boolean
  onSelect?(roleId: string): void
  onAdd?(): void
}

export function TeamTree({
  copy,
  name,
  roles,
  selected,
  candidates,
  pending,
  onSelect,
  onAdd,
}: TeamTreeProps) {
  const lead = (
    <>
      <span className={styles.avatar}>
        <Bot aria-hidden="true" />
      </span>
      <span className={styles.identity}>
        <strong>{name}</strong>
        <small>{roles?.size ? copy.coordinates : copy.independent}</small>
      </span>
      <span className={styles.badge}>{copy.lead}</span>
    </>
  )
  return (
    <div className="min-w-0">
      <div className={styles.heading}>
        <h3>{copy.roles}</h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="agent-team-add-role"
          disabled={pending || !onAdd}
          onClick={onAdd}
        >
          <Plus aria-hidden="true" className="size-4" />
          {copy.add}
        </Button>
      </div>
      <p className={styles.hint}>{roles?.size ? copy.hint : copy.solo}</p>
      <div className={styles.tree}>
        {onSelect ? (
          <Button
            type="button"
            variant="unstyled"
            className={styles.node}
            data-testid="agent-team-lead"
            aria-pressed={!selected}
            disabled={pending}
            onClick={() => onSelect('lead')}
          >
            {lead}
            <ChevronRight aria-hidden="true" />
          </Button>
        ) : (
          <div className={styles.node} data-testid="agent-team-lead" data-selected="true">
            {lead}
          </div>
        )}
        {roles && onSelect && (
          <ul>
            {[...roles.values()].map(item => {
              const person = item.assignee
              const Icon = person?.kind === 'agent' ? Bot : UserRound
              const label =
                person &&
                (candidates?.get(participantKey(person))?.name || person.name || copy.unknown)
              return (
                <li key={item.id}>
                  <Button
                    type="button"
                    variant="unstyled"
                    className={styles.node}
                    data-testid={`agent-team-role-${item.id}`}
                    aria-pressed={item.id === selected}
                    disabled={pending}
                    onClick={() => onSelect(item.id)}
                  >
                    <span className={styles.avatar}>
                      <Icon aria-hidden="true" />
                    </span>
                    <span className={styles.identity}>
                      <strong>{item.name}</strong>
                      <small>{label ? copy.selected + label : copy.later}</small>
                    </span>
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

export function LeadSummary({
  copy,
  name,
  agent,
  hasRoles,
  onEditBasics,
}: {
  copy: AgentTeamCopy
  name: string
  agent?: CollaborationOwnedAgent
  hasRoles?: boolean
  onEditBasics?(): void
}) {
  return (
    <>
      <div className={styles.heading}>
        <span className={styles.avatar}>
          <Bot aria-hidden="true" />
        </span>
        <h3>{name}</h3>
        <span className={styles.badge}>{copy.lead}</span>
        {onEditBasics && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-team-edit-basics"
            onClick={onEditBasics}
          >
            {copy.editBasics}
          </Button>
        )}
      </div>
      {agent?.capabilityDescription && <p>{agent.capabilityDescription}</p>}
      <p className={styles.hint}>{hasRoles ? copy.leadHint : copy.soloHint}</p>
    </>
  )
}
