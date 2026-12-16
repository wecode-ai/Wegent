// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  AgentAccessGroupPage,
  AgentGrant,
  AgentGrantPage,
  CollaborationAgentAccess,
  SharedWorkspaceApi,
} from '../ports/SharedWorkspaceApi'
import { accessDraft, editGrant, accessChanges, hasAccessChanges } from './agentAccessDraft'
import { AgentAccessPanel } from './AgentAccessPanel'

const user = { entity_type: 'user', entity_id: '12' } as const
const everyone = { entity_type: 'everyone', entity_id: 'all' } as const
const namespace = { entity_type: 'namespace', entity_id: '12' } as const
const group = { ...namespace, display_name: 'Product design' }
const initial: AgentGrant[] = [
  { ...user, role: 'Developer', display_name: 'Daisy' },
  { ...group, role: 'Developer' },
]

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

function element(id: string) {
  return container.querySelector<HTMLButtonElement>('[data-testid="agent-access-' + id + '"]')
}

async function click(id: string) {
  await act(async () => element(id)!.click())
}

async function input(value: string) {
  const field = container.querySelector('input[type="search"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function settleSearch() {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync()
  })
}

function editor() {
  const onDirtyChange = vi.fn()
  const onDraftChange = vi.fn()
  const onSavingChange = vi.fn()
  const onSubmit = vi.fn((event: Event) => event.preventDefault())
  const list = vi.fn<CollaborationAgentAccess['list']>(async () => ({
    items: initial,
  }))
  const listGroups = vi.fn<CollaborationAgentAccess['listGroups']>(async () => ({ items: [group] }))
  const change = vi.fn<CollaborationAgentAccess['change']>(async () => {})
  const searchUsers = vi.fn(async () => [
    { id: 7, user_name: 'Owner' },
    { id: 12, user_name: 'Daisy' },
  ])
  const access: CollaborationAgentAccess = {
    listGroups,
    list,
    change,
    profile: vi.fn(),
    saveProfile: vi.fn(),
  }
  const members = { searchUsers } as unknown as SharedWorkspaceApi['members']
  container.addEventListener('submit', onSubmit)
  const render = (teamId?: number, savingAgent = false, scope = 'default', revision = 0) =>
    act(async () =>
      root.render(
        <form>
          <AgentAccessPanel
            access={access}
            teamId={teamId}
            namespace={scope}
            revision={revision}
            ownerId={7}
            ownerLabel="Owner"
            members={members}
            locale="zh-CN"
            savingAgent={savingAgent}
            onSavingChange={onSavingChange}
            onDirtyChange={onDirtyChange}
            onDraftChange={onDraftChange}
          />
        </form>
      )
    )
  return {
    access,
    render,
    listGroups,
    list,
    change,
    searchUsers,
    onSubmit,
    onDirtyChange,
    onDraftChange,
    onSavingChange,
  }
}

it('keeps creation grants local and distinct across people and authorized groups while searching in a parent form', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { render, listGroups, list, change, searchUsers, onSubmit, onDirtyChange, onDraftChange } =
    editor()
  await render()
  expect(listGroups).not.toHaveBeenCalled()
  await click('add-maintainer')
  expect(element('save')).toBeNull()
  expect(container.querySelectorAll('[data-testid^="agent-access-add-namespace-"]')).toHaveLength(1)
  await click('kind-namespace')
  await input('design')
  await settleSearch()
  expect(listGroups).toHaveBeenLastCalledWith({
    q: 'design',
    signal: expect.any(AbortSignal),
  })
  await click('add-namespace-12')
  expect(searchUsers).not.toHaveBeenCalled()
  expect(element('private')?.textContent).toContain('管理员和维护者')
  await click('selected')
  await click('kind-user')
  listGroups.mockClear()
  await input('Da')
  await input('Dai')
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  element('search')!.dispatchEvent(enter)
  expect(enter.defaultPrevented).toBe(true)
  expect([...container.querySelectorAll('button')].every(button => button.type === 'button')).toBe(
    true
  )
  await settleSearch()
  expect(listGroups).not.toHaveBeenCalled()
  expect(searchUsers).toHaveBeenCalledExactlyOnceWith('Dai')
  expect(element('add-user-7')).toBeNull()
  await click('add-user-12')
  const [getChanges, dirty] = onDraftChange.mock.lastCall!
  expect(dirty).toBe(true)
  expect(getChanges()).toEqual([
    { ...namespace, role: 'Maintainer' },
    { ...user, role: 'Developer' },
  ])
  await render(undefined, true)
  expect(element('remove-user-12')?.disabled).toBe(true)
  expect(element('add-maintainer')?.disabled).toBe(true)
  await render()
  await click('private')
  expect(onDraftChange.mock.lastCall![0]()).toEqual([{ ...namespace, role: 'Maintainer' }])
  expect(getChanges()).toHaveLength(2)
  await click('remove-namespace-12')
  expect(onDraftChange.mock.lastCall![1]).toBe(false)
  expect(onSubmit).not.toHaveBeenCalled()
  expect(onDirtyChange).not.toHaveBeenCalled()
  expect(list).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
})

