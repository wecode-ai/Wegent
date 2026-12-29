import { useMemo, useState } from 'react'
import type { MyWorkStatus } from './MyWorkControls'
import type { CollaborationProject } from '../types'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import type {
  PersonalHomeIssueOrder,
  PersonalHomeIssuesChangeNode,
} from './personalHomeIssuesSource'

import { isHomeAssignee, isOpenHomeAssignment } from './personalHomeAssignment'
import { OrderedItemList } from './orderedItemList'
import { PersonalHomeGroupLayout, type PersonalHomeGroupOverrides } from './personalHomeGroupLayout'

export const invitedIssuesGroupKey = 'invited-issues'

export function personalHomeGroupKey(project: CollaborationProject | null): string {
  return project ? String(project.id) : 'unassigned'
}

export function comparePersonalHomeItems(
  left: WorkspaceMyWorkItem,
  right: WorkspaceMyWorkItem,
  order: PersonalHomeIssueOrder
): number {
  if (left.id === right.id && left.cloud_project_id === right.cloud_project_id) return 0
  const a = left.attention_order
  const b = right.attention_order
  return (
    (a?.[0] ?? 3) - (b?.[0] ?? 3) ||
    (a?.[1] ?? 4) - (b?.[1] ?? 4) ||
    ((Date.parse(b?.[2] ?? right.updated_at) || 0) - (Date.parse(a?.[2] ?? left.updated_at) || 0)) *
      (order === 'assignment' ? -1 : 1) ||
    right.id.localeCompare(left.id) ||
    (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)
  )
}

export interface PersonalHomeGroupView {
  readonly key: string
  readonly project: CollaborationProject | null
  readonly count: number
  slice(start: number, end: number): WorkspaceMyWorkItem[]
  getAt(index: number): WorkspaceMyWorkItem | undefined
}

export interface PersonalHomeGroupConfig {
  projects: readonly CollaborationProject[]
  userId: number
  localUserIds?: readonly (string | number)[]
  unassignedUserId?: number
  status?: MyWorkStatus
  /** Undefined when this scope has no assignment exclusion toggle. */
  excludeAssigned?: boolean
  assignedOnly: boolean
  showCompleted: boolean
  showUnassignedEmpty?: boolean
  order: PersonalHomeIssueOrder
}

interface GroupBucket {
  readonly key: string
  readonly project: CollaborationProject | null
  readonly orderIndex: number
  readonly itemsById: Map<string, WorkspaceMyWorkItem>
  readonly visibleItemsById: Map<string, WorkspaceMyWorkItem>
  readonly ordered: OrderedItemList<WorkspaceMyWorkItem>
  urgentAttentionCount: number
}

function createGroupView(
  bucket: GroupBucket,
  pinnedItem: WorkspaceMyWorkItem | undefined,
  pinnedDuplicateInTree: WorkspaceMyWorkItem | undefined
): PersonalHomeGroupView {
  const { key, project } = bucket
  const ordered = bucket.ordered.snapshot()
  if (!pinnedItem) {
    return {
      key,
      project,
      count: ordered.size,
      slice: (start, end) => ordered.slice(start, end),
      getAt: index => ordered.getAt(index),
    }
  }
  const duplicateIndex = pinnedDuplicateInTree ? ordered.indexOf(pinnedDuplicateInTree) : -1
  const count = duplicateIndex >= 0 ? ordered.size : ordered.size + 1
  const getAt = (index: number): WorkspaceMyWorkItem | undefined => {
    if (index < 0 || index >= count) return undefined
    if (index === 0) return pinnedItem
    if (duplicateIndex < 0) return ordered.getAt(index - 1)
    const shifted = index - 1
    return ordered.getAt(shifted < duplicateIndex ? shifted : shifted + 1)
  }
  const slice = (start: number, end: number): WorkspaceMyWorkItem[] => {
    const from = Math.max(0, start)
    const to = Math.min(count, end)
    if (from >= to) return []
    const result: WorkspaceMyWorkItem[] = []
    let cursor = from
    if (cursor === 0) {
      result.push(pinnedItem)
      cursor = 1
    }
    if (cursor >= to) return result
    const treeFrom = cursor - 1
    const treeTo = to - 1
    if (duplicateIndex < 0) {
      result.push(...ordered.slice(treeFrom, treeTo))
      return result
    }
    if (treeTo <= duplicateIndex) {
      result.push(...ordered.slice(treeFrom, treeTo))
      return result
    }
    if (treeFrom >= duplicateIndex) {
      result.push(...ordered.slice(treeFrom + 1, treeTo + 1))
      return result
    }
    result.push(...ordered.slice(treeFrom, duplicateIndex))
    result.push(...ordered.slice(duplicateIndex + 1, treeTo + 1))
    return result
  }
  return {
    key,
    project,
    count,
    slice,
    getAt,
  }
}

