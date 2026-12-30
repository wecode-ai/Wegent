import { useFloatingHeader, useNavigationInset } from './FloatingHeader'
import { WorkbenchGlassButton } from '../WorkbenchGlassControls'
import { SearchField } from './FormControls'
import { useSearch } from './search'
import { OrderedItemList } from '../../../../packages/collaboration/src/platform/orderedItemList'
import { InterfaceIcon } from '../InterfaceIcon'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, View, VirtualizedList } from 'react-native'
import { Text } from 'react-native-paper'
import type { Issue, Project } from '@/services/collaboration'
import { canDelegateIssueInProject } from '../../../../packages/collaboration/src/permissions'
import { usePersonalIssueSources } from '../../../../packages/collaboration/src/platform/usePersonalIssueSources'
import { usePersonalHomeIssues } from '../../../../packages/collaboration/src/platform/usePersonalHomeIssues'
import {
  PersonalHomeGroupStore,
  invitedIssuesGroupKey,
} from '../../../../packages/collaboration/src/platform/personalHomeGroups'
import {
  PersonalHomeGroupOverrides,
  type PersonalHomeGroupLayoutSnapshot,
} from '../../../../packages/collaboration/src/platform/personalHomeGroupLayout'
import {
  personalHomeAssignmentAt,
  personalHomeAssignmentDuration,
} from '../../../../packages/collaboration/src/platform/personalHomeAssignment'
import { useWorkspace } from '../workspaceContext'
import { ErrorNotice } from '../errors/ErrorNotice'
import {
  createAsyncResource,
  useResource,
  useCollaboration,
  useCurrentProject,
  type Navigation,
  type Screen,
} from './context'
import {
  Action,
  Hint,
  IssueRow,
  Segments,
  ResourceState,
  styles,
  usePalette,
  listScroll,
  assignee,
} from './controls'

const scopes = [
  ['assigned', '待我处理'],
  ['participating', '我在跟进'],
  ['completed', '已完成'],
] as const
type Scope = (typeof scopes)[number][0]

export function workRow(layout: PersonalHomeGroupLayoutSnapshot, index: number) {
  const group = layout.indexAt(index)
  const row = layout.getAt(group)!
  const offset = index - layout.offsetAt(group)
  return {
    view: row.view,
    collapsed: row.collapsed,
    item: offset ? row.view.getAt(offset - 1) : undefined,
  }
}
function issueFields(issue: Issue) {
  return issue.can_view_detail === false ? [] : [issue.title, '#' + issue.sequence_number]
}
const projectFields = (p: Project) => [p.name, p.project_key]
const workFields = (row: ReturnType<typeof workRow>) => (row.item ? issueFields(row.item) : [])
function searchRows(layout: PersonalHomeGroupLayoutSnapshot) {
  return {
    *[Symbol.iterator]() {
      for (const { view, collapsed } of layout) {
        for (let i = 0; i < view.count; i++) yield { view, collapsed, item: view.getAt(i) }
      }
    },
  }
}

// Both subscriptions share one incremental group index. Keep only the last
// bridge node: the index consumes every delta synchronously in this render.
function createGroupChanges() {
  type Change =
    import('../../../../packages/collaboration/src/platform/personalHomeIssuesSource').PersonalHomeIssuesChangeNode
  let previous: Change[] = []
  let head: Change = { kind: 'reset' }
  return (...next: Change[]) => {
    if (next.every((node, i) => node === previous[i])) return head
    if (head.kind === 'upsert') head.prev = { kind: 'reset' }
    for (const [i, node] of next.entries()) {
      if (node === previous[i]) continue
      const deltas: Extract<Change, { kind: 'upsert' }>[] = []
      let cursor = node
      while (cursor !== previous[i] && cursor.kind === 'upsert') {
        deltas.push(cursor)
        cursor = cursor.prev
      }
      if (cursor !== previous[i]) {
        head = { kind: 'reset' }
        break
      }
      for (let j = deltas.length - 1; j >= 0; j--)
        head = { kind: 'upsert', items: deltas[j].items, prev: head }
    }
    previous = next
    return head
  }
}

