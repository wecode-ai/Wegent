// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { AgentGrant, AgentGrantChange, AgentGrantPage } from '../ports/SharedWorkspaceApi'
import { OrderedItemList } from './orderedItemList'

export type GrantTarget = Omit<AgentGrant, 'role'>
export type GrantRole = AgentGrant['role']
export const grantKey = (target: GrantTarget) => target.entity_type + '-' + target.entity_id

export function isGrantTarget({ entity_type, entity_id }: GrantTarget, ownerId: number) {
  // The service accepts canonical decimal strings for positive signed 32-bit IDs.
  return (
    typeof entity_id === 'string' &&
    /^[1-9]\d{0,9}$/.test(entity_id) &&
    Number(entity_id) <= 2_147_483_647 &&
    (entity_type === 'namespace' || (entity_type === 'user' && entity_id !== String(ownerId)))
  )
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
    if (grant.role !== role || !isGrantTarget(grant, ownerId)) continue
    if (!grantEdited(draft, grant)) entries.insert(grant)
  }
  const list = { ...draft[role], entries, cursor: page.next_cursor?.[role] }
  const next = { ...draft, [role]: list }
  if (role === 'Developer' && draft.selected === undefined) next.selected = memberScope(list)
  return next
}

// Each subject has one direct role. Keep the differences from the saved lists
// so both a promotion and its undo cost only two indexed membership updates.
export function editGrant(draft: AccessDraft, target: GrantTarget, role: GrantRole | null) {
  const next = { ...draft }
  if (role === 'Developer') next.selected = true
  for (const level of ['Maintainer', 'Developer'] as const) {
    const list = draft[level]
    if (list.entries.indexOf(target) >= 0 === (role === level)) continue
    const entries = list.entries.snapshot()
    const changed = list.changed.snapshot()
    if (level === role) entries.insert(target)
    else entries.remove(target)
    if (!changed.remove(target)) changed.insert(target)
    next[level] = { ...list, entries, changed }
  }
  return next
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

export function accessChanges(saved: AccessDraft, draft: AccessDraft): AgentGrantChange[] {
  // A new agent has no prior grants. Materialize its selection only at submit.
  if (
    !saved.Developer.entries.size &&
    !saved.Maintainer.entries.size &&
    !saved.Developer.cursor &&
    !saved.Maintainer.cursor
  ) {
    const grants: AgentGrantChange[] = []
    for (const role of ['Maintainer', 'Developer'] as const) {
      if (role === 'Developer' && !draft.selected) continue
      for (const { entity_type, entity_id } of draft[role].entries) {
        grants.push({ entity_type, entity_id, role })
      }
    }
    return grants
  }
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
      changes.set(key, { entity_type: target.entity_type, entity_id: target.entity_id, role })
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