interface GroupEntry {
  bucket: GroupBucket
  view: PersonalHomeGroupView
  hasUrgent: boolean
  leadItem: WorkspaceMyWorkItem | undefined
  isRecentProject: boolean
}

export interface PersonalHomeGroupList extends Iterable<PersonalHomeGroupView> {
  readonly length: number
  readonly visibleCount: number
  readonly layout: PersonalHomeGroupLayout<GroupEntry>
  hasKey(key: string): boolean
  getAt(index: number): PersonalHomeGroupView | undefined
  slice(start: number, end: number): PersonalHomeGroupView[]
}

export interface PersonalHomeGroupSnapshot {
  readonly groups: PersonalHomeGroupList
  readonly visibleCount: number
  readonly visibleOverrides: number
}

type GroupFilter = Pick<PersonalHomeGroupConfig, 'status' | 'excludeAssigned'>

class PersonalHomeGroupIndex {
  private readonly config: PersonalHomeGroupConfig
  private readonly localViewerIds: ReadonlySet<string>
  private readonly compare: (left: WorkspaceMyWorkItem, right: WorkspaceMyWorkItem) => number
  private readonly buckets = new Map<string, GroupBucket>()
  private readonly unassignedOrder = new Map<string, number>()
  private readonly dirtyBuckets = new Set<GroupBucket>()
  private readonly groupEntries = new Map<string, GroupEntry>()
  private readonly layout: PersonalHomeGroupLayout<GroupEntry>
  private visibleCount = 0
  private unassignedView?: PersonalHomeGroupView
  private readonly unassignedBucket: GroupBucket
  private invitedBucket?: GroupBucket
  private lastRecentIssue: WorkspaceMyWorkItem | undefined = undefined
  private cachedSnapshot: PersonalHomeGroupSnapshot | null = null

  constructor(config: PersonalHomeGroupConfig, units: 'pixels' | 'rows' = 'pixels') {
    this.config = config
    this.localViewerIds = new Set((config.localUserIds ?? [config.userId]).map(String))
    this.compare = (left, right) => comparePersonalHomeItems(left, right, config.order)
    const compareGroups = (left: GroupEntry, right: GroupEntry) =>
      left.bucket.key === right.bucket.key
        ? 0
        : left.bucket.key === 'unassigned'
          ? -1
          : right.bucket.key === 'unassigned'
            ? 1
            : Number(right.isRecentProject) - Number(left.isRecentProject) ||
              (config.order === 'attention'
                ? Number(right.hasUrgent) - Number(left.hasUrgent)
                : this.compare(left.leadItem!, right.leadItem!)) ||
              left.bucket.orderIndex - right.bucket.orderIndex
    this.layout = new PersonalHomeGroupLayout(compareGroups, units)
    this.unassignedBucket = {
      key: 'unassigned',
      project: null,
      orderIndex: -1,
      itemsById: new Map(),
      visibleItemsById: new Map(),
      ordered: new OrderedItemList(
        (left, right) => this.unassignedOrder.get(left.id)! - this.unassignedOrder.get(right.id)!
      ),
      urgentAttentionCount: 0,
    }
    this.dirtyBuckets.add(this.unassignedBucket)
    config.projects.forEach((project, index) => {
      const key = String(project.id)
      if (!this.buckets.has(key)) this.buckets.set(key, this.createBucket(key, project, index))
    })
  }

  private createBucket(
    key: string,
    project: CollaborationProject | null,
    orderIndex: number
  ): GroupBucket {
    return {
      key,
      project,
      orderIndex,
      itemsById: new Map(),
      visibleItemsById: new Map(),
      ordered: new OrderedItemList(this.compare),
      urgentAttentionCount: 0,
    }
  }

