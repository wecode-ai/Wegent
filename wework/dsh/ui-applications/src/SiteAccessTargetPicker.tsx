import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Search, X } from 'lucide-react'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { AvatarMark } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ApiError } from '@/api/http'
import type { SiteAccessDepartment, SiteDepartmentCount, SitesApi } from '@/api/sites'
import { useTranslation } from '@/hooks/useTranslation'
import { useEscapeKey } from '@wegent/collaboration/dom-events'
import { SiteAccessDepartmentTree } from './SiteAccessDepartmentTree'
import { departmentLabel } from './siteAccessDepartment'

const PAGE_SIZE = 20
const CHIP_PAGE_SIZE = 24

interface SelectionProps {
  subjects: readonly string[]
  departments: Record<string, string>
  departmentSharing: boolean
  disabled: boolean
  onMember(username: string): void
  onMembers(usernames: string[], checked: boolean): void
  onLoadMembers(load: (signal: AbortSignal) => Promise<string[]>): Promise<void>
  onDepartment(id: string, name: string): void
  onClear(): void
}

interface PickerProps extends SelectionProps {
  api: SitesApi
}

export function SiteAccessTargetPicker(props: PickerProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-background">
      <DirectoryPicker {...props} />
      <Selection {...props} />
    </div>
  )
}

