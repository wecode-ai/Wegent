import { useMemo, useState } from 'react'
import { SearchableSelect, type SearchableSelectOption } from '../controls/SearchableSelect'
import { Textarea as ControlTextarea } from '../controls/Textarea'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { Bot, Copy, Plus, UserRound, X } from 'lucide-react'
import type { CollaborationGroup } from '../types'
import { CollaborationGroupRoster } from './CollaborationGroupRoster'
import { participantKey } from './agentTeamRoles'
import { groupCandidateIndex } from './groupCandidateIndex'

export type GroupCandidate = {
  value: string
  kind: 'human' | 'agent'
  id: string
  name: string
}

export type GroupAgentAction = {
  id: 'create' | 'copy'
  label: string
  description: string
  onSelect(): void
}

const copy = {
  'zh-CN': {
    leader: '负责人',
    makeLeader: '设为负责人',
    members: '协作成员',
    add: '添加成员',
    memberHint: '负责人接收任务并协调推进，可在成员行切换。',
    empty: '尚未添加其他成员',
    responsibility: '职责（选填）',
    responsibilityPlaceholder: '负责什么工作（可选）',
    search: '搜索成员或智能体',
    noResults: '没有匹配的成员或智能体',
    remove: '移除',
    human: '成员',
    agent: '智能体',
    agentActions: '添加智能体',
  },
  en: {
    leader: 'Leader',
    makeLeader: 'Make leader',
    members: 'Collaborators',
    add: 'Add members',
    memberHint: 'The leader receives work and coordinates progress. Change it from any member row.',
    empty: 'No additional members yet',
    responsibility: 'Responsibility (optional)',
    responsibilityPlaceholder: 'What will they own? (Optional)',
    search: 'Search people or agents',
    noResults: 'No matching people or agents',
    remove: 'Remove',
    human: 'Person',
    agent: 'Agent',
    agentActions: 'Add an agent',
  },
}

