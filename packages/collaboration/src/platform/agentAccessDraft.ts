// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type {
  AgentGrant,
  AgentGrantChange,
  AgentGrantPage,
  AgentGrantResources,
} from '../ports/SharedWorkspaceApi'
import { OrderedItemList } from './orderedItemList'

// Draft-only markers invalidate group offers on a storage change without
// traversing every recipient. Personal offers are independent of the group.
export type DraftResources = AgentGrantResources & {
  deviceRevision?: number
  modelRevision?: number
}
export type GrantTarget = Omit<AgentGrant, 'role'> & DraftResources

export function grantResource(
  target: GrantTarget,
  field: keyof AgentGrantResources,
  revision: number
) {
  const origin = field === 'device_id' ? target.deviceRevision : target.modelRevision
  return origin === undefined || origin === revision ? target[field] : undefined
}
export type GrantRole = AgentGrant['role']
export const grantKey = (target: GrantTarget) => target.entity_type + '-' + target.entity_id

export function isGrantTarget({ entity_type, entity_id }: GrantTarget, ownerId: number) {
  if (entity_type === 'everyone') return entity_id === 'all'
  if (entity_type === 'project') {
    return (
      typeof entity_id === 'string' &&
      /^[1-9]\d{0,18}$/.test(entity_id) &&
      (entity_id.length < 19 || entity_id <= '9223372036854775807')
    )
  }
  // The service accepts canonical decimal strings for positive signed 32-bit IDs.
  return (
    typeof entity_id === 'string' &&
    /^[1-9]\d{0,9}$/.test(entity_id) &&
    Number(entity_id) <= 2_147_483_647 &&
    (entity_type === 'namespace' || (entity_type === 'user' && entity_id !== String(ownerId)))
  )
}

function acceptsRole(target: GrantTarget, role: GrantRole | null) {
  if (target.entity_type === 'everyone') return target.entity_id === 'all' && role !== 'Maintainer'
  return role !== 'Maintainer' || target.entity_type !== 'project'
}

function targets() {
  return new OrderedItemList<GrantTarget>((a, b) => {
    const left = grantKey(a)
    const right = grantKey(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
}

function roleList(entries = targets(), cursor?: string) {
  return { entries, changed: targets(), cursor }
}

function memberScope(list: ReturnType<typeof roleList>) {
  // An empty scan window is not evidence that there are no grants of this role.
  return list.entries.size ? true : list.cursor ? undefined : false
}

export function accessDraft(page: AgentGrantPage, ownerId: number) {
  const draft = {
    Maintainer: roleList(undefined, page.next_cursor?.Maintainer),
    Developer: roleList(undefined, page.next_cursor?.Developer),
  }
  for (const grant of page.items) {
    if (!acceptsRole(grant, grant.role)) continue
    if (isGrantTarget(grant, ownerId)) draft[grant.role].entries.insert(grant)
  }
  return { ...draft, selected: memberScope(draft.Developer) }
}

export type AccessDraft = ReturnType<typeof accessDraft>

export function grantEdited(draft: AccessDraft, target: GrantTarget) {
  return (
    draft.Maintainer.changed.indexOf(target) >= 0 || draft.Developer.changed.indexOf(target) >= 0
  )
}

export function appendGrants(
  draft: AccessDraft,
  role: GrantRole,
  page: AgentGrantPage,
  ownerId: number
) {
  const entries = draft[role].entries.snapshot()
  for (const grant of page.items) {
    if (!acceptsRole(grant, role)) continue
    if (grant.role !== role || !isGrantTarget(grant, ownerId)) continue
    if (!grantEdited(draft, grant)) entries.insert(grant)
  }
  const list = { ...draft[role], entries, cursor: page.next_cursor?.[role] }
  const next = { ...draft, [role]: list }
  if (role === 'Developer' && draft.selected === undefined) next.selected = memberScope(list)
  return next
}

function findGrant(draft: AccessDraft, target: GrantTarget) {
  for (const role of ['Maintainer', 'Developer'] as const) {
    const entries = draft[role].entries
    const item = entries.getAt(entries.indexOf(target))
    if (item) return item
  }
}

// Recompute each role's delta against the saved row so promotion and undo
// preserve resource edits without copying the entire grant list.
export function editGrant(
  saved: AccessDraft,
  draft: AccessDraft,
  target: GrantTarget,
  role: GrantRole | null,
  resources?: DraftResources
) {
  if (!acceptsRole(target, role)) return draft
  const next = { ...draft }
  const updated = {
    ...(findGrant(draft, target) ?? findGrant(saved, target) ?? target),
    ...resources,
  }
  if (role === 'Developer') next.selected = true
  for (const level of ['Maintainer', 'Developer'] as const) {
    const list = draft[level]
    const baseline = saved[level].entries
    const previous = baseline.getAt(baseline.indexOf(target))
    const entries = list.entries.snapshot()
    const changed = list.changed.snapshot()
    entries.remove(target)
    changed.remove(target)
    if (role === level) {
      entries.insert(updated)
      if (
        !previous ||
        (previous.device_id ?? null) !== (updated.device_id ?? null) ||
        (previous.model_id ?? null) !== (updated.model_id ?? null)
      )
        changed.insert(updated)
    } else if (previous) changed.insert(previous)
    next[level] = { ...list, entries, changed }
  }
  return next
}

function grantChange(
  saved: AccessDraft,
  draft: AccessDraft,
  target: GrantTarget,
  role: GrantRole | null,
  revision: number
) {
  const change: AgentGrantChange = {
    entity_type: target.entity_type,
    entity_id: target.entity_id,
    role,
  }
  if (role) {
    const current = findGrant(draft, target)
    const previous = findGrant(saved, target)
    for (const key of ['device_id', 'model_id'] as const) {
      const value = current && grantResource(current, key, revision)
      if ((value ?? null) !== (previous?.[key] ?? null)) change[key] = value ?? null
    }
  }
  return change
}

// Keep the member draft when switching scope until the owner explicitly saves.
function memberChanges(saved: AccessDraft, draft: AccessDraft) {
  if (draft.selected !== false) return draft.Developer.changed
  return saved.Developer.cursor ? undefined : saved.Developer.entries
}

export function hasAccessChanges(saved: AccessDraft, draft: AccessDraft) {
  return (
    draft.Maintainer.changed.size > 0 ||
    !!memberChanges(saved, draft)?.size ||
    (draft.selected === false && !!saved.Developer.cursor)
  )
}

export function accessChanges(
  saved: AccessDraft,
  draft: AccessDraft,
  revision = 0
): AgentGrantChange[] {
  const changes = new Map<string, AgentGrantChange>()
  for (const list of [draft.Maintainer.changed, memberChanges(saved, draft)]) {
    if (!list) continue
    for (const target of list) {
      const key = grantKey(target)
      if (changes.has(key)) continue
      const role =
        draft.Maintainer.entries.indexOf(target) >= 0
          ? 'Maintainer'
          : draft.selected && draft.Developer.entries.indexOf(target) >= 0
            ? 'Developer'
            : null
      changes.set(key, grantChange(saved, draft, target, role, revision))
    }
  }
  return [...changes.values()]
}

export function savedAccess(draft: AccessDraft): AccessDraft {
  const members =
    draft.selected === false
      ? roleList()
      : roleList(draft.Developer.entries, draft.Developer.cursor)
  return {
    selected: memberScope(members),
    Maintainer: roleList(draft.Maintainer.entries, draft.Maintainer.cursor),
    Developer: members,
  }
}