  private bucketFor(item: WorkspaceMyWorkItem) {
    if (!item.cloud_project_id) return this.unassignedBucket
    const project = this.buckets.get(String(item.cloud_project_id))
    if (project) return project
    if (item.invited_only && item.can_view_detail !== false) {
      this.invitedBucket ??= this.createBucket(invitedIssuesGroupKey, null, this.buckets.size)
      return this.invitedBucket
    }
    // A revoked invitation can arrive as an update to an existing row.
    return this.invitedBucket?.itemsById.has(item.id) ? this.invitedBucket : undefined
  }

  matches(filter: GroupFilter) {
    return (
      this.config.status === filter.status && this.config.excludeAssigned === filter.excludeAssigned
    )
  }

  resetBuckets(): void {
    this.unassignedOrder.clear()
    this.layout.clear()
    this.groupEntries.clear()
    this.visibleCount = 0
    this.unassignedView = undefined
    this.invitedBucket = undefined
    this.dirtyBuckets.clear()
    this.dirtyBuckets.add(this.unassignedBucket)
    this.unassignedBucket.itemsById.clear()
    this.unassignedBucket.visibleItemsById.clear()
    this.unassignedBucket.ordered.clear()
    this.unassignedBucket.urgentAttentionCount = 0
    for (const bucket of this.buckets.values()) {
      bucket.itemsById.clear()
      bucket.visibleItemsById.clear()
      bucket.ordered.clear()
      bucket.urgentAttentionCount = 0
    }
  }

  private isVisible(
    item: WorkspaceMyWorkItem,
    project: CollaborationProject | null,
    pinned = false
  ): boolean {
    const { status, excludeAssigned, userId, unassignedUserId, assignedOnly, showCompleted } =
      this.config
    if (!item.cloud_project_id && !status) return true
    if (!project && item.cloud_project_id && (!item.invited_only || item.can_view_detail === false))
      return false
    const viewer =
      project?.project_store === 'local'
        ? this.localViewerIds
        : ((project ? project.current_user_id : unassignedUserId) ?? userId)
    if (status === 'open' && assignedOnly) return isOpenHomeAssignment(item, viewer)
    if (status === 'archived') {
      // Only the archived independent-issue API feeds this list.
      if (item.cloud_project_id) return false
    } else {
      if (item.archived_at || (status && item.status === 'archived')) return false
      if (status === 'completed' && item.status !== 'completed') return false
      if (!showCompleted && (item.status === 'completed' || item.status === 'cancelled'))
        return false
    }
    if (!status && pinned) return true
    if (!assignedOnly && !excludeAssigned) return true
    const mine = isHomeAssignee(item, viewer)
    return assignedOnly ? mine : !mine
  }

  upsertItem(item: WorkspaceMyWorkItem): void {
    const bucket = this.bucketFor(item)
    if (!bucket) return
    this.dirtyBuckets.add(bucket)

    if (bucket === this.unassignedBucket && !this.unassignedOrder.has(item.id)) {
      this.unassignedOrder.set(item.id, this.unassignedOrder.size)
    }
    bucket.itemsById.set(item.id, item)
    const previousVisible = bucket.visibleItemsById.get(item.id)
    if (previousVisible) {
      bucket.ordered.remove(previousVisible)
      bucket.visibleItemsById.delete(item.id)
      if (previousVisible.attention_order?.[0] === 0) {
        bucket.urgentAttentionCount -= 1
      }
    }

    if (this.isVisible(item, bucket.project)) {
      bucket.ordered.insert(item)
      bucket.visibleItemsById.set(item.id, item)
      if (item.attention_order?.[0] === 0) {
        bucket.urgentAttentionCount += 1
      }
    }
  }

