// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { Input } from '@ui-sdk/react/input'
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox'
import { Check, Search } from 'lucide-react'
import type { ReactNode, Ref } from 'react'

const focus =
  'focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-[color-mix(in_srgb,rgb(var(--color-focus-ring))_80%,rgb(var(--color-text-primary))_20%)] keyboard:focus-visible:ring-offset-2'

/** Shared member search fields used by project creation and project settings. */
export function MemberSearchPicker<User extends { id: number; user_name: string }>({
  query,
  onQueryChange,
  users,
  onSelect,
  placeholder,
  emptyLabel,
  addLabel,
  addingLabel,
  inputTestId,
  resultTestId,
  inputRef,
  savingUserId = null,
  loadingLabel,
  error,
  children,
  searchable = true,
  selectedUserIds,
  userDescription,
  compact = false,
  renderLeading,
  listClassName,
}: {
  query: string
  onQueryChange(query: string): void
  users: User[]
  onSelect(user: User): void
  placeholder: string
  emptyLabel: string
  addLabel: string
  addingLabel: string
  inputTestId: string
  resultTestId(id: number): string
  inputRef?: Ref<HTMLInputElement>
  savingUserId?: number | null
  loadingLabel?: string
  error?: string
  children?: ReactNode
  selectedUserIds?: ReadonlySet<number>
  userDescription?(user: User): string | undefined
  searchable?: boolean
  compact?: boolean
  renderLeading?(user: User): ReactNode
  listClassName?: string
}) {
  const multiSelect = selectedUserIds !== undefined
  return (
    <>
      {searchable && (
        <label
          className={
            compact
              ? 'flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-border bg-background px-2.5 keyboard:focus-within:ring-2 keyboard:focus-within:ring-[color-mix(in_srgb,rgb(var(--color-focus-ring))_80%,rgb(var(--color-text-primary))_20%)] md:min-h-8'
              : 'flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 keyboard:focus-within:ring-2 keyboard:focus-within:ring-[color-mix(in_srgb,rgb(var(--color-focus-ring))_80%,rgb(var(--color-text-primary))_20%)] md:min-h-9'
          }
        >
          <Search
            className={compact ? 'h-3.5 w-3.5 shrink-0 text-text-muted' : 'h-4 w-4 shrink-0 text-text-muted'}
          />
          <Input
            ref={inputRef}
            data-testid={inputTestId}
            value={query}
            onValueChange={onQueryChange}
            aria-label={placeholder}
            placeholder={placeholder}
            className={
              compact
                ? 'min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-muted md:text-xs'
                : 'min-w-0 flex-1 bg-transparent text-sm outline-none'
            }
          />
        </label>
      )}
      {children}
      <div
        className={
          listClassName ??
          (compact
            ? 'mt-1.5 min-h-0 max-h-48 flex-1 overflow-y-auto'
            : 'mt-2 max-h-52 overflow-y-auto')
        }
      >
        {loadingLabel && (
          <p role="status" className="px-2 py-1.5 text-xs text-text-muted">
            {loadingLabel}
          </p>
        )}
        {error && (
          <p role="alert" className="px-2 py-1.5 text-xs text-destructive">
            {error}
          </p>
        )}
        <Listbox
          multiple
          value={[...(selectedUserIds ?? [])]}
          disabled={savingUserId !== null}
          aria-label={placeholder}
          onValueChange={(next, details) => {
            const before = selectedUserIds ?? new Set<number>()
            const id =
              next.find(id => !before.has(id)) ?? [...before].find(id => !next.includes(id))
            const user = users.find(user => user.id === id)
            if (user) onSelect(user)
            details.cancel()
          }}
        >
          {users.map(user => {
            const isSelected = Boolean(selectedUserIds?.has(user.id))
            return (
              <ListboxItem
                key={user.id}
                value={user.id}
                label={user.user_name}
                render={<button type="button" />}
                data-testid={resultTestId(user.id)}
                disabled={savingUserId !== null}
                className={`flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-muted disabled:opacity-40 md:min-h-8 ${isSelected ? 'bg-muted/60' : ''} ${focus}`}
              >
                {renderLeading?.(user)}
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block truncate">{user.user_name}</span>
                  {userDescription?.(user) && (
                    <span className="block whitespace-normal break-words text-xs text-text-muted">
                      {userDescription(user)}
                    </span>
                  )}
                </span>
                {multiSelect ? (
                  <span
                    aria-hidden="true"
                    className={
                      isSelected
                        ? 'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-text-primary text-background'
                        : 'h-4 w-4 shrink-0 rounded-full border border-border'
                    }
                  >
                    {isSelected ? <Check className="h-2.5 w-2.5" strokeWidth={2.5} /> : null}
                  </span>
                ) : (
                  <span className="shrink-0 text-xs text-text-muted">
                    {savingUserId === user.id ? addingLabel : addLabel}
                  </span>
                )}
              </ListboxItem>
            )
          })}
        </Listbox>
        {query.trim() && !users.length && !loadingLabel && !error && (
          <p className="px-2 py-4 text-center text-xs text-text-muted">{emptyLabel}</p>
        )}
      </div>
    </>
  )
}
