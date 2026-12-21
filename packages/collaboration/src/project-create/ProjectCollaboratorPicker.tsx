import { createAgentSearch, searchCandidates, useAgentSearch } from '../platform/agentSearch'
import { ListPagination } from '../controls/ListPagination'
import { navigationMessages } from '../platform/navigationMessages'
import { Button as ControlButton } from '../markdown/Button'
import { TextField as ControlInput } from '../controls/TextField'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { selectionTriggerClasses } from '../controls/recipes'
import { Popover, PopoverTrigger, PopoverContent } from '../controls/Popover'
import { Bot, Plus, Search, UserRound } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  CollaborationParticipantsTabs,
  type ParticipantTab,
} from '../project-manage/ProjectCollaborationParticipants'
import { useCollaborationPortalTheme } from '../theme'
import type { CollaborationUser } from '../types'
import type { ProjectCreateLabels, ProjectCreateResourceSetup } from './types'

interface PickerProps {
  labels: ProjectCreateLabels
  open: boolean
  onOpenChange(open: boolean): void
  people: CollaborationUser[]
  excludedIds: number[]
  agents: ProjectCreateResourceSetup['agents']
  groups: ProjectCreateResourceSetup['groups']
  searchUsers?: ProjectCreateResourceSetup['searchUsers']
  onSelectPerson(user: CollaborationUser): void
  onSelectAgent(id: string): void
  onSelectGroup(id: string): void
  groupAction?: ReactNode
}

const pageSize = 30

type Lead = { group: PickerProps['groups'][number]; name: string }
type Candidate = { fields: string[] } & (
  | { person: CollaborationUser }
  | { agent: PickerProps['agents'][number] }
  | { lead: Lead }
)

function emptyMatches() {
  return {
    leads: [] as Lead[],
    agents: [] as PickerProps['agents'][number][],
    users: [] as CollaborationUser[],
  }
}

async function matchCandidates(
  rows: Candidate[],
  term: string,
  excluded: number[],
  remote: CollaborationUser[],
  signal: AbortSignal
) {
  const matches = emptyMatches()
  const seen = new Set(excluded)
  const addPerson = (user: CollaborationUser) => {
    if (seen.has(user.id)) return
    seen.add(user.id)
    matches.users.push(user)
  }
  let start = performance.now()
  for (const item of rows) {
    if (performance.now() - start >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      start = performance.now()
    }
    if (term && !item.fields.some(field => field.includes(term))) continue
    if ('person' in item) addPerson(item.person)
    else if ('lead' in item) matches.leads.push(item.lead)
    else matches.agents.push(item.agent)
  }
  for (const user of remote) addPerson(user)
  return matches
}

export function ProjectCollaboratorPicker({ open, onOpenChange, ...props }: PickerProps) {
  const { labels } = props
  const theme = useCollaborationPortalTheme()
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const modalContainer = trigger?.closest<HTMLElement>(
    '[role="dialog"][aria-modal="true"], dialog[open]'
  )
  // Resolve the owning portal before a pre-opened picker can bind its search field.
  return (
    <Popover
      open={open && trigger !== null}
      onOpenChange={(next, detail) => {
        onOpenChange(next)
        if (!next && detail.reason === 'escape-key' && !trigger?.closest('[hidden], [inert]'))
          trigger?.focus({ preventScroll: true })
      }}
    >
      <PopoverTrigger
        render={
          <button
            ref={setTrigger}
            type="button"
            className={selectionTriggerClasses('property', 'dense')}
            data-testid="collaboration-project-create-add-collaborator"
            aria-expanded={open}
          />
        }
      >
        <Plus aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
        <span>{labels.addCollaborator}</span>
      </PopoverTrigger>
      <PopoverContent
        {...theme}
        container={modalContainer}
        anchor={trigger?.closest<HTMLElement>('[data-participant-field]') ?? trigger}
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className={`${theme.className ?? ''} collaboration-project-create-collaborator-menu`}
        data-testid="collaboration-project-create-collaborator-menu"
        aria-label={labels.addCollaborator}
        finalFocus="none"
      >
        {open && <PickerContent {...props} />}
      </PopoverContent>
    </Popover>
  )
}