it('keeps the tail of a mixed page and resumes across sparse group searches without using stale results', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { render, listGroups, onDraftChange } = editor()
  const items = [12, 13, 14, 15, 16].map(id => ({
    ...group,
    entity_id: String(id),
  }))
  let finish!: (page: AgentAccessGroupPage) => void
  listGroups
    .mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    .mockResolvedValueOnce({ items, next_cursor: 'owner:16' })
    .mockResolvedValueOnce({ items: [], next_cursor: 'member:192' })
    .mockResolvedValueOnce({ items: [], next_cursor: 'member:384' })
    .mockResolvedValueOnce({
      items: [{ ...group, entity_id: '17' }],
      next_cursor: null,
    })
  await render()
  await click('selected')
  const previous = listGroups.mock.lastCall![0]!.signal!
  expect(previous.aborted).toBe(false)
  await input('  D  ')
  expect(previous.aborted).toBe(true)
  await settleSearch()
  await act(async () => finish({ items: [{ ...group, entity_id: '99' }] }))
  expect(element('add-namespace-99')).toBeNull()
  expect(element('add-user-12')).not.toBeNull()
  expect(element('add-namespace-12')).not.toBeNull()
  expect(element('add-namespace-15')).not.toBeNull()
  expect(element('add-namespace-16')).toBeNull()
  await click('more')
  expect(listGroups).toHaveBeenLastCalledWith({
    q: 'D',
    cursor: 'owner:16',
    signal: expect.any(AbortSignal),
  })
  expect(element('add-namespace-16')).not.toBeNull()
  await click('more')
  expect(listGroups).toHaveBeenLastCalledWith({
    q: 'D',
    cursor: 'member:192',
    signal: expect.any(AbortSignal),
  })
  expect(element('add-namespace-16')).toBeNull()
  await click('more')
  expect(listGroups).toHaveBeenLastCalledWith({
    q: 'D',
    cursor: 'member:384',
    signal: expect.any(AbortSignal),
  })
  expect(element('more')).toBeNull()
  await click('add-namespace-17')
  expect(onDraftChange.mock.lastCall![0]()).toEqual([
    { entity_type: 'namespace', entity_id: '17', role: 'Developer' },
  ])
})

it('never offers or submits old workspace or noncanonical grants as groups', async () => {
  const { render, list, listGroups, change } = editor()
  const invalid = [
    { ...group, ...everyone },
    { ...group, entity_type: 'workspace' },
    { ...group, entity_id: '012' },
    { ...group, entity_id: 12 },
    { ...group, entity_id: '0' },
    { ...group, entity_id: '2147483648' },
  ]
  list.mockResolvedValueOnce({
    items: invalid.map(target => ({ ...target, role: 'Maintainer' })),
  } as AgentGrantPage)
  listGroups.mockResolvedValueOnce({
    items: [...invalid, group],
  } as AgentAccessGroupPage)
  await render(42)
  expect(element('maintainers-list')).toBeNull()
  await click('selected')
  expect(
    Array.from(element('picker')!.querySelectorAll('[data-testid^="agent-access-add-"]'), item =>
      item.getAttribute('data-testid')
    )
  ).toEqual(['agent-access-add-everyone-all', 'agent-access-add-namespace-12'])
  await click('add-namespace-12')
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...namespace, role: 'Developer' }])
})

