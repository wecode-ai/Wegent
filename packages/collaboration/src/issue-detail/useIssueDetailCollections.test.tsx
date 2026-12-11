// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type {
  SharedIssueDetailDelivery,
  SharedIssueDetailTaskBinding,
} from './createSharedIssueDetailPort'
import type { TodoEditorProps } from './issueEditorSupport'
import { useIssueDetailCollections } from './useIssueDetailCollections'

it('reports explicit execution artifact failures while retaining data and independent background reads', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const binding: SharedIssueDetailTaskBinding = {
    id: 'binding',
    cloud_project_id: 'project',
    loop_item_id: 'issue',
    task_user_id: 1,
    device_id: 'device',
    task_id: 'run',
    task_title: 'Existing task',
    backend_task_id: null,
    linked_at: '',
  }
  const delivery: SharedIssueDetailDelivery = {
    id: 'delivery',
    loop_item_id: 'issue',
    status: 'delivered',
    assets: [],
    fulfillments: [],
    created_at: '',
    delivered_at: '',
  }
  const listTasks = vi.fn(async () => [binding])
  const listDeliveries = vi.fn(async () => [delivery])
  const empty = { list: vi.fn(async () => []) }
  const props = {
    mode: 'edit',
    item: { id: 'issue', cloud_project_id: 'project' },
    port: {
      taskBindings: { list: listTasks },
      deliveries: { list: listDeliveries },
      attachments: empty,
      collaborators: empty,
      members: empty,
      agents: empty,
      collaborationGroups: empty,
    },
  } as unknown as TodoEditorProps
  let collections!: ReturnType<typeof useIssueDetailCollections>
  function View({ invited = false }: { invited?: boolean }) {
    collections = useIssueDetailCollections(
      invited && props.mode === 'edit'
        ? { ...props, item: { ...props.item, invited_only: true } }
        : props
    )
    return null
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(<View />))
    expect(collections.tasks).toEqual([binding])
    expect(collections.deliveries).toEqual([delivery])

    // Background reads remain independent when a resource is unavailable.
    listTasks.mockRejectedValueOnce(new Error('Binding unavailable'))
    await act(async () => collections.refreshExecutionArtifacts())
    expect(collections.tasks).toEqual([binding])

    listTasks.mockRejectedValueOnce(new Error('Binding unavailable'))
    const newerDelivery = { ...delivery, id: 'newer-delivery' }
    listDeliveries.mockResolvedValueOnce([newerDelivery])
    await act(async () => {
      await expect(collections.refreshExecutionArtifacts(true)).rejects.toThrow(
        'Binding unavailable'
      )
    })
    expect(collections.tasks).toEqual([binding])
    expect(collections.deliveries).toEqual([newerDelivery])

    const newerBinding = { ...binding, id: 'newer-binding' }
    listTasks.mockResolvedValueOnce([newerBinding])
    listDeliveries.mockRejectedValueOnce(new Error('Delivery unavailable'))
    await act(async () => {
      await expect(collections.refreshExecutionArtifacts(true)).rejects.toThrow(
        'Delivery unavailable'
      )
    })
    expect(collections.tasks).toEqual([newerBinding])
    expect(collections.deliveries).toEqual([newerDelivery])

    // A newer background read supersedes the explicit read. Its actual failure
    // must be observed, even when the older request later succeeds.
    let finishOlder!: (rows: SharedIssueDetailTaskBinding[]) => void
    const older = new Promise<SharedIssueDetailTaskBinding[]>(resolve => {
      finishOlder = resolve
    })
    listTasks
      .mockReturnValueOnce(older)
      .mockRejectedValueOnce(new Error('Latest binding unavailable'))
    await act(async () => {
      const refresh = expect(collections.refreshExecutionArtifacts(true)).rejects.toThrow(
        'Latest binding unavailable'
      )
      await collections.refreshTaskBindings()
      await refresh
      finishOlder([binding])
    })
    expect(collections.tasks).toEqual([newerBinding])

    // Conversely, a failed obsolete read does not invalidate a successful replacement.
    let failOlder!: (cause: Error) => void
    const obsolete = new Promise<SharedIssueDetailTaskBinding[]>((_, reject) => {
      failOlder = reject
    })
    listTasks.mockReturnValueOnce(obsolete).mockResolvedValueOnce([binding])
    await act(async () => {
      const refresh = collections.refreshExecutionArtifacts(true)
      await collections.refreshTaskBindings()
      await refresh
      failOlder(new Error('Obsolete binding unavailable'))
    })
    expect(collections.tasks).toEqual([binding])

    // Replacing a binding read after its first result settled must still be
    // observed while the paired delivery read is outstanding.
    let finishDelivery!: (rows: SharedIssueDetailDelivery[]) => void
    const oldDelivery = new Promise<SharedIssueDetailDelivery[]>(resolve => {
      finishDelivery = resolve
    })
    listTasks
      .mockResolvedValueOnce([newerBinding])
      .mockRejectedValueOnce(new Error('Replacement failed'))
    listDeliveries.mockReturnValueOnce(oldDelivery).mockResolvedValueOnce([newerDelivery])
    await act(async () => {
      const refresh = expect(collections.refreshExecutionArtifacts(true)).rejects.toThrow(
        'Replacement failed'
      )
      await Promise.resolve()
      await collections.refreshExecutionArtifacts()
      await refresh
      finishDelivery([delivery])
    })
    expect(collections.tasks).toEqual([newerBinding])
    expect(collections.deliveries).toEqual([newerDelivery])

    let finishFirst!: (rows: SharedIssueDetailTaskBinding[]) => void
    const first = new Promise<SharedIssueDetailTaskBinding[]>(resolve => {
      finishFirst = resolve
    })
    listTasks.mockReturnValueOnce(first).mockResolvedValueOnce([binding])
    await act(async () => {
      const earlier = collections.refreshExecutionArtifacts(true)
      const later = collections.refreshExecutionArtifacts(true)
      await Promise.all([earlier, later])
      finishFirst([newerBinding])
    })
    expect(collections.tasks).toEqual([binding])

    let finishScoped!: (rows: SharedIssueDetailTaskBinding[]) => void
    listTasks.mockReturnValueOnce(new Promise(resolve => { finishScoped = resolve }))
    let rejected!: Promise<void>
    await act(async () => {
      rejected = collections.refreshExecutionArtifacts(true).then(
        () => { throw new Error('Old scope reported successful recovery') },
        cause => expect(cause).toMatchObject({ name: 'AbortError' })
      )
      root.render(<View invited />)
    })
    await rejected
    await act(async () => { finishScoped([newerBinding]) })
    expect(collections.tasks).toEqual([binding])
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