export function MyWork({
  navigation,
  query,
  toolbar,
  bottomInset,
  catalogPending,
  catalogError,
}: {
  navigation: Navigation
  query: string
  toolbar: React.ReactNode
  bottomInset: number
  catalogPending: boolean
  catalogError: boolean
}) {
  const { service, projects, userId, onChange, localReady, cloudReady } = useCollaboration()
  const { setCount } = useWorkspace()!
  const [scope, setScope] = useState<Scope>('assigned')
  const [overrides, setOverrides] = useState(() => new PersonalHomeGroupOverrides())
  const { sub } = usePalette()
  const viewers = useMemo(() => (userId ? [0, userId] : [0]), [userId])
  const sources = usePersonalIssueSources(
    service.backendSources,
    service.personal ? { api: service.personal, userId, revision: 0, pageSize: 30 } : null
  )
  const assigned = scope === 'assigned',
    done = scope === 'completed'
  // Resubscribing reads page one and drops appended pages. Keep the current query
  // subscribed through socket interruptions, but never start a new query offline.
  const [started, setStarted] = useState<{ service: typeof service; scope: Scope }>()
  const currentQuery = started?.service === service && started.scope === scope
  if (!currentQuery && (cloudReady || started))
    setStarted(cloudReady ? { service, scope } : undefined)
  const cloud = usePersonalHomeIssues(sources, cloudReady || currentQuery, assigned, done, viewers)
  const local = usePersonalHomeIssues(service.phoneSources, localReady, assigned, done, viewers)
  const state = {
    loading: local.loading || (cloudReady && cloud.loading),
    loadingMore: local.loadingMore || (cloudReady && cloud.loadingMore),
    error: (localReady && local.error) || (cloudReady && cloud.error),
    hasMore: (localReady && local.hasMore) || (cloudReady && cloud.hasMore),
    canAutoLoadMore: (localReady && local.canAutoLoadMore) || (cloudReady && cloud.canAutoLoadMore),
    sourceSnapshots: [
      ...(localReady ? local.sourceSnapshots : []),
      ...(cloudReady ? cloud.sourceSnapshots : []),
    ],
    retry: () => {
      if (localReady && local.error) void local.retry()
      if (cloudReady && cloud.error) void cloud.retry()
    },
    loadMore: () => {
      if (localReady && local.canAutoLoadMore) void local.loadMore({ retryFailed: false })
      if (cloudReady && cloud.canAutoLoadMore) void cloud.loadMore({ retryFailed: false })
    },
  }
  const store = useMemo(
    () =>
      new PersonalHomeGroupStore(
        {
          projects,
          userId,
          unassignedUserId: userId,
          localUserIds: viewers,
          status: done ? 'completed' : 'open',
          excludeAssigned: scope === 'participating' ? true : undefined,
          assignedOnly: assigned,
          showCompleted: done,
          order: 'attention',
        },
        'rows'
      ),
    [projects, userId, viewers, scope, assigned, done]
  )
  const changes = useMemo(createGroupChanges, [store])
  const { groups, visibleCount } = store.sync(
    {
      *[Symbol.iterator]() {
        yield* cloud.pages
        yield* local.pages
      },
    },
    changes(cloud.changeLog, local.changeLog),
    undefined,
    false,
    overrides
  )
  const layout = groups.layout.getSnapshot()
  const search = query.trim().toLocaleLowerCase()
  const rows = useMemo(() => searchRows(layout), [layout])
  const {
    hits,
    pending: searchPending,
    error: searchError,
    retry: retrySearch,
  } = useSearch(rows, search, workFields)
  const reload = useCallback(() => {
    if (localReady) local.reload()
    if (cloudReady) cloud.reload()
  }, [localReady, cloudReady, local.reload, cloud.reload])
  useEffect(
    () =>
      onChange((target, updated) => {
        const source = target.project?.project_store === 'local' ? local : cloud
        if (updated) source.replaceIssue(updated)
        // A confirmed write without a patch needs a fresh subscription once online.
        else if (source === cloud && !cloudReady) setStarted(undefined)
        else source.reload()
        if (!assigned) setCount('')
      }),
    [
      onChange,
      cloudReady,
      local.reload,
      cloud.reload,
      local.replaceIssue,
      cloud.replaceIssue,
      assigned,
      setCount,
    ]
  )
  const countPending = state.loading || catalogPending
  const pending = countPending || searchPending
  const failed = state.error || catalogError
  const count = visibleCount
    ? String(visibleCount) + (state.hasMore || failed || countPending ? '+' : '')
    : ''
  useEffect(() => {
    if (assigned) setCount(count)
  }, [assigned, count, setCount])
  const error = state.sourceSnapshots.find(row => row.error)
  const empty = search
    ? '未找到匹配的事项'
    : assigned
      ? '暂时没有待你处理的事项'
      : done
        ? '还没有已完成的事项'
        : '暂时没有在跟进的事项'
  const { header, top } = useFloatingHeader(
    <>
      {toolbar}
      <Segments label="我的工作范围" id="scope" value={scope} items={scopes} change={setScope} />
    </>
  )
  return (
    <View style={styles.page}>
      {header}
      <VirtualizedList<ReturnType<typeof workRow>>
        key={scope}
        {...listScroll(top, bottomInset)}
        data={layout}
        extraData={hits}
        getItemCount={() => hits?.length ?? layout.totalHeight}
        getItem={(_, index) => hits?.[index] ?? workRow(layout, index)}
        keyExtractor={({ view, item }) => view.key + ':' + (item?.id ?? 'header')}
        testID="collab-my-work"
        refreshing={state.loading && !state.loadingMore && visibleCount > 0}
        onRefresh={reload}
        ListHeaderComponent={
          searchError ? (
            <ErrorNotice testID="collab-search-error" error={searchError} onRetry={retrySearch} />
          ) : error ? (
            <ErrorNotice
              testID="collab-work-error"
              error={error.cause}
              onRetry={() => state.retry()}
            />
          ) : null
        }
        ListEmptyComponent={
          pending ? (
            <ActivityIndicator style={{ marginTop: 32 }} />
          ) : !failed ? (
            <Hint text={empty} />
          ) : null
        }
        ListFooterComponent={
          <>
            {state.loadingMore && <ActivityIndicator />}
            {state.canAutoLoadMore && (
              <Action id="load-more" label="加载更多" onPress={state.loadMore} />
            )}
          </>
        }
        renderItem={({ item: { view, collapsed, item } }) => {
          if (!item)
            return (
              <Pressable
                testID={'collab-group-' + view.key}
                onPress={() => setOverrides(old => old.toggle(view.key))}
                accessibilityRole="button"
                accessibilityState={{ expanded: !collapsed }}
                style={[styles.row, { minHeight: 46, gap: 6 }]}
              >
                <InterfaceIcon
                  name={collapsed ? 'chevron-forward' : 'chevron-down'}
                  color={sub}
                  size={16}
                />
                <Text numberOfLines={1} style={{ color: sub, flexShrink: 1 }}>
                  {view.project?.name ??
                    (view.key === invitedIssuesGroupKey ? '受邀事项' : '独立事项')}
                </Text>
                <Text style={{ color: sub }}>{view.count}</Text>
              </Pressable>
            )
          const at = assigned ? personalHomeAssignmentAt(item, viewers) : null
          return (
            <IssueRow
              issue={item}
              project={view.project}
              count={item.task_bindings?.length}
              subtitle={
                at
                  ? '已分配 ' + personalHomeAssignmentDuration(at, 'zh-CN')
                  : assigned
                    ? view.project?.name && search
                      ? view.project.name
                      : undefined
                    : assignee(item)
              }
              open={() =>
                navigation.navigate('issue', {
                  project: view.project,
                  id: item.id,
                  projectId: item.cloud_project_id,
                })
              }
            />
          )
        }}
      />
    </View>
  )
}