function DirectoryPicker(props: PickerProps) {
  const { t } = useTranslation('sites')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<SiteAccessDepartment>()
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const input = useRef<HTMLInputElement>(null)
  const scope = useRef<HTMLDivElement>(null)
  const search = query.trim()
  function clearSearch() {
    setQuery('')
    input.current?.focus()
  }
  function openDepartment(group: SiteAccessDepartment) {
    setActive(group)
    setCollapsed(previous => {
      const next = new Set(previous)
      let parent = group.name.lastIndexOf('/')
      while (parent > 0) {
        next.delete(group.name.slice(0, parent))
        parent = group.name.lastIndexOf('/', parent - 1)
      }
      return next
    })
  }
  function toggleBranch(path: string) {
    setCollapsed(previous => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  useEscapeKey(clearSearch, Boolean(query), scope)
  return (
    <div
      ref={scope}
      onKeyDownCapture={event => {
        if (query && event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          clearSearch()
        }
      }}
    >
      <div className="relative border-b border-border p-3">
        <Search
          className="pointer-events-none absolute start-6 top-1/2 size-4 -translate-y-1/2 text-text-secondary"
          aria-hidden="true"
        />
        <TextField
          ref={input}
          value={query}
          disabled={props.disabled}
          maxLength={100}
          aria-label={t('access_search_targets')}
          placeholder={t('access_search_targets')}
          data-testid="site-access-search"
          className="min-h-11 w-full bg-surface ps-9 pe-11 md:min-h-10"
          onChange={event => setQuery(event.target.value)}
        />
        {query && (
          <Button
            type="button"
            variant="ghost"
            className="absolute end-3 top-1/2 size-11 -translate-y-1/2 md:size-9"
            aria-label={t('access_clear_search')}
            data-testid="site-access-clear-search"
            onClick={clearSearch}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      <div hidden={Boolean(search)}>
        <DepartmentBrowser
          {...props}
          active={active}
          collapsed={collapsed}
          onOpen={openDepartment}
          onToggleBranch={toggleBranch}
          visible={!search}
        />
      </div>
      {search && (
        <SearchResults
          key={search}
          {...props}
          query={search}
          onOpen={group => {
            openDepartment(group)
            clearSearch()
          }}
        />
      )}
    </div>
  )
}

const EMPTY_GROUPS: SiteAccessDepartment[] = []

function useDepartments(
  api: SitesApi,
  query: string,
  page: number,
  enabled: boolean,
  parent?: string
) {
  const resource = useMemo(
    () =>
      createAsyncResource(
        String(page),
        signal => api.searchAccessDepartments(query, page, signal, parent),
        { delayMs: query ? 180 : 0 }
      ),
    [api, query, page, parent]
  )
  const result = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  return {
    resource,
    result,
    groups: result.data?.items ?? EMPTY_GROUPS,
    next: (result.data?.total ?? 0) > page * PAGE_SIZE,
  }
}

function useDepartmentCounts(
  selection: PickerProps,
  groups: SiteAccessDepartment[],
  enabled: boolean
) {
  const { api, departments, subjects } = selection
  const resource = useMemo(
    () =>
      createAsyncResource(
        'department-counts',
        signal =>
          api.previewDepartmentSelection(
            groups.map(group => String(group.id)),
            Object.keys(departments),
            subjects,
            signal
          ),
        { delayMs: 120 }
      ),
    [api, departments, groups, subjects]
  )
  const result = useSyncExternalStore(
    enabled && groups.length ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  const counts = useMemo(() => new Map(result.data?.map(row => [row.id, row])), [result.data])
  return { counts, result, resource }
}

function departmentCheck(
  group: SiteAccessDepartment,
  selected: Record<string, string>,
  counts: ReadonlyMap<number, SiteDepartmentCount>
) {
  if (Object.hasOwn(selected, String(group.id)) || counts.get(group.id)?.covered) return true
  return (counts.get(group.id)?.selected ?? 0) > 0 ? ('indeterminate' as const) : false
}

function DepartmentBrowser({
  active,
  collapsed,
  onOpen,
  onToggleBranch,
  visible,
  ...selection
}: PickerProps & {
  active?: SiteAccessDepartment
  collapsed: ReadonlySet<string>
  onOpen(group: SiteAccessDepartment): void
  onToggleBranch(path: string): void
  visible: boolean
}) {
  const { t } = useTranslation('sites')
  const [page, setPage] = useState(1)
  const { resource, result, groups, next } = useDepartments(
    selection.api,
    '',
    page,
    selection.departmentSharing
  )
  const treeGroups = useMemo(
    () => (active && !groups.some(group => group.id === active.id) ? [...groups, active] : groups),
    [active, groups]
  )
  const {
    counts,
    result: stats,
    resource: statsResource,
  } = useDepartmentCounts(selection, treeGroups, visible && selection.departmentSharing)
  const selected = useMemo(() => new Set(selection.subjects), [selection.subjects])
  if (!selection.departmentSharing) return null
  return (
    <div className="grid min-w-0 md:h-[clamp(13rem,calc(92dvh-34rem),24rem)] md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <div
        className="max-h-40 min-w-0 overflow-y-auto border-b border-border p-2 md:max-h-none md:border-b-0 md:border-e"
        aria-label={t('access_departments')}
        role="region"
      >
        <SearchStatus
          scope="departments"
          status={result.status}
          empty={!treeGroups.length}
          retry={resource.reload}
        />
        {stats.status === 'error' && (
          <SearchStatus
            scope="department_counts"
            status="error"
            empty={false}
            retry={statsResource.reload}
          />
        )}
        <SiteAccessDepartmentTree
          groups={treeGroups}
          active={active}
          collapsed={collapsed}
          selected={selection.departments}
          counts={counts}
          canSelectDepartments={selection.departmentSharing}
          disabled={selection.disabled}
          onOpen={onOpen}
          onToggleBranch={onToggleBranch}
          onToggle={selection.onDepartment}
        />
        {(page > 1 || next) && (
          <Pagination
            scope="departments"
            previous={page > 1}
            next={next}
            disabled={selection.disabled}
            move={direction => setPage(page + direction)}
          />
        )}
      </div>
      <div
        className="max-h-64 min-w-0 overflow-y-auto p-3 md:max-h-none"
        role="region"
        aria-label={t('access_people')}
      >
        {visible && active ? (
          <DepartmentMembers
            key={active.id}
            {...selection}
            department={active}
            selected={selected}
            count={counts.get(active.id)}
            onOpen={onOpen}
          />
        ) : (
          <p className="px-1 py-2 text-sm text-text-secondary">{t('access_choose_department')}</p>
        )}
      </div>
    </div>
  )
}

function SearchResults({
  query,
  onOpen,
  ...selection
}: PickerProps & { query: string; onOpen(group: SiteAccessDepartment): void }) {
  const { t } = useTranslation('sites')
  const [page, setPage] = useState(1)
  const { resource, result, groups, next } = useDepartments(
    selection.api,
    query,
    page,
    selection.departmentSharing
  )
  const { counts } = useDepartmentCounts(selection, groups, selection.departmentSharing)
  return (
    <div
      className="max-h-[46dvh] space-y-3 overflow-y-auto p-3"
      data-testid="site-access-search-results"
    >
      {selection.departmentSharing && (
        <section aria-label={t('access_departments')}>
          <h3 className="px-1 text-xs font-medium text-text-secondary">
            {t('access_departments')}
          </h3>
          <SearchStatus
            scope="departments"
            status={result.status}
            empty={!groups.length}
            retry={resource.reload}
          />
          {groups.map(group => {
            const name = departmentLabel(group)
            const inherited =
              Boolean(counts.get(group.id)?.covered) &&
              !Object.hasOwn(selection.departments, String(group.id))
            return (
              <div className="flex min-h-11 items-center gap-2 px-1" key={group.id}>
                <Checkbox
                  checked={departmentCheck(group, selection.departments, counts)}
                  disabled={selection.disabled || inherited}
                  aria-label={t('access_toggle_department', { name })}
                  data-testid={'site-access-search-department-' + group.id}
                  onCheckedChange={() => selection.onDepartment(String(group.id), name)}
                />
                <span className="min-w-0 flex-1 break-words text-sm">
                  <Highlight value={name} query={query} />
                  {name !== group.name && (
                    <span className="block text-xs text-text-secondary">
                      <Highlight value={group.name} query={query} />
                    </span>
                  )}
                </span>
                <Button
                  variant="ghost"
                  type="button"
                  data-testid={'site-access-view-department-' + group.id}
                  onClick={() => onOpen(group)}
                >
                  {t('access_view_members')}
                </Button>
              </div>
            )
          })}
          {(page > 1 || next) && (
            <Pagination
              scope="departments"
              previous={page > 1}
              next={next}
              disabled={selection.disabled}
              move={direction => setPage(page + direction)}
            />
          )}
        </section>
      )}
      <PeopleResults {...selection} query={query} />
    </div>
  )
}

function Highlight({ value, query }: { value: string; query: string }) {
  const start = query ? value.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (start < 0) return value
  const end = start + query.length
  return (
    <>
      {value.slice(0, start)}
      <mark className="rounded bg-focus/20 text-text-primary">{value.slice(start, end)}</mark>
      {value.slice(end)}
    </>
  )
}

function PeopleResults({
  api,
  query,
  subjects,
  disabled,
  onMember,
  onMembers,
}: PickerProps & { query: string }) {
  const { t } = useTranslation('sites')
  const resource = useMemo(
    () => createAsyncResource(query, signal => api.searchUsers(query, signal), { delayMs: 180 }),
    [api, query]
  )
  const result = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const selected = useMemo(() => new Set(subjects), [subjects])
  const people = result.status === 'ready' ? (result.data ?? []) : []
  const names = people.map(person => person.user_name)
  const allSelected = names.every(name => selected.has(name))
  return (
    <section aria-label={t('access_people')}>
      <div className="flex items-center justify-between gap-2 px-1">
        <h3 className="text-xs font-medium text-text-secondary">{t('access_people')}</h3>
        {names.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={disabled}
            data-testid="site-access-search-select-people"
            onClick={() => onMembers(names, !allSelected)}
          >
            {t(allSelected ? 'access_search_deselect_people' : 'access_search_select_people', {
              count: names.length,
            })}
          </Button>
        )}
      </div>
      <SearchStatus
        scope="people"
        status={result.status}
        empty={!people.length}
        retry={resource.reload}
      />
      {people.map(user => (
        <MemberRow
          key={user.id}
          username={user.user_name}
          subtitle={user.email}
          query={query}
          checked={selected.has(user.user_name)}
          disabled={disabled}
          onMember={onMember}
        />
      ))}
    </section>
  )
}

function DepartmentMembers({
  api,
  department,
  selected,
  departments,
  departmentSharing,
  disabled,
  onMember,
  onMembers,
  onDepartment,
  onLoadMembers,
  onOpen,
  count,
}: PickerProps & {
  department: SiteAccessDepartment
  selected: ReadonlySet<string>
  onOpen(group: SiteAccessDepartment): void
  count?: SiteDepartmentCount
}) {
  const { t } = useTranslation('sites')
  const [query, setQuery] = useState('')
  const id = String(department.id)
  const name = departmentLabel(department)
  const covered = Boolean(count?.covered) || Object.hasOwn(departments, id)
  const inherited = covered && !Object.hasOwn(departments, id)
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 break-all text-xs text-text-secondary" aria-label={name}>
          {department.name.split('/').slice(0, -1).concat(name).join(' / ')}
        </h3>
      </div>
      {(departmentSharing || Object.hasOwn(departments, id)) && (
        <label className="mt-2 flex min-h-12 cursor-pointer items-center gap-1 rounded-lg bg-focus/15 p-2">
          <Checkbox
            checked={covered || (count?.selected ? 'indeterminate' : false)}
            disabled={disabled || inherited}
            aria-label={t('access_select_department')}
            data-testid="site-access-roster-select-department"
            onCheckedChange={() => onDepartment(id, name)}
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium">{t('access_select_department')}</span>
            <span className="block text-xs text-text-secondary">
              {t(inherited ? 'access_department_inherited' : 'access_department_grant_hint')}
            </span>
          </span>
        </label>
      )}
      <ChildDepartments api={api} department={department} onOpen={onOpen} disabled={disabled} />
      <TextField
        density="compact"
        value={query}
        disabled={disabled}
        maxLength={100}
        aria-label={t('access_search_department_members')}
        placeholder={t('access_search_department_members')}
        data-testid="site-access-member-search"
        className="mb-1 mt-2 min-h-11 w-full md:min-h-8"
        onChange={event => setQuery(event.target.value)}
      />
      <Roster
        key={query.trim()}
        api={api}
        name={department.name}
        query={query.trim()}
        selected={selected}
        disabled={disabled}
        covered={covered}
        onMember={onMember}
        onMembers={onMembers}
        onLoadMembers={onLoadMembers}
      />
    </>
  )
}

function ChildDepartments({
  api,
  department,
  onOpen,
  disabled,
}: {
  api: SitesApi
  department: SiteAccessDepartment
  onOpen(group: SiteAccessDepartment): void
  disabled: boolean
}) {
  const { t } = useTranslation('sites')
  const [page, setPage] = useState(1)
  const { resource, result, groups, next } = useDepartments(api, '', page, true, department.name)
  if (result.status === 'error')
    return <SearchStatus scope="children" status="error" empty={false} retry={resource.reload} />
  if (!groups.length) return null
  return (
    <section className="mt-2" aria-label={t('access_child_departments')}>
      <h4 className="text-xs font-medium text-text-secondary">{t('access_child_departments')}</h4>
      <div className="flex flex-wrap gap-1">
        {groups.map(group => (
          <Button
            key={group.id}
            variant="ghost"
            type="button"
            disabled={disabled}
            data-testid={'site-access-child-department-' + group.id}
            onClick={() => onOpen(group)}
          >
            {departmentLabel(group)}
          </Button>
        ))}
      </div>
      {(page > 1 || next) && (
        <Pagination
          scope="children"
          previous={page > 1}
          next={next}
          disabled={disabled}
          move={direction => setPage(page + direction)}
        />
      )}
    </section>
  )
}

function Roster({
  api,
  name,
  query,
  selected,
  disabled,
  covered,
  onMember,
  onMembers,
  onLoadMembers,
}: Pick<PickerProps, 'api' | 'disabled' | 'onMember' | 'onMembers' | 'onLoadMembers'> & {
  name: string
  query: string
  selected: ReadonlySet<string>
  covered: boolean
}) {
  const { t } = useTranslation('sites')
  const [cursors, setCursors] = useState([0])
  const after = cursors.at(-1) ?? 0
  const resource = useMemo(
    () =>
      createAsyncResource(
        String(after),
        signal => api.listAccessDepartmentMembers(name, query, after, signal),
        { delayMs: query ? 180 : 0 }
      ),
    [api, name, query, after]
  )
  const result = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const members = result.status === 'ready' ? (result.data?.slice(0, PAGE_SIZE) ?? []) : []
  const usernames = members.map(member => member.user_name)
  const last = members.at(-1)
  const nextPage = result.status === 'ready' && (result.data?.length ?? 0) > PAGE_SIZE
  const paged = cursors.length > 1 || nextPage
  const allSelected = usernames.every(username => selected.has(username))
  return (
    <>
      <div className="flex min-h-8 items-center justify-between gap-2 px-1">
        <h4 className="text-xs font-medium text-text-secondary">
          {t(
            !query && !paged && result.status === 'ready'
              ? 'access_direct_department_member_count'
              : 'access_direct_department_members',
            { count: members.length }
          )}
        </h4>
        {last && !covered && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={disabled}
            data-testid="site-access-members-select-page"
            onClick={() => {
              if (paged) {
                void onLoadMembers(signal =>
                  api.listAllAccessDepartmentMembers(name, query, signal)
                )
              } else onMembers(usernames, !allSelected)
            }}
          >
            {t(
              paged
                ? 'access_toggle_roster'
                : allSelected
                  ? 'access_deselect_all'
                  : 'access_select_all'
            )}
          </Button>
        )}
      </div>
      <SearchStatus
        scope="roster"
        status={result.status}
        empty={!last}
        retry={resource.reload}
        forbidden={result.error instanceof ApiError && result.error.status === 403}
      />
      {members.map(member => (
        <MemberRow
          key={member.id}
          username={member.user_name}
          checked={covered || selected.has(member.user_name)}
          disabled={disabled || covered}
          query={query}
          onMember={onMember}
        />
      ))}
      {paged && (
        <Pagination
          scope="members"
          previous={cursors.length > 1}
          next={nextPage}
          disabled={disabled}
          move={direction => {
            if (direction < 0) setCursors(cursors.slice(0, -1))
            else if (last) setCursors([...cursors, last.id])
          }}
        />
      )}
    </>
  )
}

function MemberRow({
  username,
  subtitle,
  query = '',
  checked,
  disabled,
  onMember,
}: {
  username: string
  subtitle?: string | null
  query?: string
  checked: boolean
  disabled: boolean
  onMember(username: string): void
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-1 text-sm hover:bg-surface md:min-h-10">
      <Checkbox
        aria-label={username}
        checked={checked}
        disabled={disabled}
        data-testid={'site-access-member-select-' + username}
        onCheckedChange={() => onMember(username)}
      />
      <span aria-hidden="true">
        <AvatarMark name={username} index={username.codePointAt(0) ?? 0} />
      </span>
      <span className="min-w-0 break-all">
        <span className="block font-medium">
          <Highlight value={username} query={query} />
        </span>
        {subtitle && (
          <span className="block text-xs text-text-secondary">
            <Highlight value={subtitle} query={query} />
          </span>
        )}
      </span>
    </label>
  )
}

function Selection({
  subjects,
  departments,
  disabled,
  onMember,
  onDepartment,
  onClear,
}: SelectionProps) {
  const { t } = useTranslation('sites')
  const groups = useMemo(() => Object.entries(departments), [departments])
  const [page, setPage] = useState(0)
  const size = groups.length + subjects.length
  const pageCount = Math.ceil(size / CHIP_PAGE_SIZE)
  const activePage = Math.min(page, Math.max(0, pageCount - 1))
  const start = activePage * CHIP_PAGE_SIZE
  const end = start + CHIP_PAGE_SIZE
  const hasSelection = size > 0
  return (
    <div className="border-t border-border p-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-xs text-text-secondary">{t('access_selected_targets')}</span>
        {hasSelection && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={disabled}
            data-testid="site-access-clear-selection"
            onClick={() => {
              setPage(0)
              onClear()
            }}
          >
            {t('access_clear_selection')}
          </Button>
        )}
      </div>
      {hasSelection ? (
        <ul
          aria-label={t('access_selected_targets')}
          className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto overscroll-contain p-0.5"
        >
          {groups.slice(start, end).map(([id, name]) => (
            <SelectionChip
              key={id}
              name={name}
              label={t('access_remove_department', { name })}
              badge={t('access_department_badge')}
              disabled={disabled}
              testId={'site-access-department-remove-' + id}
              onRemove={() => onDepartment(id, name)}
            />
          ))}
          {subjects
            .slice(Math.max(0, start - groups.length), Math.max(0, end - groups.length))
            .map(name => (
              <SelectionChip
                key={name}
                name={name}
                label={t('access_remove_member', { name })}
                disabled={disabled}
                testId={'site-access-member-remove-' + name}
                onRemove={() => onMember(name)}
              />
            ))}
        </ul>
      ) : (
        <p className="text-sm text-text-muted">{t('access_selection_empty')}</p>
      )}
      {pageCount > 1 && (
        <Pagination
          scope="selection"
          previous={activePage > 0}
          next={activePage + 1 < pageCount}
          disabled={disabled}
          move={direction => setPage(activePage + direction)}
        />
      )}
    </div>
  )
}

function SelectionChip({
  name,
  label,
  badge,
  disabled,
  testId,
  onRemove,
}: {
  name: string
  label: string
  badge?: string
  disabled: boolean
  testId: string
  onRemove(): void
}) {
  return (
    <li className="min-w-0 max-w-full">
      <Button
        variant="unstyled"
        type="button"
        aria-label={label}
        disabled={disabled}
        data-testid={testId}
        onClick={onRemove}
        className="flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-border bg-surface px-2 text-sm hover:bg-surface-hover md:min-h-7"
      >
        {badge ? (
          <span className="shrink-0 rounded-full bg-text-primary px-1.5 text-xs text-background">
            {badge}
          </span>
        ) : (
          <span aria-hidden="true">
            <AvatarMark name={name} index={name.codePointAt(0) ?? 0} size="sm" />
          </span>
        )}
        <span className="truncate">{name}</span>
        <X className="size-3 shrink-0 text-text-secondary" aria-hidden="true" />
      </Button>
    </li>
  )
}

function Pagination({
  scope,
  previous,
  next,
  disabled,
  move,
}: {
  scope: 'departments' | 'members' | 'selection' | 'children'
  previous: boolean
  next: boolean
  disabled: boolean
  move(direction: -1 | 1): void
}) {
  const { t } = useTranslation('sites')
  return (
    <div className="flex flex-wrap gap-1">
      <Button
        type="button"
        variant="ghost"
        disabled={disabled || !previous}
        data-testid={'site-access-' + scope + '-previous'}
        onClick={() => move(-1)}
      >
        {t('access_previous_page')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        disabled={disabled || !next}
        data-testid={'site-access-' + scope + '-next'}
        onClick={() => move(1)}
      >
        {t('access_next_page')}
      </Button>
    </div>
  )
}

function SearchStatus({
  scope,
  status,
  empty,
  retry,
  forbidden,
}: {
  scope: 'people' | 'departments' | 'roster' | 'department_counts' | 'children'
  status: string
  empty: boolean
  retry(): Promise<void>
  forbidden?: boolean
}) {
  const { t } = useTranslation('sites')
  if (status === 'error') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-2 px-1 py-2 text-sm text-text-secondary"
      >
        {t(forbidden ? 'access_department_members_forbidden' : 'access_search_failed')}
        {!forbidden && (
          <Button
            type="button"
            variant="ghost"
            data-testid={'site-access-search-retry-' + scope}
            onClick={() => void retry()}
          >
            {t('retry')}
          </Button>
        )}
      </div>
    )
  }
  if (status === 'idle' || status === 'loading') {
    return (
      <p role="status" className="px-1 py-2 text-sm text-text-secondary">
        {t('access_searching')}
      </p>
    )
  }
  return empty ? (
    <p role="status" className="px-1 py-2 text-sm text-text-secondary">
      {t('access_search_empty')}
    </p>
  ) : null
}
