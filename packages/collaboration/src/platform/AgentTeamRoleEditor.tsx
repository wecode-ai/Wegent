// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgentMemberModel, type MemberModelContext } from './AgentMemberModel'
import { runnerModelKey, type RunnerModelIdentity } from '../agent-form/runnerRouting'
import { Bot, UserRound, X } from 'lucide-react'
import { memo, useMemo, useRef, useState } from 'react'
import { SearchableSelect, type SearchableSelectOption } from '../controls/SearchableSelect'
import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import { Button } from '../markdown/Button'
import type { CollaborationGroupMember, CollaborationGroupStage } from '../types'
import type { AgentTeamCopy } from './agentTeamMessages'
import { participantKey, roleId } from './agentTeamRoles'
import styles from './AgentTeamPanel.module.css'

interface RoleProps {
  modelContext?: MemberModelContext
  role?: CollaborationGroupStage
  candidates: ReadonlyMap<string, CollaborationGroupMember>
  leaderKey: string
  copy: AgentTeamCopy
  editable: boolean
  pending: boolean
  onCancel(): void
  onSave(role: CollaborationGroupStage | null): Promise<void>
}

const RoleAssignee = memo(function RoleAssignee({
  candidates,
  leaderKey,
  copy,
  disabled,
  value,
  onChange,
}: Pick<RoleProps, 'candidates' | 'leaderKey' | 'copy'> & {
  disabled: boolean
  value: string
  onChange(value: string): void
}) {
  const [open, setOpen] = useState(false)
  const options = useMemo(() => {
    if (!open) {
      const current = candidates.get(value)
      const label = value === 'project' ? copy.later : current?.name || copy.unknown
      return [{ value, label }]
    }
    const choices: SearchableSelectOption[] = [
      { value: 'project', label: copy.later, testId: 'agent-team-assign-later' },
    ]
    for (const [key, person] of candidates) {
      if (key === leaderKey) continue
      const Icon = person.kind === 'agent' ? Bot : UserRound
      choices.push({
        value: key,
        label: person.name || copy.unknown,
        group: copy[person.kind],
        icon: <Icon className="size-4" aria-hidden="true" />,
        testId: `agent-team-assign-${person.kind}-${person.id}`,
      })
    }
    return choices
  }, [candidates, copy, leaderKey, open, value])
  return (
    <SearchableSelect
      testId="agent-team-assignee"
      searchTestId="agent-team-assignee-search"
      open={open}
      onOpenChange={setOpen}
      groupLimit={8}
      showAllLabel={(group, count) => copy.showAll + group + ' (' + count + ')'}
      options={options}
      value={value}
      disabled={disabled}
      accessibleLabel={copy.person}
      searchPlaceholder={copy.search}
      emptyLabel={copy.empty}
      triggerContent={value !== 'project' && !candidates.has(value) ? copy.unavailable : undefined}
      onChange={onChange}
    />
  )
})

export function AgentTeamRoleEditor({
  modelContext,
  role,
  candidates,
  leaderKey,
  copy,
  editable,
  pending,
  onCancel,
  onSave,
}: RoleProps) {
  const [name, setName] = useState(role?.name ?? '')
  const [duty, setDuty] = useState(role?.description ?? '')
  const [person, choose] = useState(role?.assignee ? participantKey(role.assignee) : 'project')
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')
  const busy = useRef(false)
  const assignee = candidates.get(person) ?? null
  const agent = assignee?.kind === 'agent' && modelContext?.agents.get(assignee.id)
  const saved = agent ? modelContext?.saved.get(agent.id) : undefined
  const [pick, setPick] = useState<RunnerModelIdentity | null>()
  const model = pick === undefined ? saved : (pick ?? undefined)
  const changed =
    (model && runnerModelKey(model)) !== (saved && runnerModelKey(saved)) ||
    !role ||
    name.trim() !== role.name ||
    duty.trim() !== role.description ||
    person !== (role.assignee ? participantKey(role.assignee) : 'project')
  const valid =
    name.trim() && duty.trim() && (person === 'project' || (assignee && person !== leaderKey))
  const commit = async (remove: boolean) => {
    if (!editable || busy.current || pending || (!remove && !valid)) return
    busy.current = true
    setError('')
    try {
      await onSave(
        remove
          ? null
          : {
              id: roleId(role),
              name: name.trim(),
              description: duty.trim(),
              assignee: assignee && model ? { ...assignee, model_override: model } : assignee,
            }
      )
      setRemoving(false)
    } catch (cause) {
      setError(cause instanceof Error && cause.message === copy.limits ? copy.limits : copy.failed)
    } finally {
      busy.current = false
    }
  }
  return (
    <>
      {!role && <h3>{copy.add}</h3>}
      <label className="grid gap-1.5">
        {copy.name}
        <TextField
          data-testid="agent-team-role-name"
          value={name}
          autoFocus={!role}
          maxLength={100}
          placeholder={copy.nameHint}
          disabled={!editable || pending}
          onChange={event => setName(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') event.preventDefault()
          }}
        />
      </label>
      <label className="grid gap-1.5">
        {copy.duty}
        <Textarea
          data-testid="agent-team-role-duty"
          value={duty}
          maxLength={2000}
          placeholder={copy.dutyHint}
          disabled={!editable || pending}
          onChange={event => setDuty(event.target.value)}
        />
      </label>
      <div className="grid gap-1.5">
        <span>{role ? copy.person : copy.optional}</span>
        <RoleAssignee
          candidates={candidates}
          leaderKey={leaderKey}
          copy={copy}
          disabled={!editable || pending}
          value={person}
          onChange={id => {
            if (id !== person) setPick(undefined)
            choose(id)
          }}
        />
        {person === 'project' && <p className={styles.hint}>{copy.assignedLater}</p>}
      </div>
      {agent && modelContext && (
        <AgentMemberModel
          key={agent.id}
          context={modelContext}
          agent={agent}
          copy={copy}
          disabled={!editable || pending}
          value={model}
          onChange={v => setPick(v ?? null)}
        />
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {editable && (
        <>
          {removing && <p className={styles.hint}>{copy.removeHint}</p>}
          <div className={styles.actions}>
            {role && !removing && (
              <Button
                type="button"
                variant="destructive-ghost"
                size="sm"
                disabled={pending}
                data-testid="agent-team-remove-role"
                onClick={() => setRemoving(true)}
              >
                <X className="size-4" aria-hidden="true" />
                {copy.remove}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto"
              disabled={pending}
              data-testid="agent-team-role-cancel"
              onClick={() => (removing ? setRemoving(false) : onCancel())}
            >
              {copy.cancel}
            </Button>
            <Button
              type="button"
              variant={removing ? 'destructive' : 'primary'}
              size="sm"
              data-testid={removing ? 'agent-team-confirm-remove' : 'agent-team-save-role'}
              disabled={pending || (!removing && (!valid || !changed))}
              onClick={() => void commit(removing)}
            >
              {pending ? copy.saving : removing ? copy.confirmRemove : role ? copy.save : copy.add}
            </Button>
          </div>
        </>
      )}
    </>
  )
}