export function Projects({
  navigation,
  query,
  toolbar,
  bottomInset,
}: {
  navigation: Navigation
  query: string
  toolbar: React.ReactNode
  bottomInset: number
}) {
  const { projects, service, cloudReady, localReady } = useCollaboration()
  const { colors, sub, accent } = usePalette()
  const cloud = useResource(service.cloudProjects, cloudReady)
  const local = useResource(service.localProjects, localReady)
  const loading = [cloud, local].some(s => s.status === 'loading')
  const search = useSearch(projects, query, projectFields)
  const data = search.hits ?? projects
  const { header, top } = useFloatingHeader(toolbar)
  return (
    <View style={styles.page}>
      {header}
      <FlatList
        {...listScroll(top, bottomInset)}
        data={data}
        ListHeaderComponent={
          search.error ? <ErrorNotice error={search.error} onRetry={search.retry} /> : null
        }
        keyExtractor={p => p.project_store + p.id}
        refreshing={loading}
        onRefresh={() => {
          if (cloudReady) void service.cloudProjects.reload()
          if (localReady) void service.localProjects.reload()
        }}
        ListEmptyComponent={
          !loading && !search.pending && !cloud.error && !local.error ? (
            <Hint text={query ? '未找到匹配的项目' : '暂无可访问的项目'} />
          ) : null
        }
        renderItem={({ item }) => (
          <Pressable
            testID={'collab-project-' + item.id}
            accessibilityRole="button"
            style={[styles.item, { borderColor: colors.outlineVariant }]}
            onPress={() => navigation.navigate('project', { project: item })}
          >
            <InterfaceIcon name="layers-outline" size={22} color={accent} />
            <View style={styles.fill}>
              <Text style={styles.label}>{item.name}</Text>
              <Text style={[styles.caption, { color: sub }]}>
                {item.project_key} ·{' '}
                {item.project_store === 'local'
                  ? '本机'
                  : item.visibility === 'private'
                    ? '私有项目'
                    : '公开项目'}
              </Text>
            </View>
            <InterfaceIcon name="chevron-forward" size={17} color={sub} />
          </Pressable>
        )}
      />
    </View>
  )
}