function PickerContent({
  labels,
  people,
  excludedIds,
  agents,
  groups,
  searchUsers,
  onSelectPerson,
  onSelectAgent,
  onSelectGroup,
  groupAction,
}: Omit<PickerProps, 'open' | 'onOpenChange'>) {
  const searchInput = useRef<HTMLInputElement>(null)
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    searchInput.current = input
    input?.focus({ preventScroll: true })
  }, [])

  const [query, setQuery] = useState('')
  const [activeTab, setActiveTab] = useState<ParticipantTab>('members')
  const [requestedPage, setPage] = useState(0)
  const resource = useMemo(
    () =>
      query.trim() && searchUsers
        ? createAsyncResource(
            query,
            async () => {
              try {
                return {
                  users: await searchUsers(query.trim()),
                  failed: false,
                }
              } catch {
                return { users: [] as CollaborationUser[], failed: true }
              }
            },
            { delayMs: 180, refreshOnSubscribe: true }
          )
        : null,
    [query, searchUsers]
  )
  const snapshot = useSyncExternalStore(
    activeTab === 'members' && resource ? resource.subscribe : subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const response = snapshot.data
  const current = response !== undefined
  const failed = current && response.failed

  const term = query.trim().toLocaleLowerCase()
  const inAgents = activeTab === 'agents'
  const catalog = useMemo(() => {
    const names = inAgents
      ? new Map(agents.map(item => [item.id, item.name]))
      : new Map(people.map(item => [String(item.id), item.user_name]))
    const leaders = new Set<string>()
    const rows: Candidate[] = []
    const fields = (...values: (string | null | undefined)[]) =>
      values.map(value => value?.toLocaleLowerCase() ?? '')
    for (const group of groups) {
      if ((group.leader.kind === 'agent') !== inAgents) continue
      if (inAgents && !names.has(group.leader.id)) continue
      leaders.add(group.leader.id)
      const name = names.get(group.leader.id) ?? group.leader.name ?? ''
      rows.push({ lead: { group, name }, fields: fields(name, group.name, group.description) })
    }
    if (inAgents) {
      for (const agent of agents) {
        if (!leaders.has(agent.id)) rows.push({ agent, fields: fields(agent.name) })
      }
    } else {
      for (const person of people)
        rows.push({ person, fields: fields(person.user_name, person.email) })
    }
    return { rows, index: createAgentSearch(rows, item => item.fields) }
  }, [inAgents, agents, groups, people])
  const { data: index } = useAgentSearch(catalog.index, term)
  const remote = inAgents ? undefined : response?.users
  const results = useMemo(
    () =>
      createAsyncResource('picker-matches', signal => {
        const rows = term && index ? searchCandidates(index, term) : catalog.rows
        return matchCandidates(rows, term, excludedIds, remote ?? [], signal)
      }),
    [catalog, term, index, excludedIds, remote]
  )
  const local = useSyncExternalStore(
    !term || index ? results.subscribe : subscribeIdleResource,
    results.getSnapshot,
    results.getSnapshot
  )
  const loading = !local.settled || Boolean(!inAgents && term && searchUsers && !snapshot.settled)
  const matches = local.data ?? emptyMatches()
  const { users } = matches
  const count = users.length + matches.leads.length + matches.agents.length
  const pages = Math.ceil(count / pageSize)
  const page = Math.min(requestedPage, Math.max(0, pages - 1))
  const start = page * pageSize
  function visible<T>(items: T[], offset = 0) {
    return items.slice(Math.max(0, start - offset), Math.max(0, start + pageSize - offset))
  }
  const leads = visible(matches.leads, users.length).map(({ group, name }) => {
    const Icon = inAgents ? Bot : UserRound
    return (
      <ControlButton
        variant="unstyled"
        key={`group-${group.id}`}
        type="button"
        data-testid={`collaboration-project-create-group-${group.id}`}
        onClick={() => onSelectGroup(group.id)}
      >
        <Icon aria-hidden="true" />
        <span>
          <strong>{name || labels.groupLeader}</strong>
          <small>
            {labels.importGroupDescription} · {group.name}
          </small>
        </span>
      </ControlButton>
    )
  })
  const peopleSearchStatus =
    activeTab !== 'members' || !query.trim() || failed
      ? ''
      : loading
        ? labels.searchingPeople
        : users.length
          ? `${labels.availablePeople}: ${users.length}`
          : labels.noMatchingCollaborators
  const empty = (message: string) => (
    <div className="collaboration-project-create-collaborator-empty">
      <p>{query.trim() ? labels.noMatchingCollaborators : message}</p>
      <p>
        {activeTab === 'members' && !query.trim() && searchUsers
          ? labels.searchPeopleHint
          : labels.collaboratorsOptionalHint}
      </p>
    </div>
  )
  return (
    <div className="collaboration-project-collaborator-picker">
      <label className="collaboration-project-collaborator-search">
        <Search aria-hidden="true" />
        <ControlInput
          ref={focusSearch}
          data-testid="collaboration-project-create-people-search"
          value={query}
          aria-label={labels.searchCollaborators}
          placeholder={labels.searchCollaborators}
          onChange={event => {
            setPage(0)
            setQuery(event.target.value)
          }}
        />
      </label>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="collaboration-project-create-people-search-status"
      >
        {peopleSearchStatus}
      </p>
      <CollaborationParticipantsTabs
        className="collaboration-project-collaborator-tabs"
        ariaLabel={labels.collaborators}
        initialTab="members"
        onTabChange={tab => {
          setPage(0)
          setActiveTab(tab)
        }}
        tabOrder={['members', 'agents']}
        testIdPrefix="collaboration-project-create-collaborator"
        membersLabel={labels.availablePeople}
        agentsLabel={labels.availableAgents}
        groupsLabel={labels.availableAgents}
        groupsContent={null}
        membersContent={
          <>
            {loading && <p aria-hidden="true">{labels.searchingPeople}</p>}
            {failed && <p role="alert">{labels.peopleSearchFailed}</p>}
            {visible(users).map(user => (
              <ControlButton
                variant="unstyled"
                key={user.id}
                type="button"
                data-testid={`collaboration-project-create-member-${user.id}`}
                onClick={() => {
                  onSelectPerson(user)
                  searchInput.current?.focus({ preventScroll: true })
                  searchInput.current?.select()
                }}
              >
                <UserRound aria-hidden="true" />
                <span>
                  <strong>{user.user_name}</strong>
                  {user.email && <small>{user.email}</small>}
                </span>
              </ControlButton>
            ))}
            {!inAgents && leads}
            {!count && !loading && !failed && empty(labels.noAvailablePeople)}
          </>
        }
        agentsContent={
          <>
            {inAgents && leads}
            {visible(matches.agents, matches.leads.length).map(agent => (
              <ControlButton
                variant="unstyled"
                key={agent.id}
                type="button"
                data-testid={`collaboration-project-create-agent-${agent.id}`}
                onClick={() => onSelectAgent(agent.id)}
              >
                <Bot aria-hidden="true" />
                <span>
                  <strong>{agent.name}</strong>
                </span>
              </ControlButton>
            ))}
            {!count && !loading && empty(labels.noAvailableAgents)}
            {groupAction}
          </>
        }
      />

      <ListPagination
        page={page}
        pages={pages}
        testId="collaboration-project-create-collaborator-page"
        navigation={navigationMessages[labels.locale]}
        openPage={setPage}
      />
    </div>
  )
}
