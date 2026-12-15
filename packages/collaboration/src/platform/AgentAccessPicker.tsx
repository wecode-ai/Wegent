// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Plus, Search, UsersRound, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { IconButton } from '../controls/IconButton'
import { SegmentedControl } from '../controls/SegmentedControl'
import { TextField } from '../controls/TextField'
import { useEscapeKey } from '../dom-events'
import { Button } from '../markdown/Button'
import type {
  AgentGrant,
  CollaborationAgentAccess,
  SharedWorkspaceApi,
} from '../ports/SharedWorkspaceApi'
import type { CollaborationWorkspace } from '../types'
import {
  grantEdited,
  grantKey,
  type AccessDraft,
  type GrantRole,
  type GrantTarget,
} from './agentAccessDraft'
import type { AccessCopy } from './agentAccessMessages'
import { OrderedItemList } from './orderedItemList'
import styles from './AgentAccessPanel.module.css'

interface PickerProps {
  access: CollaborationAgentAccess
  teamId?: number
  members: SharedWorkspaceApi['members']
  workspaces: CollaborationWorkspace[]
  ownerId: number
  draft: AccessDraft
  role: GrantRole
  copy: AccessCopy
  previous: string
  onPick(target: GrantTarget, stored?: AgentGrant): void
  onClose(): void
}

type Filter = 'all' | GrantTarget['entity_type']
const pageSize = 5

export function GrantIdentity({
  target,
  copy,
  detail,
}: {
  target: GrantTarget
  copy: AccessCopy
  detail?: string
}) {
  const group = target.entity_type === 'workspace'
  return (
    <>
      <span aria-hidden="true" className={group ? styles.group : styles.avatar}>
        {group ? (
          <UsersRound className="size-4" />
        ) : (
          Array.from(target.display_name)[0]?.toUpperCase()
        )}
      </span>
      <span className="min-w-0 break-words font-medium">{target.display_name}</span>
      <span className="min-w-0 flex-1 break-words text-xs text-text-secondary">
        {detail ?? (group ? copy.groupLabel : '')} #{target.entity_id}
      </span>
    </>
  )
}

function eligible(target: GrantTarget, draft: AccessDraft, role: GrantRole) {
  return (
    draft.Maintainer.entries.indexOf(target) < 0 &&
    (role === 'Maintainer' || draft.Developer.entries.indexOf(target) < 0)
  )
}

function groupChoices({
  workspaces,
  draft,
  role,
}: Pick<PickerProps, 'workspaces' | 'draft' | 'role'>) {
  const groups: GrantTarget[] = []
  let cursor = 0
  return (end: number) => {
    while (groups.length < end && cursor < workspaces.length) {
      const space = workspaces[cursor++]
      if (space.location !== 'cloud' || space.is_system_default) continue
      if (!['Owner', 'Maintainer', 'Developer'].includes(space.access_role)) continue
      const target = {
        entity_type: 'workspace' as const,
        entity_id: space.id,
        display_name: space.name,
      }
      if (eligible(target, draft, role)) groups.push(target)
    }
    return groups
  }
}

// Index name suffixes only when filtering groups. Subsequent substring lookups
// seek to the first match and stop as soon as the visible page is full.
async function indexGroups(groups: ReturnType<typeof groupChoices>, signal: AbortSignal) {
  let started = performance.now()
  const suffixes = new OrderedItemList<{ name: string; index: number }>((a, b) =>
    a.name === b.name ? a.index - b.index : a.name < b.name ? -1 : 1
  )
  for (let index = 0; ; index++) {
    const group = groups(index + 1)[index]
    if (!group) break
    if (index > 0 && performance.now() - started >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      started = performance.now()
    }
    const name = group.display_name.toLocaleLowerCase()
    for (let offset = 0; offset < name.length; offset++) {
      suffixes.insert({ name: name.slice(offset), index })
    }
  }
  let term = ''
  let cursor = 0
  let matches: GrantTarget[] = []
  const seen = new Set<number>()
  return (query: string, limit: number) => {
    const name = query.toLocaleLowerCase()
    if (name !== term) {
      term = name
      cursor = suffixes.lowerBoundIndex({ name, index: -1 })
      matches = []
      seen.clear()
    }
    while (matches.length < limit) {
      const entry = suffixes.getAt(cursor++)
      if (!entry?.name.startsWith(name)) break
      if (seen.has(entry.index)) continue
      seen.add(entry.index)
      matches.push(groups(entry.index + 1)[entry.index])
    }
    return matches
  }
}

