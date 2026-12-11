// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCommentAssignment } from './useCommentAssignment'
import { useCommentChildIssue } from './useCommentChildIssue'
import { IssueCommentChildAction } from './IssueCommentChildAction'
import type { CollaborationIssue, CollaborationProject } from '../types'

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

it('persists the parent comment before creating a child and retries without resending or reassigning the parent', async () => {
  const assign = vi.fn(),
    child = vi
      .fn()
      .mockRejectedValueOnce(new Error('Assignment unavailable'))
      .mockResolvedValue({ id: 'child' })
  const send = vi.fn().mockResolvedValue(true)
  let flow!: ReturnType<typeof useCommentAssignment>
  function Harness() {
    flow = useCommentAssignment(
      'Please implement this',
      { options: [{ value: '7', label: 'Owner' }], assign, createChild: child },
      send
    )
    return null
  }
  act(() => root.render(<Harness />))
  act(() => {
    flow.setMode('child')
    flow.setTarget('7')
  })
  await act(() => flow.submit('Please implement this'))
  expect(send).toHaveBeenCalledWith('Please implement this', [], {
    commentOnly: true,
  })
  expect(send.mock.invocationCallOrder[0]).toBeLessThan(
    child.mock.invocationCallOrder[0],
  )
  expect(flow.error).toBe('Assignment unavailable')
  const request = child.mock.calls[0][0]
  await act(() => flow.submit(''))
  expect(send).toHaveBeenCalledOnce()
  expect(child).toHaveBeenLastCalledWith(request)
  expect(assign).not.toHaveBeenCalled()
  expect(flow.pendingChild).toBeNull()
})

it('does not create a child when its parent comment fails', async () => {
  const child = vi.fn(),
    send = vi.fn().mockResolvedValue(false)
  let flow!: ReturnType<typeof useCommentAssignment>
  function Harness() {
    flow = useCommentAssignment(
      'Work',
      { options: [], assign: vi.fn(), createChild: child },
      send,
    )
    return null
  }
  act(() => root.render(<Harness />))
  act(() => flow.setMode('child'))
  await act(() => flow.submit('Work'))
  expect(child).not.toHaveBeenCalled()
})

it('creates one child across assignment failure, keeps the parent unchanged, and preserves its original comment body', async () => {
  const parent = {
    id: 'parent',
    cloud_project_id: 'p',
    sequence_number: 3,
    title: 'Parent',
    priority: 'high',
    assignee_user_id: 9,
  } as CollaborationIssue
  const child = {
    ...parent,
    id: 'child',
    parent_id: 'parent',
    assignee_user_id: null,
  }
  const create = vi.fn().mockResolvedValue(child),
    get = vi.fn().mockResolvedValue(child)
  const assign = vi
    .fn()
    .mockRejectedValueOnce(new Error('Conflict'))
    .mockResolvedValue({ ...child, assignee_user_id: 7 })
  let run!: ReturnType<typeof useCommentChildIssue>
  function Harness() {
    run = useCommentChildIssue({
      port: { issues: { create, get } as never },
      project: { id: 'p', project_store: 'local' } as CollaborationProject,
      parent,
      resolveTarget: async target => target,
      assign,
      onCreated: vi.fn(),
    })
    return null
  }
  act(() => root.render(<Harness />))
  const input = {
    body: 'A request without any mention',
    target: '7',
    requestId: 'operation-1',
    sourceMessageId: 'comment-1',
  }
  await expect(run(input)).rejects.toThrow('Conflict')
  await expect(run(input)).resolves.toMatchObject({
    id: 'child',
    assignee_user_id: 7,
  })
  expect(create).toHaveBeenCalledOnce()
  expect(create).toHaveBeenCalledWith(
    'p',
    expect.objectContaining({
      request_id: 'operation-1',
      parent_id: 'parent',
      assignee_user_id: 7,
      description: expect.stringContaining(input.body),
    })
  )
  expect(assign.mock.calls.every(([source]) => source.id === 'child')).toBe(true)
  expect(parent.assignee_user_id).toBe(9)
})

it('submits normal replies when child assignment becomes unavailable', async () => {
  const send = vi.fn().mockResolvedValue(true)
  let flow!: ReturnType<typeof useCommentAssignment>
  function Harness({ replies = false }: { replies?: boolean }) {
    flow = useCommentAssignment(
      'Reply',
      replies
        ? undefined
        : {
            options: [],
            assign: vi.fn(),
            createChild: vi.fn(),
          },
      send
    )
    return null
  }
  act(() => root.render(<Harness />))
  act(() => flow.setMode('child'))
  act(() => root.render(<Harness replies />))
  expect(flow.mode).toBe('current')
  await act(() => flow.submit('Reply'))
  expect(send).toHaveBeenCalledWith('Reply', [])
})

