import { TabsList, TabsRoot, TabsTab } from '../controls/Tabs'
import { SegmentedControl } from '../controls/SegmentedControl'
import { TextField as ControlInput } from '../controls/TextField'
import { useChoiceSearch } from '../controls/choiceSearch'
import { Button as ControlButton } from '../markdown/Button'
import { memo, useCallback, useId, useMemo, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Bot, Check, CircleUserRound, Search, UserRound } from 'lucide-react'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import type { PersonalIssuesApi } from './personalIssuesApi'
import { usePersonalIssueTranslation } from './personalIssueMessages'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import {
  identifyParticipants,
  createIssueDirectory,
  type IssueResourceCandidate,
} from './issueParticipantDirectory'

import {
  participantLabel,
  participantNeedsIdentifier,
  type IssueParticipant,
} from './issueParticipants'

const emptyDirectory = new Map<string, IssueResourceCandidate>()
const noPeople: IssueParticipant[] = []
const pageSize = 50

const searchFields = (person: IssueResourceCandidate) => [
  participantLabel(person, []),
  person.group?.leader.name,
]

function useParticipantCatalog(
  directory: ReadonlyMap<string, IssueResourceCandidate>,
  selected: IssueParticipant[],
  kind: IssueParticipant['kind'],
  userId: number
) {
  // Selecting a directory row cannot change its name conflicts. Only people
  // absent from the directory or saved under a different name can add one.
  const external = useMemo(
    () =>
      selected.filter(
        person => person.kind === kind && directory.get(person.key)?.name !== person.name
      ),
    [directory, kind, selected]
  )
  const others = external.length ? external : noPeople
  const { candidates, positions, identify } = useMemo(() => {
    const identify = identifyParticipants([...directory.values(), ...others])
    const candidates: IssueResourceCandidate[] = []
    const positions = new Map<string, number>()
    const self = `human:${userId}`
    for (const person of directory.values()) {
      if (person.key === self) continue
      positions.set(person.key, candidates.length)
      candidates.push(identify(person))
    }
    return { candidates, positions, identify }
  }, [directory, others, userId])
  return useMemo(() => {
    const identifySelected = identifyParticipants(selected)
    const ids = new Set<number>()
    for (const person of selected) {
      const position = positions.get(person.key)
      if (position !== undefined) ids.add(position)
    }
    return {
      candidates,
      picked:
        ids.size === candidates.length
          ? candidates
          : [...ids].sort((a, b) => a - b).map(id => candidates[id]),
      candidateWithIdentity: (person: IssueParticipant) =>
        person.kind === kind ? identify(person) : identifySelected(person),
    }
  }, [candidates, positions, identify, selected, kind])
}

// Both lists have the same directory order. Skip a run of selected results
// by binary search, even if the entire first page has already been selected.
function unselectedPage<T>(matches: readonly T[], picked: readonly T[], limit: number) {
  const page: T[] = []
  let skipped = 0
  const size = Math.min(limit, matches.length - picked.length)
  for (let i = 0; i < size; i++) {
    if (matches[i + skipped] === picked[skipped]) {
      let end = picked.length
      while (skipped < end) {
        const mid = Math.floor((skipped + end) / 2)
        if (matches[i + mid] === picked[mid]) skipped = mid + 1
        else end = mid
      }
    }
    page.push(matches[i + skipped])
  }
  return page
}

function useParticipantResults(
  { candidates, picked }: ReturnType<typeof useParticipantCatalog>,
  query: string,
  limit: number
) {
  const allPicked = picked === candidates
  const index = useChoiceSearch(candidates, searchFields, !!query)
  const selection = useChoiceSearch(allPicked ? undefined : picked, searchFields, !!query)
  const matches = query ? index.find(query) : candidates
  const chosen = allPicked ? matches : query ? selection.find(query) : picked
  return {
    total: matches.length,
    page: unselectedPage(matches, chosen, limit),
    remaining: matches.length - chosen.length,
    selectResults: () => {
      const known = new Set(chosen)
      return matches.filter(person => !known.has(person))
    },
    pending: index.pending || selection.pending,
    failed: index.failed || selection.failed,
  }
}

export const IssueParticipantPicker = memo(IssueParticipantDirectory)

