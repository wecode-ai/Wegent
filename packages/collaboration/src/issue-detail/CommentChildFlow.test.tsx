// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCommentAssignment } from './useCommentAssignment'
import { useCommentChildIssue } from './useCommentChildIssue'
import type { CollaborationIssue, CollaborationProject } from '../types'

let root: Root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  root = createRoot(document.createElement('div'))
})
afterEach(() => root.unmount())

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
      send,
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
      resolveTarget: async (target) => target,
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
    }),
  )
  expect(assign.mock.calls.every(([source]) => source.id === 'child')).toBe(
    true,
  )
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
      send,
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