function ParticipantPicker({
  candidatesByKey,
  leader,
  selected,
  locale,
  onSelect,
  agentActions = [],
}: {
  candidatesByKey: ReturnType<typeof groupCandidateIndex>
  leader: string
  selected: string[]
  locale: keyof typeof copy
  onSelect(candidate: GroupCandidate, selected: boolean): void
  agentActions?: GroupAgentAction[]
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const options = useMemo(() => {
    const choices: SearchableSelectOption[] = []
    if (!open) return choices
    for (const { candidate, label } of candidatesByKey.values()) {
      if (candidate.value === leader) continue
      const Icon = candidate.kind === 'agent' ? Bot : UserRound
      choices.push({
        value: candidate.value,
        label,
        accessibleLabel: label,
        group: messages[candidate.kind],
        testId: `collaboration-group-create-member-${candidate.kind}-${candidate.id}`,
        icon: <Icon aria-hidden="true" className="h-4 w-4" />,
      })
    }
    return choices
  }, [candidatesByKey, leader, messages, open])
  const first = candidatesByKey.get(selected[0])
  return (
    <SearchableSelect
      multiple
      open={open}
      onOpenChange={setOpen}
      value={selected}
      triggerTitle={first && `${messages[first.candidate.kind]} · ${first.label}`}
      testId="collaboration-group-create-add-members"
      searchTestId="collaboration-group-members-search"
      accessibleLabel={messages.add}
      searchPlaceholder={messages.search}
      emptyLabel={messages.noResults}
      triggerContent={
        <>
          <Plus size={16} aria-hidden="true" />
          {messages.add}
        </>
      }
      options={options}
      onChange={next => {
        const removed = new Set(selected)
        for (const value of next) {
          if (removed.delete(value)) continue
          const entry = candidatesByKey.get(value)
          if (entry) onSelect(entry.candidate, true)
        }
        for (const value of removed) {
          const entry = candidatesByKey.get(value)
          if (entry) onSelect(entry.candidate, false)
        }
      }}
      actions={agentActions.map(action => ({
        label: action.label,
        icon:
          action.id === 'copy' ? (
            <Copy aria-hidden="true" className="h-4 w-4" />
          ) : (
            <Bot aria-hidden="true" className="h-4 w-4" />
          ),
        testId: `collaboration-group-agent-action-${action.id}`,
        onSelect: action.onSelect,
      }))}
    />
  )
}

export function GroupParticipantsEditor({
  candidates,
  leader,
  members,
  locale,
  compact = false,
  inline = false,
  readOnly = false,
  fixedLeader = false,
  agentLeadOnly = false,
  onLeaderChange,
  onMemberChange,
  onResponsibilityChange,
  agentActions,
}: {
  candidates: GroupCandidate[]
  leader: string
  members: CollaborationGroup['members']
  locale: keyof typeof copy
  compact?: boolean
  inline?: boolean
  readOnly?: boolean
  fixedLeader?: boolean
  agentLeadOnly?: boolean
  onLeaderChange(candidate: GroupCandidate): void
  onMemberChange(candidate: GroupCandidate, selected: boolean): void
  onResponsibilityChange(candidate: GroupCandidate, responsibility: string): void
  agentActions?: GroupAgentAction[]
}) {
  const messages = copy[locale]
  const candidatesByKey = groupCandidateIndex(candidates, locale)
  const selectedParticipants = useMemo(() => {
    const duties = new Map(members.map(member => [participantKey(member), member.responsibility]))
    if (leader) duties.set(leader, '')
    const rows = []
    for (const [key, responsibility] of duties) {
      const entry = candidatesByKey.get(key)
      if (!entry) continue
      const { candidate, label, order } = entry
      rows.push({
        candidate,
        kind: candidate.kind,
        id: candidate.id,
        name: label,
        order,
        leader: key === leader,
        responsibility,
        className: 'collaboration-group-person-card',
      })
    }
    return rows.sort((left, right) => left.order - right.order)
  }, [candidatesByKey, members, leader])
  const selectedValues = selectedParticipants
    .filter(row => !row.leader)
    .map(row => row.candidate.value)
  const renderResponsibility = ({
    candidate,
    name,
    responsibility,
  }: (typeof selectedParticipants)[number]) => (
    <label className="collaboration-group-person-responsibility">
      <span>{messages.responsibility}</span>
      <ControlTextarea
        rows={1}
        className="max-h-36 min-h-8 resize-y rounded-[7px] bg-base px-[9px] py-[5px] text-xs [field-sizing:content] md:min-h-8"
        data-testid={`collaboration-group-create-responsibility-${candidate.kind}-${candidate.id}`}
        aria-label={`${name} ${messages.responsibility}`}
        disabled={readOnly}
        value={responsibility ?? ''}
        placeholder={messages.responsibilityPlaceholder}
        onChange={event => onResponsibilityChange(candidate, event.target.value)}
      />
    </label>
  )
  return (
    <div
      className={`collaboration-group-people-editor${compact ? ' is-compact' : ''}${inline ? ' is-inline' : ''}`}
    >
      <section aria-label={messages.members}>
        <div className="collaboration-group-people-heading">
          <div>
            <h4>
              {messages.members}
              {selectedParticipants.length > 0 && <small>{selectedParticipants.length}</small>}
            </h4>
            {!fixedLeader && (
              <p>
                {agentLeadOnly
                  ? locale === 'zh-CN'
                    ? '智能体负责协调事项，人员和其他智能体可参与协助。'
                    : 'An agent coordinates the issue with help from people and other agents.'
                  : messages.memberHint}
              </p>
            )}
          </div>
          {!readOnly ? (
            <ParticipantPicker
              candidatesByKey={candidatesByKey}
              leader={leader}
              selected={selectedValues}
              locale={locale}
              onSelect={onMemberChange}
              agentActions={agentActions}
            />
          ) : null}
        </div>
        <div className="collaboration-group-selected-people">
          <CollaborationGroupRoster
            locale={locale}
            participants={selectedParticipants}
            renderResponsibility={row => (row.leader ? null : renderResponsibility(row))}
            renderActions={({ candidate, name, leader: isLeader }) =>
              isLeader || readOnly ? null : (
                <span className="collaboration-group-person-actions">
                  {!fixedLeader && (!agentLeadOnly || candidate.kind === 'agent') && (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      className="collaboration-group-people-action collaboration-group-make-leader"
                      aria-label={`${messages.makeLeader} ${messages[candidate.kind]} ${name}`}
                      data-testid={`collaboration-group-leader-${candidate.kind}-${candidate.id}`}
                      onClick={() => onLeaderChange(candidate)}
                    >
                      <span className="collaboration-group-leader-indicator" aria-hidden="true" />
                      {messages.leader}
                    </ControlButton>
                  )}
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className="collaboration-group-people-action"
                    aria-label={`${messages.remove} ${messages[candidate.kind]} ${name}`}
                    data-testid={`collaboration-group-remove-member-${candidate.kind}-${candidate.id}`}
                    onClick={() => onMemberChange(candidate, false)}
                  >
                    <X size={16} aria-hidden="true" />
                  </ControlButton>
                </span>
              )
            }
          />
          {!selectedParticipants.length && (
            <p className="collaboration-group-people-empty">{messages.empty}</p>
          )}
        </div>
      </section>
    </div>
  )
}