function useCandidates(props: PickerProps, filter: Filter, query: string, offset: number) {
  const { members, ownerId, draft, role, workspaces } = props
  const term = query.trim()
  const people = Boolean(term) && filter !== 'workspace'
  const search = useMemo(
    () =>
      createAsyncResource('agent-grant-users', () => members.searchUsers(term), { delayMs: 180 }),
    [members, term]
  )
  const response = useSyncExternalStore(
    people ? search.subscribe : subscribeIdleResource,
    people ? search.getSnapshot : getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const groups = useMemo(() => groupChoices({ workspaces, draft, role }), [workspaces, draft, role])
  const filtering = filter !== 'user' && Boolean(term)
  const index = useMemo(
    () => createAsyncResource('agent-grant-groups', signal => indexGroups(groups, signal)),
    [groups]
  )
  const lookup = useSyncExternalStore(
    filtering ? index.subscribe : subscribeIdleResource,
    filtering ? index.getSnapshot : getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const searching =
    (people && (response.status === 'loading' || response.status === 'idle')) ||
    (filtering && (lookup.status === 'loading' || lookup.status === 'idle'))
  const page = useMemo(() => {
    const users: GrantTarget[] = (response.data ?? [])
      .filter(person => person.id !== ownerId)
      .map(person => ({
        entity_type: 'user' as const,
        entity_id: String(person.id),
        display_name: person.user_name,
      }))
      .filter(target => eligible(target, draft, role))
    const end = offset + pageSize + 1
    const groupEnd = Math.max(0, end - users.length)
    const spaces =
      filter === 'user' ? [] : filtering ? (lookup.data?.(term, groupEnd) ?? []) : groups(groupEnd)
    const window = users
      .slice(offset, end)
      .concat(spaces.slice(Math.max(0, offset - users.length), groupEnd))
    return { targets: window.slice(0, pageSize), more: window.length > pageSize }
  }, [response.data, ownerId, draft, role, filter, filtering, lookup.data, term, groups, offset])
  const grants = useCandidateGrants(props, page.targets, searching)
  return {
    ...grants,
    more: page.more,
    failure:
      response.status === 'error'
        ? { key: 'searchFailed' as const, retry: search.reload }
        : lookup.status === 'error'
          ? { key: 'groupSearchFailed' as const, retry: index.reload }
          : grants.failure,
  }
}

function useCandidateGrants(
  { access, teamId, draft, role }: PickerProps,
  candidates: GrantTarget[],
  searching: boolean
) {
  const partial = teamId !== undefined && (draft.Maintainer.cursor || draft.Developer.cursor)
  // Subjects not in the loaded lists may already have a higher role. Only
  // check this candidate page; never replace a role using an incomplete list.
  const probe = useMemo(() => {
    if (searching || !partial || teamId === undefined) return null
    const targets = candidates.filter(
      target => !grantEdited(draft, target) && draft.Developer.entries.indexOf(target) < 0
    )
    return targets.length
      ? createAsyncResource('agent-grant-targets', () => access.list(teamId, { targets }))
      : null
  }, [searching, partial, access, teamId, draft, candidates])
  const roles = useSyncExternalStore(
    probe?.subscribe ?? subscribeIdleResource,
    probe?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const stored = new Map(roles.data?.items.map(grant => [grantKey(grant), grant]))
  const eligible =
    (partial && searching) || (probe && !roles.data)
      ? []
      : candidates.filter(target => {
          const prior = stored.get(grantKey(target))
          return !prior || (prior.role === 'Developer' && role === 'Maintainer')
        })
  return {
    candidates: eligible,
    stored,
    pending: searching || (!!probe && (roles.status === 'loading' || roles.status === 'idle')),
    failure:
      probe && roles.status === 'error'
        ? { key: 'loadAccessFailed' as const, retry: probe.reload }
        : null,
  }
}

export function AgentAccessPicker(props: PickerProps) {
  const { copy, draft, role, onPick, onClose } = props
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const { candidates, stored, more, pending, failure } = useCandidates(props, filter, query, offset)
  const panel = useRef<HTMLDivElement>(null)
  useEscapeKey(onClose, true, panel)
  const searchLabel = { all: copy.search, user: copy.searchPeople, workspace: copy.searchGroups }[
    filter
  ]
  const action = role === 'Maintainer' ? copy.addMaintainer : copy.add
  const prompt = !query.trim() && filter !== 'workspace' ? copy.searchPeople : copy.noMatches
  return (
    <div className={styles.picker} ref={panel} data-testid="agent-access-picker">
      <div className="flex items-center gap-2">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 size-4 text-text-muted"
          />
          <TextField
            autoFocus
            autoComplete="off"
            type="search"
            className="w-full pl-9"
            data-testid="agent-access-search"
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={event => {
              setQuery(event.target.value)
              setOffset(0)
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              event.stopPropagation()
            }}
          />
        </div>
        <IconButton
          type="button"
          data-testid="agent-access-close-picker"
          aria-label={copy.closePicker}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </IconButton>
      </div>
      <div className="mb-1 mt-3 flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<Filter>
          label={copy.filter}
          value={filter}
          className={styles.segments}
          options={(['all', 'user', 'workspace'] as const).map(value => ({
            value,
            label: copy[value],
            testId: 'agent-access-kind-' + value,
          }))}
          onChange={next => {
            setFilter(next)
            setOffset(0)
          }}
        />
        <span className="text-xs text-text-secondary">
          {role === 'Maintainer' ? copy.addMaintainer : copy.grantUse}
        </span>
      </div>
      {pending && (
        <p className={styles.feedback} role="status">
          {copy.loading}
        </p>
      )}
      {failure && (
        <div className={styles.feedback} role="alert">
          {copy[failure.key]}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-search-retry"
            onClick={failure.retry}
          >
            {copy.retry}
          </Button>
        </div>
      )}
      {!failure && !pending && !candidates.length && !more && (
        <p className={styles.feedback} role="status">
          {prompt}
        </p>
      )}
      <div className="max-h-64 overflow-y-auto">
        {candidates.map(target => (
          <Button
            type="button"
            key={grantKey(target)}
            variant="unstyled"
            className={styles.result}
            showTooltip={false}
            aria-label={action + ' ' + target.display_name + ' #' + target.entity_id}
            data-testid={'agent-access-add-' + grantKey(target)}
            onClick={() => onPick(target, stored.get(grantKey(target)))}
          >
            <GrantIdentity
              target={target}
              copy={copy}
              detail={
                stored.has(grantKey(target)) ||
                (draft.selected && draft.Developer.entries.indexOf(target) >= 0)
                  ? copy.promote
                  : undefined
              }
            />
            <Plus aria-hidden="true" className="size-4 shrink-0 text-text-link" />
          </Button>
        ))}
        {offset > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-access-picker-previous"
            onClick={() => setOffset(offset - pageSize)}
          >
            {props.previous}
          </Button>
        )}
        {more && !pending && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-access-more"
            onClick={() => setOffset(offset + pageSize)}
          >
            {copy.more}
          </Button>
        )}
      </div>
    </div>
  )
}