  snapshot(
    changed: boolean,
    recentIssue?: WorkspaceMyWorkItem,
    defaultCollapsed = false,
    overrides?: PersonalHomeGroupOverrides
  ): PersonalHomeGroupSnapshot {
    this.layout.setCollapse(defaultCollapsed, overrides)
    if (this.cachedSnapshot && !changed && this.lastRecentIssue === recentIssue) {
      if (this.cachedSnapshot.visibleOverrides !== this.layout.visibleOverrides) {
        this.cachedSnapshot = {
          ...this.cachedSnapshot,
          visibleOverrides: this.layout.visibleOverrides,
        }
      }
      return this.cachedSnapshot
    }

    if (this.lastRecentIssue !== recentIssue) {
      for (const item of [this.lastRecentIssue, recentIssue]) {
        if (!item) continue
        const bucket = this.bucketFor(item)
        if (bucket) this.dirtyBuckets.add(bucket)
      }
    }
    this.lastRecentIssue = recentIssue
    this.cachedSnapshot = this.buildSnapshot(recentIssue)
    return this.cachedSnapshot
  }

  private buildSnapshot(recentIssue?: WorkspaceMyWorkItem): PersonalHomeGroupSnapshot {
    const recentProjectKey = recentIssue && this.bucketFor(recentIssue)?.key
    for (const bucket of this.dirtyBuckets) {
      const isRecentProject = recentProjectKey === bucket.key
      const candidate =
        isRecentProject && recentIssue
          ? (bucket.itemsById.get(recentIssue.id) ?? recentIssue)
          : undefined
      const pinnedItem =
        candidate && this.isVisible(candidate, bucket.project, true) ? candidate : undefined
      const view = createGroupView(
        bucket,
        pinnedItem,
        pinnedItem && bucket.visibleItemsById.get(pinnedItem.id)
      )
      if (bucket === this.unassignedBucket) {
        this.visibleCount += view.count - (this.unassignedView?.count ?? 0)
        this.unassignedView = view
        if (this.config.showUnassignedEmpty || view.count) {
          this.layout.upsert({
            bucket,
            view,
            hasUrgent: false,
            leadItem: view.getAt(0),
            isRecentProject,
          })
        } else this.layout.remove(bucket.key)
        continue
      }
      const previous = this.groupEntries.get(bucket.key)
      if (previous) {
        this.groupEntries.delete(bucket.key)
        this.visibleCount -= previous.view.count
      }
      if (view.count === 0) {
        this.layout.remove(bucket.key)
        continue
      }
      const entry: GroupEntry = {
        bucket,
        view,
        hasUrgent: bucket.urgentAttentionCount > 0 || pinnedItem?.attention_order?.[0] === 0,
        leadItem: view.getAt(0)!,
        isRecentProject,
      }
      this.layout.upsert(entry)
      this.groupEntries.set(bucket.key, entry)
      this.visibleCount += view.count
    }
    this.dirtyBuckets.clear()
    const layout = this.layout.getSnapshot()
    const groups: PersonalHomeGroupList = {
      length: layout.length,
      visibleCount: this.visibleCount,
      layout: this.layout,
      hasKey: layout.hasKey,
      getAt: index => layout.getAt(index)?.view,
      slice: (start, end) => layout.slice(start, end).map(item => item.view),
      *[Symbol.iterator]() {
        for (const item of layout) yield item.view
      },
    }
    return {
      groups,
      visibleCount: this.visibleCount,
      visibleOverrides: this.layout.visibleOverrides,
    }
  }
}

/** Index only the filters that share a source query, consuming each page or delta once. */
export class PersonalHomeGroupStore {
  private lastChangeNode: PersonalHomeIssuesChangeNode | null = null
  private readonly indices: PersonalHomeGroupIndex[]

  private readonly filter: GroupFilter

  constructor(config: PersonalHomeGroupConfig, units: 'pixels' | 'rows' = 'pixels') {
    this.filter = config
    const statuses: PersonalHomeGroupConfig['status'][] =
      config.status === 'all' || config.status === 'completed'
        ? ['all', 'completed']
        : [config.status]
    const exclusions = config.excludeAssigned === undefined ? [undefined] : [false, true]
    this.indices = statuses.flatMap(status =>
      exclusions.map(
        excludeAssigned => new PersonalHomeGroupIndex({ ...config, status, excludeAssigned }, units)
      )
    )
  }

  supports(filter: GroupFilter) {
    return this.indices.some(index => index.matches(filter))
  }

  private upsertItem(item: WorkspaceMyWorkItem) {
    for (const index of this.indices) index.upsertItem(item)
  }