it('keeps people pageable when group search fails and retries the current query on return', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { render, listGroups, searchUsers } = editor()
  searchUsers.mockResolvedValue(
    Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      user_name: 'D' + index,
    }))
  )
  listGroups.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new Error('offline'))
  await render()
  await click('selected')
  await input('D')
  await settleSearch()
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  await click('more')
  expect(element('add-user-6')).not.toBeNull()
  await click('picker-previous')
  await settleSearch()
  expect(listGroups).toHaveBeenLastCalledWith({
    q: 'D',
    signal: expect.any(AbortSignal),
  })
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(searchUsers).toHaveBeenCalledOnce()
  await click('more')
  expect(element('add-namespace-12')).not.toBeNull()
})

it('checks a full page of people once before slow groups arrive and checks the next group separately', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { render, list, listGroups, searchUsers } = editor()
  searchUsers.mockResolvedValue(
    Array.from({ length: 5 }, (_, index) => ({
      id: index + 1,
      user_name: 'D' + index,
    }))
  )
  let finish!: (page: AgentAccessGroupPage) => void
  listGroups.mockResolvedValueOnce({ items: [] }).mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  list
    .mockResolvedValueOnce({
      items: [],
      next_cursor: { Maintainer: 'user:25' },
    })
    .mockResolvedValueOnce({
      items: [{ ...initial[0], entity_id: '1', role: 'Maintainer' }],
    })
    .mockResolvedValueOnce({ items: [] })
  await render(42)
  await click('selected')
  await input('D')
  await settleSearch()
  expect(list.mock.lastCall![1]).toMatchObject({
    targets: ['1', '2', '3', '4', '5'].map(entity_id => ({
      entity_type: 'user',
      entity_id,
    })),
  })
  expect(element('add-user-1')).toBeNull()
  expect(element('add-user-5')).not.toBeNull()
  await act(async () => finish({ items: [group] }))
  expect(list).toHaveBeenCalledTimes(2)
  expect(element('add-user-1')).toBeNull()
  await click('more')
  expect(list).toHaveBeenLastCalledWith(42, { targets: [group] })
  expect(element('add-namespace-12')).not.toBeNull()
})

it('preserves the saved baseline on cancel and the whole draft on a rejected promotion and revocation', async () => {
  const { render, change, onDirtyChange, onSavingChange } = editor()
  change.mockRejectedValueOnce(new Error('rejected'))
  await render(42)
  await click('remove-user-12')
  await click('cancel')
  expect(element('remove-user-12')).not.toBeNull()
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  await click('add-maintainer')
  await click('add-namespace-12')
  await click('private')
  expect(change).not.toHaveBeenCalled()
  expect(element('remove-user-12')).toBeNull()
  await click('save')
  const patch = [
    { ...namespace, role: 'Maintainer' },
    { ...user, role: null },
  ]
  expect(change).toHaveBeenCalledExactlyOnceWith(42, patch)
  expect(onSavingChange.mock.calls).toEqual([[true], [false]])
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(element('maintainers-list')?.textContent).toContain(group.display_name)
  await click('save')
  expect(change).toHaveBeenLastCalledWith(42, patch)
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(element('save')?.disabled).toBe(true)
  await click('remove-namespace-12')
  await click('cancel')
  expect(element('maintainers-list')?.textContent).toContain(group.display_name)
  expect(element('remove-user-12')).toBeNull()
})

it('isolates late grants from the previous agent when the new agent needs a retry', async () => {
  const { render, list, change } = editor()
  let finish!: (grants: AgentGrantPage) => void
  const old = new Promise<AgentGrantPage>(resolve => {
    finish = resolve
  })
  list
    .mockReturnValueOnce(old)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [] })
  await render(41)
  await render(42)
  await act(async () => finish({ items: initial }))
  expect(element('panel')).toBeNull()
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  await click('retry')
  expect(list).toHaveBeenLastCalledWith(42)
  expect(element('private')?.textContent).toContain('仅自己')
  expect(element('remove-user-12')).toBeNull()
  expect(change).not.toHaveBeenCalled()
})

