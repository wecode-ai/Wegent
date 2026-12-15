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
import {
  grantEdited,
  grantKey,
  isGrantTarget,
  type AccessDraft,
  type GrantRole,
  type GrantTarget,
} from './agentAccessDraft'
import type { AccessCopy } from './agentAccessMessages'
import styles from './AgentAccessPanel.module.css'

interface PickerProps {
  access: CollaborationAgentAccess
  teamId?: number
  members: SharedWorkspaceApi['members']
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
const searchDelayMs = 180
// The group endpoint counts Unicode characters. People can still be searched by longer emails.
const groupQuery = /^[\s\S]{0,100}$/u

export function GrantIdentity({
  target,
  copy,
  detail,
}: {
  target: GrantTarget
  copy: AccessCopy
  detail?: string
}) {
  const group = target.entity_type === 'namespace'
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

// A mixed result page can leave part of a group page for the next click.
// Keep that tail with its server cursor, even when every visible grant is filtered out.
interface CandidatePage {
  previous?: CandidatePage
  remaining?: GrantTarget[]
  cursor?: string | null
}
const firstPage: CandidatePage = {}

function useLookup<T>(
  resource: ReturnType<typeof createAsyncResource<T>> | null,
  errorKey: keyof AccessCopy
) {
  const { data, status } = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return {
    data,
    pending: !!resource && (status === 'loading' || status === 'idle'),
    failure: resource && status === 'error' ? { key: errorKey, retry: resource.reload } : null,
  }
}

function useCandidates(props: PickerProps, filter: Filter, term: string, page: CandidatePage) {
  const { access, members, ownerId, draft, role } = props
  const people = Boolean(term) && filter !== 'namespace' && !page.remaining
  const search = useMemo(
    () =>
      createAsyncResource('agent-grant-users', () => members.searchUsers(term), {
        delayMs: searchDelayMs,
      }),
    [members, term]
  )
  const response = useLookup(people ? search : null, 'searchFailed')
  const groups =
    filter !== 'user' &&
    groupQuery.test(term) &&
    page.cursor !== null &&
    (page.remaining?.length ?? 0) < pageSize
  const groupSearch = useMemo(
    () =>
      createAsyncResource(
        'agent-grant-groups',
        signal =>
          access.listGroups({ q: term || undefined, cursor: page.cursor ?? undefined, signal }),
        { delayMs: term && !page.cursor ? searchDelayMs : 0 }
      ),
    [access, term, page.cursor]
  )
  const lookup = useLookup(groups ? groupSearch : null, 'groupSearchFailed')
  // People come first. Keep rows from moving under the pointer if groups arrive earlier.
  const groupPage = response.pending ? undefined : lookup.data
  const leading = useMemo(() => {
    const eligible = (target: GrantTarget) =>
      isGrantTarget(target, ownerId) &&
      draft.Maintainer.entries.indexOf(target) < 0 &&
      (role === 'Maintainer' || draft.Developer.entries.indexOf(target) < 0)
    const remaining =
      page.remaining ??
      (response.data ?? [])
        .map(person => ({
          entity_type: 'user' as const,
          entity_id: String(person.id),
          display_name: person.user_name,
        }))
        .filter(eligible)
    return { eligible, targets: remaining.slice(0, pageSize), overflow: remaining.slice(pageSize) }
  }, [response.data, ownerId, draft, role, page.remaining])
  const slots = pageSize - leading.targets.length
  const { targets, next } = useMemo(() => {
    const matches = (groupPage?.items ?? []).filter(
      group => group.entity_type === 'namespace' && leading.eligible(group)
    )
    const remaining = leading.overflow.concat(matches.slice(slots))
    const cursor = groups ? (groupPage?.next_cursor ?? null) : page.cursor
    return {
      // A full page is stable. Late groups affect only the next page, not its role probe.
      targets: slots ? leading.targets.concat(matches.slice(0, slots)) : leading.targets,
      next: remaining.length || cursor ? { previous: page, remaining, cursor } : undefined,
    }
  }, [leading, slots, groups, groupPage, page])
  const grants = useCandidateGrants(
    props,
    targets,
    response.pending || (slots > 0 && lookup.pending)
  )
  return {
    ...grants,
    pending: grants.pending || lookup.pending,
    next,
    failure: response.failure ?? lookup.failure ?? grants.failure,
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
  const roles = useLookup(probe, 'loadAccessFailed')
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
    pending: searching || roles.pending,
    failure: roles.failure,
  }
}

export function AgentAccessPicker(props: PickerProps) {
  const { copy, draft, role, onPick, onClose } = props
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const term = query.trim()
  const [page, setPage] = useState(firstPage)
  const { candidates, stored, next, pending, failure } = useCandidates(props, filter, term, page)
  const { previous } = page
  const panel = useRef<HTMLDivElement>(null)
  useEscapeKey(onClose, true, panel)
  const searchLabel = { all: copy.search, user: copy.searchPeople, namespace: copy.searchGroups }[
    filter
  ]
  const action = role === 'Maintainer' ? copy.addMaintainer : copy.add
  const prompt =
    !term && filter !== 'namespace'
      ? copy.searchPeople
      : filter === 'namespace' && !groupQuery.test(term)
        ? copy.groupQueryTooLong
        : copy.noMatches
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
              setPage(firstPage)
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
          options={(['all', 'user', 'namespace'] as const).map(value => ({
            value,
            label: copy[value],
            testId: 'agent-access-kind-' + value,
          }))}
          onChange={next => {
            setFilter(next)
            setPage(firstPage)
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
      {!failure && !pending && !candidates.length && !next && (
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
        {previous && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-access-picker-previous"
            onClick={() => setPage(previous)}
          >
            {props.previous}
          </Button>
        )}
        {next && !pending && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-access-more"
            onClick={() => setPage(next)}
          >
            {copy.more}
          </Button>
        )}
      </div>
    </div>
  )
}