  private rebuild(pages: Iterable<readonly WorkspaceMyWorkItem[]>): void {
    for (const index of this.indices) index.resetBuckets()
    for (const page of pages) {
      for (const item of page) this.upsertItem(item)
    }
  }

  sync(
    pages: Iterable<readonly WorkspaceMyWorkItem[]>,
    changeLog: PersonalHomeIssuesChangeNode,
    recentIssue?: WorkspaceMyWorkItem,
    defaultCollapsed = false,
    overrides?: PersonalHomeGroupOverrides,
    filter: GroupFilter = this.filter
  ): PersonalHomeGroupSnapshot {
    const changed = this.lastChangeNode !== changeLog
    if (changed) {
      const pendingDeltas: Array<readonly WorkspaceMyWorkItem[]> = []
      let cursor: PersonalHomeIssuesChangeNode | null = changeLog
      let matchedPrevious = false
      while (cursor !== null) {
        if (cursor === this.lastChangeNode) {
          matchedPrevious = true
          break
        }
        if (cursor.kind === 'reset') {
          break
        }
        pendingDeltas.push(cursor.items)
        cursor = cursor.prev
      }

      if (matchedPrevious && this.lastChangeNode !== null) {
        for (let i = pendingDeltas.length - 1; i >= 0; i -= 1) {
          for (const item of pendingDeltas[i]) this.upsertItem(item)
        }
      } else {
        this.rebuild(pages)
      }
      this.lastChangeNode = changeLog
    }

    // Keep hidden layouts current even when the source truncates its delta history.
    let selected: PersonalHomeGroupSnapshot | undefined
    for (const index of this.indices) {
      const snapshot = index.snapshot(changed, recentIssue, defaultCollapsed, overrides)
      if (index.matches(filter)) selected = snapshot
    }
    if (!selected) throw new Error('My work filter does not belong to this query')
    return selected
  }
}

function sameLocalUserIds(
  left: readonly (string | number)[] | undefined,
  right: readonly (string | number)[] | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (String(left[i]) !== String(right[i])) return false
  }
  return true
}

function sameProjects(
  left: readonly CollaborationProject[],
  right: readonly CollaborationProject[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Incrementally maintains grouped Personal Home views across paginated loads. */
export function usePersonalHomeGroups({
  pages,
  changeLog,
  projects,
  userId,
  localUserIds,
  unassignedUserId,
  status,
  excludeAssigned,
  assignedOnly,
  showCompleted,
  showUnassignedEmpty,
  recentIssue,
  order,
  defaultCollapsed,
  collapseOverrides,
}: PersonalHomeGroupConfig & {
  pages: Iterable<readonly WorkspaceMyWorkItem[]>
  changeLog: PersonalHomeIssuesChangeNode
  recentIssue?: WorkspaceMyWorkItem
  defaultCollapsed?: boolean
  collapseOverrides?: PersonalHomeGroupOverrides
}): PersonalHomeGroupSnapshot {
  const config: PersonalHomeGroupConfig = {
    projects,
    userId,
    localUserIds,
    unassignedUserId,
    status,
    excludeAssigned,
    assignedOnly,
    showCompleted,
    showUnassignedEmpty,
    order,
  }
  const [owner, setOwner] = useState(() => ({
    ...config,
    store: new PersonalHomeGroupStore(config),
  }))

  let store = owner.store
  if (
    !sameProjects(owner.projects, projects) ||
    owner.userId !== userId ||
    !sameLocalUserIds(owner.localUserIds, localUserIds) ||
    owner.unassignedUserId !== unassignedUserId ||
    !store.supports(config) ||
    owner.assignedOnly !== assignedOnly ||
    owner.showCompleted !== showCompleted ||
    owner.showUnassignedEmpty !== showUnassignedEmpty ||
    owner.order !== order
  ) {
    store = new PersonalHomeGroupStore(config)
    setOwner({ ...config, store })
  }

  return useMemo(
    () =>
      store.sync(pages, changeLog, recentIssue, defaultCollapsed, collapseOverrides, {
        status,
        excludeAssigned,
      }),
    [
      store,
      pages,
      changeLog,
      recentIssue,
      defaultCollapsed,
      collapseOverrides,
      status,
      excludeAssigned,
    ]
  )
}
