import { SelectField, type SelectFieldProps } from '../controls/SelectField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useSyncExternalStore, useRef, useState } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useFocusRequest } from '../dom-events'
import { X } from 'lucide-react'

import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { MemberSearchPicker } from '../controls/MemberSearchPicker'
import { AvatarMark } from './IssueEditorControls'
import { IssueStatusIcon } from './IssueDetailMetadata'
import type { CollaborationMember, CollaborationPriority, CollaborationStatus } from '../types'

export function IssueDetailCollaboratorPicker({
  members,
  onAdd,
  busy,
  label,
  addLabel,
  compact = false,
  className,
  searchUsers,
  outsideLabel,
  confirmLabel,
  cancelLabel,
  emptyLabel,
  alreadyAddedLabel,
  failedLabel,
  retryLabel,
  projectMemberIds,
  excludedUserIds,
}: {
  projectMemberIds?: ReadonlySet<number>
  excludedUserIds?: ReadonlySet<number>
  members: ReadonlyArray<Pick<CollaborationMember, 'user_id' | 'user_name' | 'email'>>
  onAdd(ids: number[]): Promise<void>
  busy: boolean
  label: string
  addLabel: string
  compact?: boolean
  className?: string
  searchUsers?: (query: string) => Promise<Array<{ id: number; user_name: string }>>
  outsideLabel: string
  retryLabel: string
  confirmLabel: string
  cancelLabel: string
  emptyLabel: string
  alreadyAddedLabel: string
  failedLabel: string
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  useFocusRequest(inputRef, 'initial-collaborator-focus')
  const memberIds = projectMemberIds ?? new Set(members.map(member => member.user_id))
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Array<{ id: number; user_name: string }>>([])
  const [confirming, setConfirming] = useState(false)
  const search = useIssuePeopleSearch(query, searchUsers)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const directoryIds = new Set(search.users.map(user => user.id))
  const matches = [
    ...members
      .filter(
        member =>
          directoryIds.has(member.user_id) ||
          member.user_name.toLocaleLowerCase().includes(normalizedQuery) ||
          member.email?.toLocaleLowerCase().includes(normalizedQuery)
      )
      .map(member => ({ id: member.user_id, user_name: member.user_name })),
    ...search.users.filter(user => !memberIds.has(user.id)),
  ]
  const users = matches.filter(user => !excludedUserIds?.has(user.id))
  return (
    <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${className ?? ''}`}>
      <MemberSearchPicker
        inputRef={inputRef}
        query={query}
        onQueryChange={setQuery}
        users={users}
        compact={compact}
        renderLeading={user => <AvatarMark name={user.user_name} size="xs" />}
        onSelect={user =>
          setSelected(current =>
            current.some(entry => entry.id === user.id)
              ? current.filter(entry => entry.id !== user.id)
              : [...current, user]
          )
        }
        savingUserId={busy ? -1 : null}
        selectedUserIds={new Set(selected.map(user => user.id))}
        userDescription={user => (memberIds.has(user.id) ? undefined : outsideLabel)}
        placeholder={label}
        emptyLabel={matches.length ? alreadyAddedLabel : emptyLabel}
        addLabel={addLabel}
        addingLabel={addLabel}
        inputTestId="cloud-todo-collaborator-select"
        resultTestId={id => `cloud-todo-collaborator-option-${id}`}
        loadingLabel={search.loading ? '…' : undefined}
        error={search.error}
      >
        {search.error && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="cloud-todo-collaborator-retry"
            onClick={search.retry}
            className="min-h-11 self-start px-2 text-xs underline md:min-h-8"
          >
            {retryLabel}
          </ControlButton>
        )}
        {selected.length > 0 && (
          <div className="mt-1.5 flex max-h-24 shrink-0 flex-wrap gap-1 overflow-y-auto">
            {selected.map(user => (
              <ControlButton
                variant="unstyled"
                type="button"
                key={user.id}
                data-testid={`cloud-todo-selected-collaborator-${user.id}`}
                disabled={busy}
                aria-label={`${cancelLabel} ${user.user_name}`}
                className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-full border border-border/70 bg-muted/70 px-2 text-xs text-text-primary transition-colors hover:bg-muted md:min-h-6"
                onClick={() => setSelected(current => current.filter(entry => entry.id !== user.id))}
              >
                <span className="truncate">{user.user_name}</span>
                <X className="h-3 w-3 shrink-0 text-text-muted" aria-hidden="true" />
              </ControlButton>
            ))}
          </div>
        )}
      </MemberSearchPicker>
      <div className={compact ? 'mt-2 shrink-0 border-t border-border/60 pt-2' : 'mt-2 shrink-0'}>
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid="cloud-todo-confirm-collaborator"
          disabled={!selected.length || busy}
          className={
            compact
              ? 'flex min-h-11 w-full items-center justify-center rounded-lg bg-text-primary px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-35 md:min-h-8'
              : 'min-h-11 rounded-lg bg-text-primary px-3 text-sm text-background disabled:opacity-40 md:min-h-9'
          }
          onClick={() => {
            if (selected.some(user => !memberIds.has(user.id))) setConfirming(true)
            else void onAdd(selected.map(user => user.id)).catch(() => undefined)
          }}
        >
          {selected.length ? `${addLabel} (${selected.length})` : addLabel}
        </ControlButton>
      </div>
      {confirming && (
        <ConfirmationDialog
          title={confirmLabel}
          subject={selected.map(user => user.user_name).join(', ')}
          description={outsideLabel}
          labels={{
            cancel: cancelLabel,
            confirm: confirmLabel,
            pending: addLabel,
            failed: failedLabel,
          }}
          testIdPrefix="issue-outside-collaborator"
          onClose={() => setConfirming(false)}
          onConfirm={() => onAdd(selected.map(user => user.id))}
        />
      )}
    </div>
  )
}

export function useIssuePeopleSearch(
  query: string,
  searchUsers?: (query: string) => Promise<Array<{ id: number; user_name: string }>>
) {
  const resource = useMemo(
    () =>
      query.trim() && searchUsers
        ? createAsyncResource(query, () => searchUsers(query.trim()), { delayMs: 250 })
        : null,
    [query, searchUsers]
  )
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return {
    users: snapshot.status === 'ready' ? (snapshot.data ?? []) : [],
    error: snapshot.status === 'error' ? String(snapshot.error) : undefined,
    retry: () => {
      void resource?.reload()
    },
    loading: Boolean(resource && snapshot.status !== 'ready' && snapshot.status !== 'error'),
  }
}

export interface IssueDetailSelectProps<TValue extends string> {
  density?: SelectFieldProps<TValue>['density']
  appearance?: SelectFieldProps<TValue>['appearance']
  value: TValue
  options: Array<{ value: TValue; label: string; icon?: import('react').ReactNode; description?: string }>
  testId: string
  accessibleLabel: string
  tooltip?: string
  triggerContent?: SelectFieldProps<TValue>['triggerContent']
  className?: string
  disabled?: boolean
  includeUnset?: boolean
  unsetLabel?: string
  onChange(value: TValue): void
}

export function IssueDetailSelect<TValue extends string>({
  value,
  options,
  testId,
  accessibleLabel,
  tooltip,
  triggerContent,
  className,
  disabled,
  includeUnset,
  unsetLabel = '未设置',
  density,
  appearance,
  onChange,
}: IssueDetailSelectProps<TValue>) {
  return (
    <SelectField
      value={value}
      options={includeUnset ? [{ value: '' as TValue, label: unsetLabel }, ...options] : options}
      testId={testId}
      density={density}
      appearance={appearance}
      accessibleLabel={accessibleLabel}
      tooltip={tooltip}
      triggerContent={triggerContent}
      className={className}
      disabled={disabled}
      onChange={onChange}
    />
  )
}

export function IssueDetailStatusSelect({
  statuses,
  ...props
}: Omit<IssueDetailSelectProps<string>, 'options'> & {
  statuses: Array<Pick<CollaborationStatus, 'id' | 'name'>>
}) {
  return (
    <IssueDetailSelect
      {...props}
      options={statuses.map(status => ({
        value: status.id,
        label: status.name,
        icon: (
          <span className="inline-flex shrink-0 items-center" data-status={status.id}>
            <IssueStatusIcon status={status.id} />
          </span>
        ),
      }))}
    />
  )
}

export function IssuePriorityIcon({
  priority,
  size = 16,
}: {
  priority: CollaborationPriority
  size?: number
}) {
  if (priority === 'none') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        className="issue-priority-icon shrink-0"
        data-priority={priority}
      >
        <rect x="2" y="7.25" width="3" height="1.5" rx="0.75" />
        <rect x="6.5" y="7.25" width="3" height="1.5" rx="0.75" />
        <rect x="11" y="7.25" width="3" height="1.5" rx="0.75" />
      </svg>
    )
  }
  const activeBars =
    priority === 'low' ? 1 : priority === 'medium' ? 2 : priority === 'high' ? 3 : 4
  const bars = [
    { x: 1.5, y: 10, height: 3 },
    { x: 5.1, y: 7.7, height: 5.3 },
    { x: 8.7, y: 5.3, height: 7.7 },
    { x: 12.3, y: 3, height: 10 },
  ]
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className="issue-priority-icon shrink-0"
      data-priority={priority}
    >
      {bars.map((bar, index) => (
        <rect
          key={bar.x}
          x={bar.x}
          y={bar.y}
          width="2.2"
          height={bar.height}
          rx="0.9"
          opacity={index < activeBars ? 1 : 0.26}
        />
      ))}
    </svg>
  )
}

export function IssueDetailPrioritySelect({
  labels,
  includeNone = true,
  ...props
}: Omit<IssueDetailSelectProps<CollaborationPriority>, 'options'> & {
  labels: Record<CollaborationPriority, string>
  includeNone?: boolean
}) {
  return (
    <IssueDetailSelect
      {...props}
      options={(['none', 'low', 'medium', 'high', 'urgent'] as const)
        .filter(value => includeNone || value !== 'none')
        .map(value => ({
          value,
          label: labels[value],
          icon: <IssuePriorityIcon priority={value} size={15} />,
        }))}
    />
  )
}