// Preserve the server order. Patches copy only a tree path, never the full result.
function projectRows(
  items: Issue[],
  positions = new Map(items.map((item, index) => [String(item.id), index])),
  patches = new OrderedItemList<{ index: number; issue: Issue }>((a, b) => a.index - b.index)
) {
  function at(index: number) {
    if (!patches.size) return items[index]
    const position = patches.indexOf({ index, issue: items[index] })
    return position < 0 ? items[index] : patches.getAt(position)!.issue
  }
  return {
    count: items.length,
    at,
    patch(issue: Issue) {
      const index = positions.get(String(issue.id))
      if (index == null || issue.version < at(index).version) return undefined
      const next = patches.snapshot()
      next.insert({ index, issue })
      return projectRows(items, positions, next)
    },
    *[Symbol.iterator]() {
      for (let i = 0; i < items.length; i++) yield at(i)
    },
  }
}
export function ProjectPage({ route, navigation }: Screen<'project'>) {
  const { project: original } = route.params
  const { service, onChange } = useCollaboration()
  const { ready, catalog, projects, project } = useCurrentProject(original)
  // A reconnect alone preserves the list. A changed grant must discard it.
  const [lastProject, setLastProject] = useState<Project | null>(original)
  const verified = projects.status === 'ready' ? project : lastProject
  if (verified !== lastProject) setLastProject(verified)
  // CP14 grants project admins access to every issue. For other viewers the
  // issue list itself must revalidate per-issue visibility after a disconnect.
  const visibilityScope =
    original.project_store === 'local' ||
    verified?.access_role === 'Owner' ||
    verified?.access_role === 'Maintainer'
      ? null
      : catalog
  const resource = useMemo(
    () =>
      createAsyncResource(original.id, async signal =>
        projectRows(await service.issues(original, signal))
      ),
    [
      service,
      original,
      verified?.access_role,
      verified?.current_user_id,
      verified?.version,
      visibilityScope,
    ]
  )
  const state = useResource(resource, ready && !!verified && (!visibilityScope || !!project))
  const [query, setQuery] = useState('')
  const { colors } = usePalette()
  useEffect(
    () =>
      onChange((target, updated) => {
        if (
          target.project?.id !== original.id ||
          target.project.project_store !== original.project_store
        )
          return
        // A detached reload invalidates the snapshot without starting offline I/O.
        if (!updated || !resource.hasSubscribers()) {
          void resource.reload()
          return
        }
        const next = resource.getSnapshot().data?.patch(updated)
        if (next) resource.update(() => next)
      }),
    [original, resource, onChange]
  )
  const search = useSearch(state.data, query, issueFields)
  const inset = useNavigationInset()
  const { header, top } = useFloatingHeader(
    <View style={[styles.row, { paddingVertical: 8, paddingHorizontal: 18 }]}>
      <View style={styles.fill}>
        <SearchField
          testID="collab-project-query"
          value={query}
          onChangeText={setQuery}
          placeholder="搜索项目内事项"
        />
      </View>
      {project && canDelegateIssueInProject(project) && (
        <WorkbenchGlassButton
          testID="collab-project-new"
          label="新建事项"
          onPress={() => navigation.navigate('compose', { project })}
        >
          <InterfaceIcon name="add" size={23} color={colors.onBackground} />
        </WorkbenchGlassButton>
      )}
    </View>,
    inset
  )
  return (
    <View style={styles.page}>
      {header}
      {!project ? (
        <View style={{ paddingTop: top }}>
          {!ready ? (
            <Hint
              text={
                original.project_store === 'local'
                  ? '本机执行环境尚未就绪'
                  : '云端连接恢复后可查看项目'
              }
            />
          ) : projects.status === 'ready' ? (
            <Hint text="项目已移除或无权访问" />
          ) : (
            <ResourceState state={projects} retry={catalog.reload} id="project-catalog" />
          )}
        </View>
      ) : (
        <VirtualizedList<Issue>
          {...listScroll(top)}
          ListHeaderComponent={
            <>
              <ResourceState state={state} retry={resource.reload} id="project-issues" />
              {search.error ? <ErrorNotice error={search.error} onRetry={search.retry} /> : null}
            </>
          }
          data={state.data}
          extraData={search.hits}
          getItemCount={() => search.hits?.length ?? state.data?.count ?? 0}
          getItem={(_, index) => search.hits?.[index] ?? state.data!.at(index)}
          keyExtractor={item => String(item.id)}
          refreshing={state.status === 'loading' && state.settled}
          onRefresh={ready ? resource.reload : undefined}
          ListEmptyComponent={
            state.status === 'ready' && !search.pending ? (
              <Hint text={query ? '未找到匹配的事项' : '项目内暂无事项'} />
            ) : null
          }
          renderItem={({ item }) => (
            <IssueRow
              issue={item}
              project={project}
              subtitle={assignee(item)}
              open={() => navigation.navigate('issue', { project, id: String(item.id) })}
            />
          )}
        />
      )}
    </View>
  )
}
