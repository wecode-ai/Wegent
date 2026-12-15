// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  AgentGrant,
  AgentGrantPage,
  CollaborationAgentAccess,
  SharedWorkspaceApi,
} from '../ports/SharedWorkspaceApi'
import type { CollaborationWorkspace } from '../types'
import { AgentAccessPanel } from './AgentAccessPanel'

const group = { id: '12', location: 'cloud', name: 'Product design', access_role: 'Developer' }
const workspaces = [
  group,
  { ...group, id: '13', is_system_default: true },
  { ...group, id: '14', access_role: 'Viewer' },
  { ...group, id: '15', location: 'local' },
] as CollaborationWorkspace[]

const user = { entity_type: 'user', entity_id: '12' } as const
const workspace = { entity_type: 'workspace', entity_id: '12' } as const
const initial: AgentGrant[] = [
  { ...user, role: 'Developer', display_name: 'Daisy' },
  { ...workspace, role: 'Developer', display_name: group.name },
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

function editor() {
  const onDirtyChange = vi.fn()
  const onDraftChange = vi.fn()
  const onSavingChange = vi.fn()
  const onSubmit = vi.fn((event: Event) => event.preventDefault())
  const list = vi.fn<CollaborationAgentAccess['list']>(async () => ({ items: initial }))
  const change = vi.fn<CollaborationAgentAccess['change']>(async () => {})
  const searchUsers = vi.fn(async () => [
    { id: 7, user_name: 'Owner' },
    { id: 12, user_name: 'Daisy' },
  ])
  const access = { list, change } as unknown as CollaborationAgentAccess
  const members = { searchUsers } as unknown as SharedWorkspaceApi['members']
  container.addEventListener('submit', onSubmit)
  const render = (teamId?: number, savingAgent = false) =>
    act(async () =>
      root.render(
        <form>
          <AgentAccessPanel
            access={access}
            teamId={teamId}
            ownerId={7}
            ownerLabel="Owner"
            members={members}
            workspaces={workspaces}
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
    render,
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
  const { render, list, change, searchUsers, onSubmit, onDirtyChange, onDraftChange } = editor()
  await render()
  await click('add-maintainer')
  expect(element('save')).toBeNull()
  expect(container.querySelectorAll('[data-testid^="agent-access-add-workspace-"]')).toHaveLength(1)
  await click('kind-workspace')
  await input('design')
  await click('add-workspace-12')
  expect(searchUsers).not.toHaveBeenCalled()
  expect(element('private')?.textContent).toContain('仅维护者')
  await click('selected')
  await input('Da')
  await input('Dai')
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  element('search')!.dispatchEvent(enter)
  expect(enter.defaultPrevented).toBe(true)
  expect([...container.querySelectorAll('button')].every(button => button.type === 'button')).toBe(
    true
  )
  await act(async () => {
    await vi.runOnlyPendingTimersAsync()
  })
  expect(searchUsers).toHaveBeenCalledExactlyOnceWith('Dai')
  expect(element('add-user-7')).toBeNull()
  await click('add-user-12')
  const [getChanges, dirty] = onDraftChange.mock.lastCall!
  expect(dirty).toBe(true)
  expect(getChanges()).toEqual([
    { ...workspace, role: 'Maintainer' },
    { ...user, role: 'Developer' },
  ])
  await render(undefined, true)
  expect(element('remove-user-12')?.disabled).toBe(true)
  expect(element('add-maintainer')?.disabled).toBe(true)
  await render()
  await click('private')
  expect(onDraftChange.mock.lastCall![0]()).toEqual([{ ...workspace, role: 'Maintainer' }])
  expect(getChanges()).toHaveLength(2)
  await click('remove-workspace-12')
  expect(onDraftChange.mock.lastCall![1]).toBe(false)
  expect(onSubmit).not.toHaveBeenCalled()
  expect(onDirtyChange).not.toHaveBeenCalled()
  expect(list).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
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
  await click('add-workspace-12')
  await click('private')
  expect(change).not.toHaveBeenCalled()
  expect(element('remove-user-12')).toBeNull()
  await click('save')
  const patch = [
    { ...workspace, role: 'Maintainer' },
    { ...user, role: null },
  ]
  expect(change).toHaveBeenCalledExactlyOnceWith(42, patch)
  expect(onSavingChange.mock.calls).toEqual([[true], [false]])
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(element('maintainers-list')?.textContent).toContain(group.name)
  await click('save')
  expect(change).toHaveBeenLastCalledWith(42, patch)
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(element('save')?.disabled).toBe(true)
  await click('remove-workspace-12')
  await click('cancel')
  expect(element('maintainers-list')?.textContent).toContain(group.name)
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
      next_cursor: { Developer: 'workspace:12' },
    })
    .mockResolvedValueOnce({ items: [] })
  await render(42)
  expect(list).toHaveBeenCalledTimes(1)
  await click('remove-user-12')
  await click('members-next')
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  await click('members-retry')
  expect(list).toHaveBeenLastCalledWith(42, { role: 'Developer', cursor: 'user:12' })
  expect(element('remove-user-12')).toBeNull()
  expect(element('remove-workspace-12')).not.toBeNull()
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...user, role: null }])
  expect(element('members-next')).not.toBeNull()
  await click('maintainers-next')
  expect(list).toHaveBeenLastCalledWith(42, { role: 'Maintainer', cursor: 'user:18' })
})

it('checks unpaged picker targets and preserves a promotion when explicitly clearing all members', async () => {
  const { render, list, change } = editor()
  list
    .mockResolvedValueOnce({
      items: [],
      next_cursor: { Developer: 'user:77', Maintainer: 'user:77' },
    })
    .mockResolvedValueOnce({ items: [{ ...initial[1], role: 'Maintainer' }] })
    .mockResolvedValueOnce({ items: [initial[1]] })
  await render(42)
  expect(element('save')?.disabled).toBe(true)
  await click('add-member')
  expect(list).toHaveBeenLastCalledWith(42, {
    targets: [{ ...workspace, display_name: group.name }],
  })
  expect(element('add-workspace-12')).toBeNull()
  await click('close-picker')
  await click('add-maintainer')
  expect(element('add-workspace-12')?.textContent).toContain('已可使用')
  await click('add-workspace-12')
  await click('cancel')
  expect(element('members-list')?.textContent).toContain(group.name)
  await click('add-maintainer')
  await click('add-workspace-12')
  await click('private')
  expect(container.textContent).toContain('保存后将清空指定成员名单')
  await click('save')
  expect(change).toHaveBeenCalledExactlyOnceWith(42, [{ ...workspace, role: 'Maintainer' }], {
    clearDevelopers: true,
  })
  expect(element('remove-workspace-12')).not.toBeNull()
  expect(element('members-list')).toBeNull()
})
