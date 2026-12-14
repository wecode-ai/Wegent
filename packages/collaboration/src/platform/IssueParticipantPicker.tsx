import { TabsList, TabsRoot, TabsTab } from '../controls/Tabs'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
import { memo, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { Bot, Check, CircleUserRound, Search, Users, UserRound } from 'lucide-react'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import type { PersonalIssuesApi } from './personalIssuesApi'
import { usePersonalIssueTranslation } from './personalIssueMessages'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import { identifyParticipants, listIssueResources } from './issueParticipantDirectory'

import {
  participantLabel,
  participantNeedsIdentifier,
  type IssueParticipant,
} from './issueParticipants'

const emptyDirectory: IssueParticipant[] = []
const pageSize = 50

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
  loadedResources,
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
  loadedResources?: {
    kind: 'agent' | 'group'
    people: Map<string, IssueParticipant>
  }
}) {
  const t = usePersonalIssueTranslation()
  const pickerId = useId()
  const testId = (name: string) => (mode === 'assign' ? `delegate-${name}` : name)
  const [tab, setTab] = useState<IssueParticipant['kind']>(initialTab)
  const [query, updateQuery] = useState('')
  const [limit, setLimit] = useState(pageSize)
  const setQuery = (value: string) => {
    updateQuery(value)
    setLimit(pageSize)
  }
  const searchQuery = query.trim()
  const directoryQuery = tab === 'human' ? searchQuery : ''
  const [revision, setRevision] = useState(0)
  const requestKey = JSON.stringify([tab, directoryQuery, revision])
  const resource = useMemo(
    () =>
      createAsyncResource<IssueParticipant[]>(
        requestKey,
        async (signal): Promise<IssueParticipant[]> => {
          await Promise.resolve()
          signal.throwIfAborted()
          if (tab === 'human') {
            if (!directoryQuery) return []
            const page = await api.searchUsers(directoryQuery)
            return page.users.map(user => ({
              key: `human:${user.id}`,
              kind: 'human',
              id: user.id,
              name: user.user_name,
            }))
          }
          const candidates =
            loadedResources?.kind === tab
              ? loadedResources.people
              : await listIssueResources(collaborationApi, tab, userId, project)
          return [...candidates.values()]
        },
        { delayMs: tab === 'human' ? 200 : 0, refreshOnSubscribe: true }
      ),
    [api, collaborationApi, directoryQuery, tab, userId, requestKey, project, loadedResources]
  )
  const response = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const results = response.data ?? emptyDirectory
  const hasError = response.status === 'error'
  const busy = !response.settled
  const icon = (kind: IssueParticipant['kind']) =>
    kind === 'agent' ? Bot : kind === 'group' ? Users : UserRound
  const candidateWithIdentity = useMemo(
    () => identifyParticipants([...selected, ...results]),
    [selected, results]
  )
  const displayed = useMemo(() => {
    if (mode !== 'assign') return selected
    const eligible = new Set(results.map(person => person.key))
    return selected.filter(person => person.kind === 'human' || eligible.has(person.key))
  }, [mode, selected, results])
  const known = useMemo(() => new Set(displayed.map(person => person.key)), [displayed])
  const normalizedQuery = searchQuery.toLocaleLowerCase()
  const candidates = useMemo(
    () =>
      results.filter(
        person =>
          person.key !== `human:${userId}` &&
          (!normalizedQuery ||
            participantLabel(candidateWithIdentity(person), [])
              .toLocaleLowerCase()
              .includes(normalizedQuery))
      ),
    [candidateWithIdentity, normalizedQuery, results, userId]
  )
  const unselected = useMemo(
    () => candidates.filter(person => !known.has(person.key)),
    [candidates, known]
  )
  const personRow = (person: IssueParticipant, checked: boolean) => {
    const owner = person.key === `human:${ownerId}`
    const responsible = person.key === assigneeKey
    const candidate = candidateWithIdentity(person)
    const label = participantLabel(candidate, [], {
      id: userId,
      name: t('personalHome.me'),
    })
    const identified = participantNeedsIdentifier(candidate, [], userId)
    const assigning = mode === 'assign'
    const marked = assigning ? responsible : checked
    const Icon = icon(person.kind)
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
                    : [...selected, candidateWithIdentity(person)]
                )
          }
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm md:min-h-8"
        >
          <Icon className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{identified ? person.name : label}</span>
          {identified && <span className="shrink-0 text-text-secondary"> · #{person.id}</span>}
          {marked && <Check className="size-4 shrink-0" aria-hidden="true" />}
        </ControlButton>
        {checked && mode === 'manage' && (
          <ControlButton
            variant="unstyled"
            type="button"
            disabled={disabled}
            aria-pressed={responsible}
            aria-label={t(responsible ? 'taskIssueShare.assignee' : 'taskIssueShare.assignPerson', {
              name: label,
            })}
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
  }
  const statusMessage = hasError
    ? ''
    : busy
      ? t('issue_creation.participants_loading')
      : candidates.length
        ? t('issue_creation.participant_results', { count: candidates.length })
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
            if (kind !== 'human' && kind !== 'agent' && kind !== 'group') return
            setTab(kind)
            setQuery('')
          }}
        >
          <TabsList appearance="surface" aria-label={t('issue_creation.participant_type')}>
            {(['human', 'agent', 'group'] as const).map(kind => (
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
        {displayed.length > 0 && <ul>{displayed.map(person => personRow(person, true))}</ul>}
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
              statusMessage && (busy || (!hasError && !candidates.length))
                ? 'py-2 text-sm text-text-secondary'
                : 'sr-only'
            }
          >
            {statusMessage}
          </p>
          {mode !== 'assign' && !hasError && !busy && unselected.length > 1 && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-participants-select-results"
              disabled={disabled}
              onClick={() => onChange([...selected, ...unselected.map(candidateWithIdentity)])}
              className="min-h-11 rounded-md px-2 text-sm text-text-secondary hover:bg-muted md:min-h-8"
            >
              {t('taskIssueShare.selectParticipants', {
                count: unselected.length,
              })}
            </ControlButton>
          )}
          {!hasError && !busy && (
            <>
              <ul>{unselected.slice(0, limit).map(person => personRow(person, false))}</ul>
              {unselected.length > limit && (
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