it('updates the idempotently returned child when a retry changes the title after a lost create response', async () => {
  const createdChild = {
    id: 'child-1',
    cloud_project_id: 'proj-1',
    sequence_number: 2,
    parent_id: 'parent-1',
    title: 'Initial title',
    description: 'Comment body',
    status: 'pending',
    priority: 'medium',
    due_at: null,
    created_by_user_id: 1,
    assignee_user_id: null,
    tags: [],
    sort_order: 0,
    version: 1,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    completed_at: null,
  } as CollaborationIssue
  const updatedChild = { ...createdChild, title: 'Updated title', version: 2 }
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error('Network dropped after server commit'))
    .mockResolvedValueOnce(createdChild)
  const update = vi.fn().mockResolvedValue(updatedChild)
  const get = vi.fn().mockResolvedValue(updatedChild)
  const onCreated = vi.fn()
  let createChild!: ReturnType<typeof useCommentChildIssue>
  function Harness() {
    createChild = useCommentChildIssue({
      port: { issues: { create, update, get } as never },
      project: { id: 'proj-1', project_store: 'backend' } as CollaborationProject,
      parent: { ...createdChild, id: 'parent-1', sequence_number: 1, title: 'Parent' },
      resolveTarget: async target => target,
      assign: async issue => issue,
      onCreated,
    })
    return null
  }
  act(() => root.render(<Harness />))
  await expect(
    createChild({
      body: 'Comment body',
      title: 'Initial title',
      target: '',
      sourceMessageId: 'msg-1',
      requestId: 'req-1',
    })
  ).rejects.toThrow('Network dropped after server commit')

  const result = await createChild({
    body: 'Comment body',
    title: 'Updated title',
    target: '',
    sourceMessageId: 'msg-1',
    requestId: 'req-1',
  })
  expect(update).toHaveBeenCalledExactlyOnceWith('child-1', {
    version: 1,
    title: 'Updated title',
  })
  expect(result.title).toBe('Updated title')
  expect(onCreated).toHaveBeenCalledWith(updatedChild)
})

it('shows a concurrently changed child title for review before retrying the assignment', async () => {
  const parent = {
    id: 'parent',
    cloud_project_id: 'project',
    title: 'Parent',
    sequence_number: 1,
    priority: 'medium',
    version: 1,
  } as CollaborationIssue
  const original = {
    ...parent,
    id: 'child',
    parent_id: parent.id,
    title: 'Original title',
    sequence_number: 2,
  }
  const latest = { ...original, title: 'Concurrent title', version: 2 }
  const create = vi.fn().mockResolvedValue(original)
  const update = vi.fn().mockRejectedValue({ code: 'version_conflict' })
  const get = vi.fn().mockResolvedValue(latest)
  const assign = vi
    .fn()
    .mockRejectedValueOnce(new Error('Assignment unavailable'))
    .mockImplementation(async issue => ({ ...issue, assignee_user_id: 7 }))
  const onComment = vi.fn().mockResolvedValue(undefined)
  function Harness() {
    const createChild = useCommentChildIssue({
      port: { issues: { create, update, get } as never },
      project: { id: 'project', project_store: 'backend' } as CollaborationProject,
      parent,
      resolveTarget: async target => target,
      assign,
      onCreated: vi.fn(),
    })
    return (
      <IssueCommentChildAction
        body="Original title"
        messageId="message"
        assignment={{ options: [{ value: '7', label: 'Owner' }], assign: vi.fn(), createChild }}
        onComment={onComment}
        translate={(key, _fallback, vars) => vars?.title ?? key}
      />
    )
  }
  const element = <T extends HTMLElement>(id: string) =>
    document.querySelector<T>(`[data-testid="${id}"]`)!
  const click = (id: string) => act(async () => element(id).click())
  await act(async () => root.render(<Harness />))
  await click('issue-comment-create-child-message')
  const titleInput = element<HTMLInputElement>('issue-comment-child-title-message')
  const setTitleValue = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        titleInput,
        value
      )
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
  await setTitleValue('😀'.repeat(256))
  await click('issue-comment-child-confirm-message')
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'todo.child_issue_title_too_long'
  )
  expect(create).not.toHaveBeenCalled()
  await setTitleValue('Original title')
  await click('issue-comment-child-assignee-message')
  await click('issue-comment-child-assignee-message-option-7')
  await click('issue-comment-child-confirm-message')
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Assignment unavailable')
  const input = element<HTMLInputElement>('issue-comment-child-title-message')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'My edit'
    )
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('issue-comment-child-confirm-message')
  expect(update).toHaveBeenCalledExactlyOnceWith('child', { version: 1, title: 'My edit' })
  expect(input.value).toBe('Concurrent title')
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'todo.child_issue_title_conflict'
  )
  expect(onComment).not.toHaveBeenCalled()
  await click('issue-comment-child-confirm-message')
  expect(update).toHaveBeenCalledOnce()
  expect(create).toHaveBeenCalledOnce()
  expect(assign).toHaveBeenLastCalledWith(latest, 'user:7', true)
  expect(onComment).toHaveBeenCalledWith(
    expect.stringContaining('Concurrent title'),
    expect.any(String)
  )
})