it('retains edits through a failed cursor read and only revokes the chosen subject', async () => {
  const { render, list, change } = editor()
  list
    .mockResolvedValueOnce({
      items: [initial[0]],
      next_cursor: { Developer: 'user:12', Maintainer: 'user:18' },
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      items: [initial[1]],
      next_cursor: { Developer: 'namespace:12' },
    })
    .mockResolvedValueOnce({ items: [] })
  await render(42)
  expect(list).toHaveBeenCalledTimes(1)
  await click('remove-user-12')
  await click('members-next')
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  await click('members-retry')
  expect(list).toHaveBeenLastCalledWith(42, {
    role: 'Developer',
    cursor: 'user:12',
  })
  expect(element('remove-user-12')).toBeNull()
  expect(element('remove-namespace-12')).not.toBeNull()
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...user, role: null }])
  expect(element('members-next')).not.toBeNull()
  await click('maintainers-next')
  expect(list).toHaveBeenLastCalledWith(42, {
    role: 'Maintainer',
    cursor: 'user:18',
  })
})

it('checks unpaged picker targets and preserves a promotion when explicitly clearing all members', async () => {
  const { render, list, listGroups, change } = editor()
  const other = { ...group, entity_id: '13' }
  const maintainer = { ...initial[1], role: 'Maintainer' as const }
  let finish!: (page: AgentGrantPage) => void
  listGroups.mockImplementation(async ({ cursor } = {}) =>
    cursor ? { items: [other] } : { items: [group], next_cursor: 'member:120' }
  )
  list
    .mockResolvedValueOnce({
      items: [],
      next_cursor: { Developer: 'user:77', Maintainer: 'user:77' },
    })
    .mockResolvedValueOnce({ items: [maintainer] })
    .mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    .mockResolvedValueOnce({ items: [maintainer] })
    .mockResolvedValueOnce({ items: [initial[1]] })
  await render(42)
  expect(element('save')?.disabled).toBe(true)
  await click('add-member')
  expect(list).toHaveBeenLastCalledWith(42, {
    targets: [{ ...everyone, display_name: '所有人' }, group],
  })
  expect(element('add-namespace-12')).toBeNull()
  await click('more')
  expect(list).toHaveBeenLastCalledWith(42, { targets: [other] })
  expect(element('add-namespace-13')).toBeNull()
  await click('picker-previous')
  await act(async () => finish({ items: [] }))
  expect(element('add-namespace-13')).toBeNull()
  expect(element('add-namespace-12')).toBeNull()
  await click('close-picker')
  await click('add-maintainer')
  expect(element('add-namespace-12')?.textContent).toContain('已可使用')
  await click('add-namespace-12')
  await click('cancel')
  expect(element('members-list')?.textContent).toContain(group.display_name)
  await click('add-maintainer')
  await click('add-namespace-12')
  await click('private')
  expect(container.textContent).toContain('保存后将清空指定对象名单')
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...namespace, role: 'Maintainer' }], {
    clearDevelopers: true,
  })
  expect(element('remove-namespace-12')).not.toBeNull()
  expect(element('members-list')).toBeNull()
})

it('keeps per-subject resources distinct across role edits, clears and undo', () => {
  const project = {
    entity_type: 'project',
    entity_id: '12',
    display_name: 'Demo',
  } as const
  const saved = accessDraft(
    { items: [{ ...initial[0], device_id: '2', model_id: '3' }, initial[1]] },
    7
  )
  const cleared = editGrant(saved, saved, initial[0], 'Developer', {
    device_id: null,
  })
  const promoted = editGrant(saved, cleared, initial[0], 'Maintainer')
  const shared = editGrant(saved, promoted, project, 'Developer', {
    model_id: '3',
  })
  expect(accessChanges(saved, shared)).toEqual([
    { ...user, role: 'Maintainer', device_id: null },
    {
      entity_type: 'project',
      entity_id: '12',
      role: 'Developer',
      model_id: '3',
    },
  ])
  expect(editGrant(saved, shared, project, 'Maintainer')).toBe(shared)
  const all = { ...everyone, display_name: 'Everyone' }
  expect(editGrant(saved, shared, all, 'Maintainer')).toBe(shared)
  expect(editGrant(saved, shared, { ...all, entity_id: '1' }, 'Developer')).toBe(shared)
  const undone = editGrant(saved, promoted, initial[0], 'Developer', {
    device_id: '2',
  })
  expect(hasAccessChanges(saved, undone)).toBe(false)
  const fresh = accessDraft({ items: [] }, 7)
  expect(
    accessChanges(fresh, editGrant(fresh, fresh, group, 'Developer', { device_id: '2' }))
  ).toEqual([{ ...namespace, role: 'Developer', device_id: '2' }])
})