function IssueParticipantDirectory({
  api,
  collaborationApi,
  selected,
  onChange,
  assigneeKey,
  onAssign,
  ownerId,
  disabled,
  userId,
  mode = 'manage',
  initialTab = 'human',
  project,
  resolvingProject = false,
  directory: sharedDirectory,
}: {
  api: PersonalIssuesApi
  collaborationApi?: SharedWorkspaceApi
  selected: IssueParticipant[]
  onChange(people: IssueParticipant[]): void
  assigneeKey: string
  onAssign(person: IssueParticipant | null): void
  ownerId: number
  disabled: boolean
  userId: number
  mode?: 'manage' | 'assign' | 'invite'
  initialTab?: IssueParticipant['kind']
  project?: CollaborationProject
  resolvingProject?: boolean
  directory?: ReturnType<typeof createIssueDirectory>
}) {
  const t = usePersonalIssueTranslation()
  const pickerId = useId()
  const testId = (name: string) => (mode === 'assign' ? `delegate-${name}` : name)
  const directory = useMemo(
    () => sharedDirectory ?? createIssueDirectory(collaborationApi, userId, project),
    [sharedDirectory, collaborationApi, userId, project]
  )
  const [kind, setKind] = useState<IssueParticipant['kind']>(initialTab)
  const tab = kind === 'human' ? 'human' : 'agent'
  const [query, updateQuery] = useState('')
  const [limit, setLimit] = useState(pageSize)
  const setQuery = (value: string) => {
    updateQuery(value)
    setLimit(pageSize)
  }
  const searchQuery = query.trim()
  const directoryQuery = tab === 'human' ? searchQuery : ''
  const [revision, setRevision] = useState(0)
  const requestKey = `${kind}:${revision}:${directoryQuery}`
  const resource = useMemo(
    () =>
      createAsyncResource<Map<string, IssueResourceCandidate>>(
        requestKey,
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          if (kind !== 'human') return directory.list(kind)
          if (!directoryQuery) return emptyDirectory
          const page = await api.searchUsers(directoryQuery)
          return new Map(
            page.users.map(user => {
              const key = `human:${user.id}`
              return [key, { key, kind: 'human' as const, id: user.id, name: user.user_name }]
            })
          )
        },
        { delayMs: kind === 'human' ? 200 : 0, refreshOnSubscribe: true }
      ),
    [api, directoryQuery, kind, requestKey, directory]
  )
  // An unresolved project must never query the independent agent catalog.
  const waiting = tab === 'agent' && resolvingProject
  const response = useSyncExternalStore(
    waiting ? subscribeIdleResource : resource.subscribe,
    waiting ? getIdleResourceSnapshot : resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const eligible = response.data ?? emptyDirectory
  const catalog = useParticipantCatalog(eligible, selected, kind, userId)
  const results = useParticipantResults(catalog, searchQuery.toLocaleLowerCase(), limit)
  const hasError = response.status === 'error' || results.failed
  const busy = !response.settled || results.pending
  const displayed = useMemo(() => {
    if (mode !== 'assign') return selected
    return selected.filter(person => person.kind === 'human' || eligible.has(person.key))
  }, [mode, selected, eligible])
  const personRow = useCallback(
    (person: IssueParticipant, checked: boolean) => {
      const owner = person.key === `human:${ownerId}`
      const responsible = person.key === assigneeKey
      const current = eligible.get(person.key)
      const candidate = catalog.candidateWithIdentity(current ?? person)
      const name = participantLabel(candidate, [], { id: userId, name: t('personalHome.me') })
      const lead = current?.group?.leader
      const team = person.kind === 'group' && t('issue_creation.participant_group')
      const detail = lead
        ? `${team} · ${t('issue_creation.team_lead', { name: lead.name || `#${lead.id}` })}`
        : team
      const label = detail ? `${name} · ${detail}` : name
      const identified = participantNeedsIdentifier(candidate, [], userId)
      const assigning = mode === 'assign'
      const marked = assigning ? responsible : checked
      const Icon = (lead?.kind ?? person.kind) === 'human' ? UserRound : Bot
      return (
        <li key={person.key} className="flex min-w-0 items-center rounded-md hover:bg-muted/50">
          <ControlButton
            variant="unstyled"
            type="button"
            disabled={disabled || (!assigning && (owner || (mode === 'invite' && responsible)))}
            aria-pressed={marked}
            data-testid={
              assigning
                ? `independent-issue-assign-${person.key}`
                : owner && ownerId === userId
                  ? 'issue-participant-self'
                  : checked
                    ? `issue-participant-remove-${person.key}`
                    : person.kind === 'human'
                      ? `independent-issue-invite-${person.id}`
                      : `issue-participant-invite-${person.key}`
            }
            aria-label={
              !assigning && checked && !owner && !(mode === 'invite' && responsible)
                ? t('independentIssues.removePerson', { name: label })
                : label
            }
            onClick={() =>
              assigning
                ? onAssign(candidate)
                : onChange(
                    checked
                      ? selected.filter(item => item.key !== person.key)
                      : [...selected, candidate]
                  )
            }
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm md:min-h-8"
          >
            <Icon className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{identified ? candidate.name : name}</span>
              {detail && (
                <span className="block truncate text-xs text-text-secondary">{detail}</span>
              )}
            </span>
            {identified && <span className="shrink-0 text-text-secondary"> · #{person.id}</span>}
            {marked && <Check className="size-4 shrink-0" aria-hidden="true" />}
          </ControlButton>
          {checked && mode === 'manage' && (
            <ControlButton
              variant="unstyled"
              type="button"
              disabled={disabled}
              aria-pressed={responsible}
              aria-label={t(
                responsible ? 'taskIssueShare.assignee' : 'taskIssueShare.assignPerson',
                {
                  name: label,
                }
              )}
              title={t(responsible ? 'taskIssueShare.assignee' : 'taskIssueShare.assignPerson', {
                name: label,
              })}
              data-testid={`issue-participant-assignee-${person.key}`}
              onClick={() => onAssign(responsible ? null : person)}
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md px-1 text-text-muted hover:bg-muted aria-pressed:text-text-primary md:min-h-8 md:min-w-8"
            >
              <CircleUserRound
                className={`size-4 ${responsible ? 'rounded-full bg-text-primary text-background' : ''}`}
                aria-hidden="true"
              />
              {responsible && (
                <span className="whitespace-nowrap text-xs">{t('independentIssues.assignee')}</span>
              )}
            </ControlButton>
          )}
        </li>
      )
    },
    [
      ownerId,
      assigneeKey,
      eligible,
      catalog,
      t,
      userId,
      mode,
      disabled,
      onAssign,
      onChange,
      selected,
    ]
  )
  const selectedRows = useMemo(
    () => displayed.length > 0 && <ul>{displayed.map(person => personRow(person, true))}</ul>,
    [displayed, personRow]
  )
  const statusMessage = hasError
    ? ''
    : busy
      ? t('issue_creation.participants_loading')
      : results.total
        ? t('issue_creation.participant_results', { count: results.total })
        : tab === 'human' && !searchQuery
          ? ''
          : t('issue_creation.no_participants')
  return (
    <section
      data-testid={testId('issue-participants')}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2"
      aria-label={t('independentIssues.participants')}
    >
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
        <TabsRoot
          value={tab}
          onValueChange={kind => {
            if (kind !== 'human' && kind !== 'agent') return
            setKind(kind)
            setQuery('')
          }}
        >
          <TabsList appearance="surface" aria-label={t('issue_creation.participant_type')}>
            {(['human', 'agent'] as const).map(kind => (
              <TabsTab
                key={kind}
                value={kind}
                appearance="surface"
                disabled={disabled}
                id={`${pickerId}-${kind}-tab`}
                data-testid={testId(`issue-participant-tab-${kind}`)}
                className="min-h-11 rounded-md px-3 text-sm aria-selected:bg-muted md:min-h-8"
              >
                {t(`issue_creation.participant_${kind}`)}
              </TabsTab>
            ))}
          </TabsList>
        </TabsRoot>
        {kind !== 'human' && directory.supportsTeams && (
          <SegmentedControl
            className="min-w-0 md:w-full"
            label={t('issue_creation.agent_mode')}
            value={kind}
            disabled={disabled}
            options={[
              {
                value: 'agent',
                label: t('issue_creation.agent_solo'),
                testId: testId('issue-participant-solo'),
              },
              {
                value: 'group',
                label: t('issue_creation.participant_group'),
                testId: testId('issue-participant-tab-group'),
              },
            ]}
            onChange={value => {
              setKind(value)
              setLimit(pageSize)
            }}
          />
        )}
        <label className="issue-participant-search flex min-w-0 items-center gap-2 rounded-md border border-border px-2 keyboard:focus-within:border-focus keyboard:focus-within:ring-1 keyboard:focus-within:ring-focus">
          <Search className="h-4 w-4 shrink-0 text-text-muted" />
          <ControlInput
            appearance="plain"
            disabled={disabled}
            value={query}
            data-testid={testId('independent-issue-search-people')}
            aria-label={t('issue_creation.search_participants')}
            aria-describedby={`${pickerId}-status`}
            placeholder={t('issue_creation.search_participants')}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (isImeComposingEvent(event)) {
                event.stopPropagation()
                return
              }
              if (event.key === 'Enter') event.preventDefault()
            }}
            className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-text-secondary md:min-h-8"
          />
        </label>
        {selectedRows}
        <div
          id={`${pickerId}-panel`}
          role="tabpanel"
          aria-labelledby={`${pickerId}-${tab}-tab`}
          className="max-h-48 overflow-y-auto"
        >
          {hasError && (
            <div role="alert" className="text-sm text-destructive">
              {t('issue_creation.participants_load_failed')}
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={testId('issue-participant-retry')}
                onClick={() => setRevision(v => v + 1)}
                className="ml-2 inline-flex min-h-11 min-w-11 items-center justify-center rounded-md underline md:min-h-8"
              >
                {t('independentIssues.retry')}
              </ControlButton>
            </div>
          )}
          <p
            id={`${pickerId}-status`}
            data-testid={testId('issue-participant-results-status')}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={
              statusMessage && (busy || (!hasError && !results.total))
                ? 'py-2 text-sm text-text-secondary'
                : 'sr-only'
            }
          >
            {statusMessage}
          </p>
          {mode !== 'assign' && !hasError && !busy && results.remaining > 1 && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-participants-select-results"
              disabled={disabled}
              onClick={() => onChange([...selected, ...results.selectResults()])}
              className="min-h-11 rounded-md px-2 text-sm text-text-secondary hover:bg-muted md:min-h-8"
            >
              {t('taskIssueShare.selectParticipants', { count: results.remaining })}
            </ControlButton>
          )}
          {!hasError && !busy && (
            <>
              <ul>{results.page.map(person => personRow(person, false))}</ul>
              {results.remaining > limit && (
                <ControlButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={testId('issue-participants-more')}
                  onClick={() => setLimit(count => count + pageSize)}
                >
                  {t('personalHome.loadMore')}
                </ControlButton>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