it('offers bound projects only for use and keeps device and model controls separate', async () => {
  const { access, render, change } = editor()
  access.resourceOptions = async () => ({
    devices: [{ id: '9', name: 'Laptop' }],
    models: [],
  })
  access.projectOptions = vi.fn(async () => ({ projects: [{ id: '12', name: 'Demo' }] }))
  await render(42)
  await click('add-maintainer')
  expect(access.projectOptions).not.toHaveBeenCalled()
  expect(element('kind-project')).toBeNull()
  await click('close-picker')
  await click('add-member')
  await click('kind-project')
  await click('add-project-12')
  await click('device_id-project-12')
  await act(async () => {
    document
      .querySelector<HTMLElement>('[data-testid="agent-access-device_id-project-12-option-9"]')!
      .click()
  })
  expect(element('device_id-project-12')?.textContent).toContain('Laptop')
  expect(element('model_id-project-12')).not.toBeNull()
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [
    {
      entity_type: 'project',
      entity_id: '12',
      role: 'Developer',
      device_id: '9',
    },
  ])
})

it('loads resources only for draft recipients and clears only group choices on namespace change', async () => {
  const { access, render, onDraftChange, change } = editor()
  access.resourceOptions = vi.fn(async () => ({
    devices: [{ id: '9', name: 'Personal laptop' }],
    models: [{ id: '8', name: 'Group model', namespace: 'research' }],
  }))
  await render(undefined, false, 'research')
  await click('selected')
  expect(access.resourceOptions).not.toHaveBeenCalled()
  expect(element('kind-project')).toBeNull()
  await click('add-namespace-12')
  expect(onDraftChange.mock.lastCall![0]()).toEqual([{ ...namespace, role: 'Developer' }])
  for (const [field, id] of [
    ['device_id', '9'],
    ['model_id', '8'],
  ]) {
    await click(field + '-namespace-12')
    await act(async () => {
      document
        .querySelector<HTMLElement>(
          `[data-testid="agent-access-${field}-namespace-12-option-${id}"]`
        )!
        .click()
    })
  }
  expect(onDraftChange.mock.lastCall![0]()).toEqual([
    { ...namespace, role: 'Developer', device_id: '9', model_id: '8' },
  ])
  expect(access.resourceOptions).toHaveBeenCalledWith(
    undefined,
    expect.any(AbortSignal),
    'research'
  )
  expect(element('model_id-namespace-12')?.textContent).toContain('research')
  await render(undefined, false, 'support', 1)
  expect(access.resourceOptions).toHaveBeenLastCalledWith(
    undefined,
    expect.any(AbortSignal),
    'support'
  )
  expect(onDraftChange.mock.lastCall![0](1)).toEqual([
    { ...namespace, role: 'Developer', device_id: '9' },
  ])
  expect(element('device_id-namespace-12')?.textContent).toContain('个人')
  expect(element('model_id-namespace-12')?.textContent).toContain('不提供')
  expect(change).not.toHaveBeenCalled()
})

it('offers everyone only as a use recipient and shares no resources by default', async () => {
  const { render, change, access } = editor()
  access.resourceOptions = async () => ({
    devices: [],
    models: [{ id: '33', name: 'Shared model' }],
  })
  await render(42)
  await click('add-maintainer')
  expect(element('add-everyone-all')).toBeNull()
  await click('close-picker')
  await click('add-member')
  await click('kind-user')
  expect(element('add-everyone-all')).toBeNull()
  await click('kind-all')
  await input('Daisy')
  expect(element('add-everyone-all')).toBeNull()
  await input('所有人')
  expect(element('add-everyone-all')?.textContent).toContain('所有登录用户')
  await click('add-everyone-all')
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...everyone, role: 'Developer' }])
  await click('add-member')
  expect(element('add-everyone-all')).toBeNull()
  await click('close-picker')
  await click('model_id-everyone-all')
  await act(async () => {
    document
      .querySelector<HTMLElement>('[data-testid="agent-access-model_id-everyone-all-option-33"]')!
      .click()
  })
  await click('save')
  expect(change).toHaveBeenLastCalledWith(42, [{ ...everyone, role: 'Developer', model_id: '33' }])
  await click('remove-everyone-all')
  await click('save')
  expect(change).toHaveBeenLastCalledWith(42, [{ ...everyone, role: null }])
})
