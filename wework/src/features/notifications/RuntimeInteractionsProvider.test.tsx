// Register provider mocks before importing modules that consume them.
import { context, harness, openStandInQuestion, view } from './runtimeInteractionsProvider.fixtures'
import { setComposerValue } from '@/test/composer'
import { ApiError } from '@/api/http'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useRuntimeTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeWorkListResponse } from '@/types/api'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'

import { RuntimeInteractionsProvider } from './RuntimeInteractionsProvider'
import { createRuntimeInteractionsSource } from './runtimeInteractionsSource'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { createIssueHumanInteractionSource } from './issueHumanInteractionSource'

import {
  ConversationTranslationProvider,
  RequestUserInputCard,
} from '@wegent/collaboration/conversation'
import { useOpenPendingQueue } from './usePendingQueue'
import { nextPendingRow, usePendingWorkRows } from './pendingWorkRows'
import { weworkTaskScheme } from './scheme'
import { canReplyToInteraction, interactionReplyTarget } from './runtimeInteractions'

import {
  interactionQuestion,
  interactionTask,
  interactionTranscript,
} from './runtimeInteractions.fixtures'

function observeInbox(services: object) {
  const options = {
    source: { items: [], services },
    tabs: harness.tabs,
    t: harness.t,
  } as unknown as Parameters<typeof createRuntimeInteractionsSource>[2]
  return createRuntimeInteractionsSource('test:1', [], options).observe(options)
}

function workspaceWork(ids: string[]): RuntimeWorkListResponse {
  const tasks = ids.map(taskId => ({ ...interactionTask.task, taskId }))
  return { projects: [], chats: [{ ...interactionTask.workspace, tasks }], totalTasks: ids.length }
}

describe('unified human response', () => {
  it('retains only the originating task for each native request', async () => {
    const response = interactionTranscript()
    response.messages[0].createdAt = '2026-10-29T00:00:00Z'
    const ids = ['first']
    const listRuntimeWork = async () => workspaceWork(ids)
    const binding = observeInbox({
      runtimeWorkApi: { listRuntimeWork, getRuntimeTranscript: async () => response },
    })
    const stop = binding.subscribe(vi.fn())
    try {
      await binding.getSnapshot().value.refresh()
      ids.push('second')
      await binding.getSnapshot().value.refresh()
      const { nativeItems } = binding.getSnapshot()
      expect(nativeItems.map(item => item.task.task.taskId)).toEqual(ids)
      const summaries = nativeItems.flatMap(({ task }) => [task.task, ...task.workspace.tasks])
      expect(new Set(summaries).size).toBe(ids.length)
    } finally {
      stop()
    }
  })

  it('sends every answer from the pending preview in one structured response', async () => {
    harness.desktop = true
    view(
      {
        ...interactionQuestion,
        questions: [...interactionQuestion.questions!, { id: 'timing', question: 'When?' }],
      },
      undefined,
      true
    )
    fireEvent.click(await screen.findByTestId('interaction-list-item'))
    fireEvent.click(await screen.findByTestId('request-user-input-option-compatibility-1'))
    fireEvent.click(screen.getByTestId('request-user-input-submit-button'))
    expect(await screen.findByText('interactions.incomplete_answers')).toBeInTheDocument()
    setComposerValue(screen.getByTestId('request-user-input-custom-timing'), 'now')
    expect(harness.send).not.toHaveBeenCalled()
    harness.transcript.mockResolvedValueOnce(
      interactionTranscript({
        ...interactionQuestion,
        questions: [...interactionQuestion.questions!, { id: 'timing', question: 'Where?' }],
      })
    )
    fireEvent.click(screen.getByTestId('request-user-input-submit-button'))
    expect(await screen.findByText('interactions.expired')).toBeInTheDocument()
    expect(harness.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('request-user-input-submit-button'))
    await waitFor(() => expect(harness.send).toHaveBeenCalledTimes(1))
    expect(harness.send.mock.calls[0][0].requestUserInputResponse.answers).toEqual({
      compatibility: { answers: ['replace'] },
      timing: { answers: ['now'] },
    })
  })

  it('previews the clicked row and opens a linked tab only on full context', async ({
    onTestFinished,
  }) => {
    harness.desktop = true
    const origin = harness.tabs.activeTab.contentRoute
    onTestFinished(() => {
      harness.tabs.activeTab.contentRoute = origin
    })
    harness.tabs.activeTab.contentRoute = '/pending-interactions?returnTo=board'
    const page = view(undefined, undefined, true, undefined, true, false, 'board')
    const button = await screen.findByTestId('interaction-list-item')
    fireEvent.click(button)
    expect(harness.tabs.openTab).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByTestId('interaction-show-context'))
    const params = new URL(
      harness.tabs.openTab.mock.lastCall![1].contentRoute,
      'https://example.org'
    ).searchParams
    expect(params.get('interaction')).toBe(button.getAttribute('data-interaction-id'))
    expect(params.get('detail')).toBe('1')
    expect(params.get('returnTo')).toBe('board')

    harness.tabs.activeTab.contentRoute = harness.tabs.openTab.mock.lastCall![1].contentRoute
    page.rerenderSource(page.taskSource)
    fireEvent.click(screen.getByTestId('interactions-history'))
    expect(screen.getByTestId('interactions-history-count')).toBeInTheDocument()
    const preview = renderHook(useOpenPendingQueue)
    act(() => preview.result.current(params.get('interaction')!))
    expect(screen.getByTestId('interactions-pending-count')).toBeInTheDocument()
    expect(harness.tabs.openTab).toHaveBeenCalledTimes(1)
  })

  it('prevents dismissal and duplicate submission while a project reply is in flight', async () => {
    view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const submissions = context!.projectSubmissions!
    const id = 'project-issue:backend:project:issue'
    const dismissal = { id: id + ':now', title: 'Issue', question: 'Reply', answeredAt: 0 }
    const finish = submissions.begin(id, dismissal.id)!
    expect(submissions.begin(id, dismissal.id)).toBeUndefined()
    await act(() => context!.dismiss(dismissal))
    expect(context!.history).toHaveLength(0)
    finish()
    await act(() => context!.dismiss(dismissal))
    expect(context!.history[0]?.id).toBe(dismissal.id)
  })

  it('waits for a refresh queued behind a poll before leaving an empty inbox', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    onTestFinished(() => vi.useRealTimers())
    view(undefined, undefined, true, undefined, true, false, 'board')
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const poll = Promise.withResolvers<RuntimeWorkListResponse>()
    const manual = Promise.withResolvers<RuntimeWorkListResponse>()
    harness.list.mockReturnValueOnce(poll.promise).mockReturnValueOnce(manual.promise)
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(context!.loading).toBe(false)
    let refresh!: Promise<void>
    act(() => {
      refresh = context!.refresh()
    })
    await act(() => context!.dismiss(context!.pending[0]))
    expect(context!.pending).toHaveLength(0)
    expect(context!.loading).toBe(true)
    expect(harness.tabs.selectTab).not.toHaveBeenCalled()
    const empty = { projects: [], chats: [], totalTasks: 0 }
    await act(async () => {
      poll.resolve(empty)
      await poll.promise
    })
    expect(context!.loading).toBe(true)
    expect(harness.tabs.selectTab).not.toHaveBeenCalled()
    harness.transcript.mockResolvedValue(
      interactionTranscript({ ...interactionQuestion, itemId: 'later' })
    )
    await act(async () => {
      manual.resolve(empty)
      await refresh
    })
    expect(context!.loading).toBe(false)
    expect(context!.pending.map(item => item.payload.itemId)).toEqual(['later'])
    expect(harness.tabs.selectTab).not.toHaveBeenCalled()
  })

  it('releases failed and detached refreshes without a runtime API', async () => {
    const stale = Promise.withResolvers<{ items: [] }>()
    const inbox = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ items: [] })
    const binding = observeInbox({ localIssueHumanRequestsApi: { inbox } })
    const current = () => binding.getSnapshot().value
    const stop = binding.subscribe(vi.fn())
    const failed = current().refresh()
    expect(current().loading).toBe(true)
    await failed
    expect(current().errors['issue:local']).toBe('offline')
    expect(current().loading).toBe(false)
    const old = current().refresh()
    const queued = current().refresh()
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(2))
    stop()
    await Promise.resolve()
    expect(current().loading).toBe(false)
    const next = binding.subscribe(vi.fn())
    try {
      await current().refresh()
      expect(current().loading).toBe(false)
      expect(current().errors).toEqual({})
      stale.resolve({ items: [] })
      await Promise.all([old, queued])
      expect(current().loading).toBe(false)
      expect(current().errors).toEqual({})
    } finally {
      next()
    }
  })

  it('keeps unchanged requests stable while publishing changed replies independently', async () => {
    const transcript = interactionTranscript()
    transcript.messages[0].createdAt = '2026-10-29T00:00:00Z'
    const updated = interactionTranscript({ ...interactionQuestion, itemId: 'new-request' })
    updated.messages[0].createdAt = transcript.messages[0].createdAt
    const askedAt = Date.parse('2026-10-29T00:01:00Z')
    updated.messages[0].blocks![0].timestamp = askedAt
    harness.list.mockImplementation(async () => workspaceWork(['first', 'second']))
    view(undefined, undefined, false, undefined, false)
    harness.transcript.mockResolvedValue(transcript)
    await waitFor(() => expect(context!.pending).toHaveLength(2))
    const initial = context!.pending
    await act(() => context!.refresh())
    expect(context!.pending).toBe(initial)
    const held = Promise.withResolvers<typeof transcript>()
    harness.transcript.mockImplementation(({ taskId }) =>
      taskId === 'first' ? held.promise : Promise.resolve(updated)
    )
    let refresh!: Promise<void>
    act(() => {
      refresh = context!.refresh()
    })
    await waitFor(() =>
      expect(context!.pending.some(item => item.payload.itemId === 'new-request')).toBe(true)
    )
    expect(context!.pending[0].createdAt).toBe(askedAt)
    expect(context!.loading).toBe(true)
    await act(async () => {
      held.resolve(transcript)
      await refresh
    })
    const first = context!.pending.find(item => item.task.address.taskId === 'first')!
    localStorage.setItem(`wework.interactions:test:1:accepted:${first.id}`, 'true')
    await act(() => context!.refresh())
    expect(context!.pending.map(item => item.task.address.taskId)).toEqual(['second'])
  })

  it('keeps a reopened inbox visible when its last request cleared while hidden', async () => {
    const { taskSource, rerenderSource } = view(
      undefined,
      undefined,
      true,
      undefined,
      true,
      false,
      'board'
    )
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    rerenderSource(taskSource, undefined, true)
    await act(async () => {
      expect(await context!.respond(context!.pending[0], 'keep')).toBe(true)
    })
    expect(context!.pending).toHaveLength(0)
    rerenderSource(taskSource)
    await screen.findByTestId('interactions-empty')
    await act(async () => {
      await context!.refresh()
    })
    expect(harness.tabs.selectTab).not.toHaveBeenCalled()
  })

  it('returns to the previous tab after the last answer without a returnTo parameter', async () => {
    const { taskSource, rerenderSource } = view(
      undefined,
      undefined,
      true,
      undefined,
      true,
      false,
      'board'
    )
    rerenderSource({
      ...taskSource,
      userId: 1,
      services: {
        ...taskSource.services,
        projectSpaceApis: {
          cloud: {
            listMyWork: async () => {
              throw new Error('offline')
            },
          },
        },
      } as unknown as WorkbenchServices,
    })
    await waitFor(() => expect(context!.projectIssues?.errors.backend).toBe('offline'))
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    harness.send.mockResolvedValueOnce({ accepted: false, error: 'rejected' })
    await act(async () => {
      expect(await context!.respond(context!.pending[0], 'keep')).toBe(false)
    })
    expect(context!.pending).toHaveLength(1)
    expect(harness.tabs.selectTab).not.toHaveBeenCalled()
    await act(async () => {
      expect(await context!.respond(context!.pending[0], 'keep')).toBe(true)
    })
    await waitFor(() => expect(harness.tabs.selectTab).toHaveBeenCalledWith('board'))
    expect(harness.tabs.selectTab).toHaveBeenCalledTimes(1)
  })

  it('only republishes filtered Issues when the visible work changes', async () => {
    const { taskSource, rerenderSource } = view(undefined, undefined, true, undefined, false)
    let questionIds: string[] = []
    let urgentId: string | undefined
    const services = {
      localIssueHumanRequestsApi: {
        inbox: async () => ({
          items: questionIds.map(id => ({
            id,
            project_id: 'project',
            issue_id: 'two',
            root_comment_id: 'root',
            item_id: id,
            runtime_device_id: 'device',
            runtime_task_id: 'two',
            question: id,
            status: 'pending',
            created_at: '2026-10-29T00:00:00Z',
          })),
        }),
        list: async () => ({ items: [] }),
      },
      projectSpaceApis: {
        local: {
          listMyWork: async () => ({
            items: ['one', 'two'].map(id => ({
              id,
              priority: id === urgentId ? 'urgent' : 'none',
              title: id,
              project_name: 'Project',
              cloud_project_id: 'project',
              assignee_user_id: 0,
              status: 'inbox',
              created_at: id === 'one' ? '2026-10-31T00:00:00Z' : '2026-10-30T00:00:00Z',
              updated_at: id === 'one' ? '2026-10-31T00:00:00Z' : '2026-10-30T00:00:00Z',
            })),
          }),
        },
      },
    } as unknown as WorkbenchServices
    const store = new RuntimeTaskLifecycleStore('project-issue-filter')
    const inventory = renderHook(
      (runtimeWork: RuntimeWorkListResponse) =>
        useRuntimeTaskReminders({
          runtimeWork,
          lifecycleStore: store,
          lifecycleSnapshot: store.getSnapshot(),
        }),
      { initialProps: { projects: [], chats: [], totalTasks: 0 } as RuntimeWorkListResponse }
    )
    const update = (...runningIds: string[]) => {
      const tasks = ['one', 'two', 'other', 'also-one'].map(taskId => ({
        ...interactionTask.task,
        taskId,
        interactionStatus: null,
        runtimeHandle: {
          origin: {
            projectStore: 'local',
            cloudProjectId: 'project',
            loopItemId: taskId === 'also-one' ? 'one' : taskId,
          },
        },
        running: runningIds.includes(taskId),
      }))
      inventory.rerender({
        projects: [],
        chats: [{ ...interactionTask.workspace, tasks }],
        totalTasks: tasks.length,
      })
      rerenderSource({ ...taskSource, services, ...inventory.result.current })
    }
    update('one')
    await waitFor(() => expect(context?.pendingProjectCount).toBe(1))
    const visible = context?.projectIssues
    const readAt = Date.parse('2026-10-30T00:00:00Z')
    expect(visible?.unreadCount(readAt)).toBe(0)
    expect(visible?.assignmentCount()).toEqual({ count: 2, complete: true })
    // Another window can acknowledge an older snapshot without a new work page.
    expect(visible?.assignmentCount({ local: readAt }).count).toBe(1)
    expect(visible?.assignmentCount({ local: Date.parse('2026-10-31T00:00:00Z') }).count).toBe(0)
    expect(screen.getByTestId('interaction-list-item')).toHaveTextContent('two')
    update('one', 'other')
    expect(context?.projectIssues).toBe(visible)
    update('one', 'also-one')
    update('also-one')
    expect(context?.projectIssues).toBe(visible)
    update('two')
    expect(screen.getByTestId('interaction-list-item')).toHaveTextContent('one')
    expect(context?.projectIssues?.unreadCount(readAt)).toBe(1)
    update()
    expect(context?.pendingProjectCount).toBe(2)
    expect(context?.projectIssues?.unreadCount(readAt)).toBe(1)
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(2)

    // A remote handoff can replace the selected Issue with a question in one update.
    // Advance once, and keep the selection when the previous Issue reappears.
    fireEvent.click(screen.getAllByTestId('interaction-list-item')[1])
    update('two')
    expect(screen.getByTestId('interaction-list-item')).toHaveAttribute('aria-pressed', 'true')
    update()
    questionIds = ['first', 'second']
    await act(() => context!.refresh())
    // Header navigation follows the rendered queue, including equal timestamps and wraparound.
    const checkSuccessors = () => {
      const ids = screen
        .getAllByTestId('interaction-list-item')
        .map(row => row.dataset.interactionId!)
      const items = vi.spyOn(context!.projectIssues!, 'items', 'get')
      expect(ids.map(id => nextPendingRow(context!, id)?.id)).toEqual([...ids.slice(1), ids[0]])
      expect(items).not.toHaveBeenCalled()
      items.mockRestore()
    }
    checkSuccessors()
    expect(context!.projectIssues!.items.map(row => row.item.id)).toEqual(['one'])
    expect(
      screen
        .getAllByTestId('interaction-list-item')
        .find(row => row.getAttribute('aria-pressed') === 'true')
    ).toHaveTextContent('one')
    update('two')
    questionIds = ['second']
    await act(() => context!.refresh())
    update()
    expect(context!.pending.map(item => item.question)).toEqual(['second'])
    // A direct question outranks a newer progress update until the latter becomes urgent.
    expect(screen.getAllByTestId('interaction-list-item')[0]).toHaveTextContent('second')
    urgentId = 'one'
    await act(() => context!.refresh())
    checkSuccessors()
    expect(screen.getAllByTestId('interaction-list-item')[0]).toHaveTextContent('one')
    expect(context!.projectIssues!.items.map(row => row.item.id)).toEqual(['one'])
    questionIds = []
    urgentId = undefined
    await act(() => context!.refresh())
    expect(context!.projectIssues!.items.map(row => row.item.id)).toEqual(['one', 'two'])
    urgentId = 'two'
    await act(() => context!.refresh())
    expect(context!.projectIssues!.items.map(row => row.item.id)).toEqual(['two', 'one'])
    expect(context!.projectIssues!.first?.item.id).toBe('two')
    expect(context!.projectIssues!.newest).toBe(Date.parse('2026-10-31T00:00:00Z'))
    expect(screen.getAllByTestId('interaction-list-item')[0]).toHaveTextContent('two')

    fireEvent.click(screen.getByTestId('interactions-dismiss-all'))
    await waitFor(() => expect(context!.pendingProjectCount).toBe(0))
    expect(context!.history.filter(item => item.dismissed)).toHaveLength(2)
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('keeps the shared inbox snapshot stable across empty polls', async () => {
    const source = createIssueHumanInteractionSource(
      {
        inbox: async () => ({ items: [] }),
        list: vi.fn(),
        assign: vi.fn(),
      },
      'backend',
      []
    )
    const unsubscribe = source.subscribe(vi.fn())
    const snapshot = source.getSnapshot()
    try {
      await source.refresh()
      expect(source.getSnapshot()).toBe(snapshot)
    } finally {
      unsubscribe()
    }
  })

  it('never writes a stale shared draft into the answer input during IME composition', async () => {
    function Answer() {
      const interactions = useRuntimeInteractions()
      if (!interactions) return null
      return (
        <ConversationTranslationProvider translate={key => key}>
          <RequestUserInputCard
            payload={{ questions: [{ id: 'details', question: 'Details' }] }}
            draftAnswers={{ details: interactions.drafts.ime ?? '' }}
            onDraftAnswersChange={answers => interactions.setDraft('ime', answers.details)}
          />
        </ConversationTranslationProvider>
      )
    }
    render(
      <RuntimeInteractionsProvider accountKey="ime">
        <Answer />
      </RuntimeInteractionsProvider>
    )
    const input = (await screen.findByTestId(
      'request-user-input-custom-details'
    )) as HTMLElement & { value: string }
    const value = Object.getOwnPropertyDescriptor(input, 'value')!
    const writes: string[] = []
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return value.get!.call(this)
      },
      set(text: string) {
        writes.push(text)
        value.set!.call(this, text)
      },
    })
    input.focus()
    fireEvent.compositionStart(input)
    act(() => value.set!.call(input, 'ni'))
    fireEvent.input(input, { isComposing: true })
    expect(writes).not.toContain('')
    expect(input).toHaveValue('ni')
    expect(input).toHaveFocus()
    act(() => value.set!.call(input, '你好'))
    fireEvent.input(input, { isComposing: true })
    fireEvent.compositionEnd(input, { data: '你好' })
    expect(writes).not.toContain('ni')
    expect(input).toHaveValue('你好')
  })

  it('locks and revalidates an entity-owned send, then prevents a duplicate native submission', async () => {
    view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    const nativeSend = vi.fn(async () => true)
    await act(async () => {
      expect(await context!.respond(item, 'keep', { send: nativeSend })).toBe(true)
      expect(await context!.respond(item, 'keep', { send: nativeSend })).toBe(false)
    })
    expect(nativeSend).toHaveBeenCalledOnce()
    expect(harness.send).not.toHaveBeenCalled()
    expect(harness.guide).not.toHaveBeenCalled()
    expect(context!.history).toHaveLength(1)
  })

  it('does not call an entity-owned sender when its request is no longer live', async () => {
    view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    harness.transcript.mockResolvedValue({ ...interactionTranscript(), messages: [] })
    const nativeSend = vi.fn(async () => true)
    await act(async () => {
      expect(await context!.respond(item, 'keep', { send: nativeSend })).toBe(false)
    })
    expect(nativeSend).not.toHaveBeenCalled()
    expect(context!.history).toHaveLength(0)
  })
  it.each([true, false])(
    'serializes replies across provider instances and permits retry only after failure (accepted=%s)',
    async accepted => {
      harness.list.mockResolvedValue({
        projects: [],
        chats: [{ ...interactionTask.workspace, tasks: [interactionTask.task] }],
        totalTasks: 1,
      })
      view()
      await waitFor(() => expect(context!.pending).toHaveLength(1))
      const first = context!
      view()
      await waitFor(() => expect(context).not.toBe(first))
      await waitFor(() => expect(context!.pending[0]?.cached).not.toBe(true))
      const second = context!
      let finish!: (result: { accepted: boolean }) => void
      harness.send.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      let firstReply!: Promise<boolean>, secondReply!: Promise<boolean>
      act(() => {
        firstReply = first.respond(first.pending[0], 'first answer')
      })
      await waitFor(() => expect(harness.send).toHaveBeenCalledTimes(1))
      act(() => {
        secondReply = second.respond(second.pending[0], 'second answer')
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(harness.send).toHaveBeenCalledTimes(1)
      await act(async () => {
        finish({ accepted })
        expect(await firstReply).toBe(accepted)
        expect(await secondReply).toBe(!accepted)
      })
      expect(harness.send).toHaveBeenCalledTimes(accepted ? 1 : 2)
    }
  )

  it('rejects a stale response without discarding its unsent text after its acceptance marker has been cleaned', async () => {
    const first = view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    await act(async () => {
      expect(await context!.respond(item, 'first answer')).toBe(true)
    })
    const marker = `wework.interactions:test:1:accepted:${item.id}`
    expect(localStorage.getItem(marker)).toBe('true')
    localStorage.removeItem(marker)
    act(() => context!.setDraft(item.id, 'stale second answer'))
    await act(async () => {
      expect(await context!.respond(item, 'stale second answer')).toBe(false)
    })
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(context!.errors).toEqual({})
    expect(context!.drafts[item.id]).toBe('stale second answer')
    expect(context!.replyDrafts).toEqual([expect.objectContaining({ text: 'stale second answer' })])
    expect(screen.queryByTestId('interaction-unsent-text')).toBeNull()
    fireEvent.click(screen.getByTestId('interactions-history'))
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(1)
    expect(screen.getByTestId('interaction-unsent-text')).toHaveValue('stale second answer')

    expect(screen.getByTestId('original-notification-entity')).toBeVisible()
    fireEvent.click(screen.getByTestId('interaction-show-context'))
    expect(screen.queryByTestId('original-notification-entity')).toBeNull()
    fireEvent.click(screen.getByTestId('interaction-show-context'))
    expect(screen.getByTestId('original-notification-entity')).toBeVisible()

    // The draft must still be reachable when its question falls outside the last 100 entries.
    const entry = context!.replyDrafts[0].interaction
    first.unmount()
    const key = 'wework.interactions:test:1:drafts'
    localStorage.setItem(
      key,
      JSON.stringify({
        ...JSON.parse(localStorage.getItem(key)!),
        middle: {
          text: 'newer draft',
          interaction: { ...entry, id: 'middle', answeredAt: entry.answeredAt + 1 },
          nativeReplyIds: [],
        },
      })
    )
    localStorage.setItem(
      'wework.interactions:test:1:history',
      JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({
          ...entry,
          id: `newer-${i}`,
          answeredAt: entry.answeredAt + i + 2,
        }))
      )
    )
    view(undefined, undefined, true, undefined, false)
    fireEvent.click(screen.getByTestId('interactions-history'))
    expect(screen.getByTestId('interactions-history-count')).toHaveTextContent('102')
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(100)
    expect(screen.queryByTestId('interaction-unsent-text')).toBeNull()
    fireEvent.click(screen.getByTestId('interaction-history-pages-next'))
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(2)
    fireEvent.click(screen.getAllByTestId('interaction-draft-label')[0])
    expect(screen.getByTestId('interaction-unsent-text')).toHaveValue('newer draft')
    fireEvent.click(screen.getByTestId('interaction-discard-unsent'))
    await waitFor(() => expect(screen.getAllByTestId('interaction-draft-label')).toHaveLength(1))
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('interaction-draft-label'))
    expect(screen.getByTestId('interaction-unsent-text')).toHaveValue('stale second answer')
    fireEvent.click(screen.getByTestId('interaction-discard-unsent'))
    await waitFor(() => expect(screen.queryByTestId('interaction-draft-label')).toBeNull())
    expect(context!.history).toHaveLength(100)
    expect(screen.getAllByTestId('interaction-list-item')).toHaveLength(100)
  })

  it('does not replay a failed native answer or overwrite its draft after renderer reload', async () => {
    harness.desktop = true
    harness.send.mockResolvedValue({ accepted: false, error: 'rejected' })
    let replies = [{ id: 'native-reload', interactionId: '', text: 'original native text' }]
    let failedAcknowledgement = false
    harness.host.mockImplementation(async (command: string) => {
      if (command === 'notification.pendingReplies') return replies[0]?.interactionId ? replies : []
      if (command === 'notification.acknowledgeReply') {
        if (!failedAcknowledgement) {
          failedAcknowledgement = true
          throw new Error('host unavailable')
        }
        replies = []
      }
    })
    const first = view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const id = context!.pending[0].id
    replies[0].interactionId = id
    act(() => harness.hostListeners.forEach(listener => listener({ type: 'notification-reply' })))
    await waitFor(() => expect(failedAcknowledgement).toBe(true))
    act(() => context!.setDraft(id, 'edited before reload'))
    await waitFor(() =>
      expect(localStorage.getItem('wework.interactions:test:1:drafts')).toContain(
        'edited before reload'
      )
    )
    first.unmount()
    view()
    await waitFor(() => expect(replies).toEqual([]))
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(context!.drafts[id]).toBe('edited before reload')
    expect(context!.history).toEqual([])
  })

  it('does not dispatch an old-account answer after its attachment upload finishes', async () => {
    const rendered = view()
    let finish!: (value: { id: number; filename: string; status: 'ready' }) => void
    const upload = vi.fn(
      () =>
        new Promise<{ id: number; filename: string; status: 'ready' }>(resolve => {
          finish = resolve
        })
    )
    const source = {
      ...rendered.taskSource,
      devices: [{ device_id: 'device', device_type: 'cloud' }] as NonNullable<
        typeof rendered.taskSource.devices
      >,
      services: {
        ...rendered.taskSource.services!,
        attachmentApi: { uploadLocalAttachmentToCloud: upload },
      } as typeof rendered.taskSource.services,
    }
    rendered.rerenderSource(source)
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    let reply!: Promise<boolean>
    act(() => {
      reply = context!.respond(item, '', {
        response: {
          itemId: item.payload.itemId,
          answers: {
            compatibility: {
              answers: [''],
              attachments: [
                { id: -1, filename: 'brief.txt', local_path: '/tmp/brief.txt', status: 'ready' },
              ],
            },
          },
        },
      })
    })
    await waitFor(() => expect(upload).toHaveBeenCalledOnce())
    rendered.rerenderSource({ ...source, items: [] }, 'test:2')
    await act(async () => {
      finish({ id: 42, filename: 'brief.txt', status: 'ready' })
      expect(await reply).toBe(false)
    })
    expect(harness.send).not.toHaveBeenCalled()
    expect(context!.drafts).toEqual({})
    expect(context!.history).toEqual([])
  })

  it('keeps an accepted old-account reply out of the new account state', async () => {
    let accept!: (result: { accepted: boolean }) => void
    harness.send.mockImplementation(
      () =>
        new Promise(resolve => {
          accept = resolve
        })
    )
    const rendered = view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    let reply!: Promise<boolean>
    act(() => {
      reply = context!.respond(context!.pending[0], 'keep')
    })
    await waitFor(() => expect(harness.send).toHaveBeenCalledTimes(1))
    rendered.rerenderSource({ ...rendered.taskSource, items: [] }, 'test:2')
    await act(async () => {
      accept({ accepted: true })
      expect(await reply).toBe(true)
    })
    expect(context!.history).toEqual([])
    expect(context!.drafts).toEqual({})
    expect(context!.busy.size).toBe(0)
    expect(context!.errors).toEqual({})
    expect(context!.notice).toBeNull()
  })

  it('routes a running async answer through attachment preparation before guidance', async () => {
    const task = {
      ...interactionTask,
      lifecycle: { turn: { active: true } },
    } as typeof interactionTask
    view(interactionQuestion, task, false, undefined, true, true)
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    await act(async () => {
      expect(await context!.respond(context!.pending[0], 'keep')).toBe(true)
    })
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({
        address: interactionTask.address,
        message: 'keep',
        requestUserInputResponse: expect.objectContaining({ delivery: 'async' }),
      })
    )
    expect(harness.guide).not.toHaveBeenCalled()
    expect(context!.pending).toHaveLength(0)
  })

  it('retains non-image attachments and the pending reminder after a rejected running answer', async () => {
    view(interactionQuestion, {
      ...interactionTask,
      lifecycle: { turn: { active: true } },
    } as typeof interactionTask)
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    const file = {
      id: 42,
      filename: 'brief.txt',
      mime_type: 'text/plain',
      status: 'ready' as const,
    }
    const response = {
      itemId: item.payload.itemId,
      requestId: item.payload.requestId,
      answers: { [item.payload.questions![0].id!]: { answers: [''], attachments: [file] } },
    }
    harness.send.mockResolvedValueOnce({ accepted: false, error: 'Offline' })
    await act(async () => expect(await context!.respond(item, '', { response })).toBe(false))
    expect(context!.pending).toHaveLength(1)
    await act(async () => expect(await context!.respond(item, '', { response })).toBe(true))
    expect(harness.send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        address: interactionTask.address,
        attachments: [file],
        requestUserInputResponse: { ...response, delivery: 'async' },
      })
    )
    expect(harness.guide).not.toHaveBeenCalled()
    expect(context!.pending).toHaveLength(0)
  })

  it.each([false, true])(
    'lets the owning executor restore its saved model for an async response (handle only: %s)',
    async handleOnly => {
      const modelSelection = {
        modelName: 'team-review-model',
        modelType: 'user' as const,
        options: { reasoning: 'high', weworkCloudModelNamespace: 'team' },
      }
      const task = {
        ...interactionTask,
        task: {
          ...interactionTask.task,
          ...(handleOnly ? { runtimeHandle: { modelSelection } } : { modelSelection }),
        },
      }
      view(interactionQuestion, task)
      await waitFor(() => expect(context!.pending).toHaveLength(1))
      await act(async () => {
        expect(await context!.respond(context!.pending[0], 'keep')).toBe(true)
      })
      expect(harness.send).toHaveBeenCalledWith(
        expect.objectContaining({
          address: interactionTask.address,
          requestUserInputResponse: expect.objectContaining({ delivery: 'async' }),
        })
      )
      expect(harness.send.mock.calls[0][0]).not.toHaveProperty('modelId')
      expect(harness.send.mock.calls[0][0]).not.toHaveProperty('executionRequest')
    }
  )

  it('answers a synchronous request with its identity instead of creating a user turn', async () => {
    view({ ...interactionQuestion, delivery: undefined, requestId: 22, interactionScope: 'turn-1' })
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    await act(async () => {
      await context!.respond(context!.pending[0], 'keep')
    })
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUserInputResponse: expect.objectContaining({
          requestId: 22,
          interactionScope: 'turn-1',
          answers: { compatibility: { answers: ['keep'] } },
        }),
      })
    )
  })

  it('indexes the pending command by its task and device', async () => {
    view({
      ...interactionQuestion,
      interactionKind: 'approval',
      approvalKind: 'command',
      command: 'pnpm test',
    })
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const address = context!.pending[0].task.address
    expect(context!.pendingCommandApproval?.(address)?.payload.command).toBe('pnpm test')
    expect(
      context!.pendingCommandApproval?.({ ...address, deviceId: 'another-device' })
    ).toBeUndefined()
  })

  it('never turns an execution approval into an ordinary reply', async () => {
    view({ ...interactionQuestion, approvalKind: 'command' })
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    await act(async () => {
      expect(await context!.respond(context!.pending[0], 'Allow')).toBe(false)
    })
    expect(harness.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('interaction-show-context'))
    expect(await screen.findByTestId('original-notification-entity')).toBeInTheDocument()
    expect(canReplyToInteraction(context!.pending[0])).toBe(false)
  })

  it('backs off missing Issues without retiring questions and rechecks access on refresh', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    onTestFinished(() => vi.useRealTimers())
    const { item, list } = await openStandInQuestion()
    list.mockClear().mockRejectedValue(new ApiError('Issue not found', 404))
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(list).toHaveBeenCalledOnce()
    expect(context!.pending[0]).toMatchObject({ id: item.id, replyUnavailable: true })
    await act(() => vi.advanceTimersByTimeAsync(270_000))
    expect(list).toHaveBeenCalledOnce()
    expect(context!.history).toHaveLength(0)
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(list).toHaveBeenCalledTimes(2)
    const blocked = context!.pending[0]
    expect(canReplyToInteraction(blocked)).toBe(false)
    list.mockResolvedValue({ items: [] })
    await act(() => context!.refresh())
    expect(canReplyToInteraction(context!.pending[0])).toBe(true)
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(list).toHaveBeenCalledTimes(4)
  })

  it('rechecks a failed lookup on send and only delivers a verified private reply', async () => {
    const { list } = await openStandInQuestion()
    list.mockRejectedValue(new ApiError('Issue not found', 404))
    await act(() => context!.refresh())
    const blocked = context!.pending[0]
    await act(async () => {
      context!.setDraft(blocked.id, 'keep')
      expect(await context!.respond(blocked, 'keep')).toBe(false)
    })
    expect(harness.send).not.toHaveBeenCalled()
    expect(context!.drafts[blocked.id]).toBe('keep')
    list.mockResolvedValue({ items: [] })
    await act(async () => {
      expect(await context!.respond(blocked, 'keep')).toBe(true)
    })
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({ conversationContext: 'private_discussion' })
    )
  })

  it('keeps local owner replies private without a cloud session and rejects a changed owner', async () => {
    const { item, transcript, origin } = await openStandInQuestion(undefined, true)
    harness.transcript.mockResolvedValueOnce({ ...transcript, origin: { ...origin, userId: 8 } })
    await act(async () => {
      expect(await context!.respond(item, 'keep')).toBe(false)
      expect(harness.send).not.toHaveBeenCalled()
      expect(await context!.respond(item, 'keep')).toBe(true)
    })
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationContext: 'private_discussion',
        address: interactionTask.address,
      })
    )
  })

  it('rechecks the owner and shared handoff before answering a private Issue question', async () => {
    const { item, list, transcript, origin } = await openStandInQuestion()
    const { result: queue } = renderHook(() => usePendingWorkRows(context!))
    expect(queue.current.byId.get(item.id)?.originalUrl).toBe(weworkTaskScheme(item.task.address))
    expect(item.createdAt).toBe(Date.parse('2026-10-29T00:00:00Z'))
    expect(item.createdAtInferred).toBe(true)
    const postComment = vi.fn(async () => true)
    await act(async () => {
      expect(await context!.respond(item, 'keep', { send: postComment })).toBe(false)
      harness.transcript.mockResolvedValueOnce({ ...transcript, origin: { ...origin, userId: 8 } })
      expect(await context!.respond(item, 'keep')).toBe(false)
      list.mockRejectedValueOnce(new Error('Access revoked'))
      expect(await context!.respond(item, 'keep')).toBe(false)
      list.mockResolvedValueOnce({
        items: [
          {
            item_id: interactionQuestion.itemId,
            runtime_task_id: interactionTask.address.taskId,
            recipient_user_id: 8,
            status: 'pending',
          },
        ],
      })
      expect(await context!.respond(item, 'keep')).toBe(false)
    })
    expect(postComment).not.toHaveBeenCalled()
    expect(harness.send).not.toHaveBeenCalled()
    expect(context!.history).toHaveLength(0)
    await act(async () => {
      expect(await context!.respond(item, 'keep')).toBe(true)
    })
    expect(harness.send).toHaveBeenCalledWith(
      expect.objectContaining({
        address: interactionTask.address,
        conversationContext: 'private_discussion',
        queueIfBusy: true,
        requestUserInputResponse: expect.objectContaining({
          itemId: interactionQuestion.itemId,
          delivery: 'async',
          answers: { compatibility: { answers: ['keep'] } },
        }),
      })
    )
    expect(context!.history[0]).toMatchObject({ id: item.id, source: 'stand_in' })
  })

  it('retires only earlier async questions when an Issue closes during a poll', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    onTestFinished(() => vi.useRealTimers())
    const before = '2026-10-30T11:00:00Z'
    const at = '2026-10-30T12:00:00Z'
    const { item, list, transcript } = await openStandInQuestion(before)
    const poll = Promise.withResolvers<RuntimeWorkListResponse>()
    harness.list.mockClear().mockReturnValueOnce(poll.promise)
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(harness.list).toHaveBeenCalledOnce()
    const blocks = transcript.messages[0].blocks!
    const initial = blocks[0]
    for (const [id, createdAt, changes] of [
      ['older', before, {}],
      ['new', '2026-10-30T12:01:00Z', {}],
      ['same', at, {}],
      ['unknown', undefined, {}],
      [
        'multi',
        undefined,
        {
          questions: [...interactionQuestion.questions!, { id: 'second', question: 'When?' }],
        },
      ],
      ['sync', before, { delivery: undefined }],
      ['approval', before, { interactionKind: 'approval', approvalKind: 'command' }],
    ] as const) {
      blocks.push({
        ...initial,
        id,
        createdAt,
        render_payload: { ...interactionQuestion, itemId: id, ...changes },
      })
    }
    const issue = { project_id: '22', issue_id: 'issue', status: 'archived', status_changed_at: at }
    const shared = ['multi', 'same'].map(item_id => ({
      id: item_id,
      item_id,
      runtime_task_id: item.task.address.taskId,
      recipient_user_id: 7,
      status: 'pending',
    }))
    list.mockClear().mockResolvedValue({ items: shared, issue })
    act(() => context!.setDraft(item.id, 'keep'))
    harness.commitStorage.mockClear()
    const done = vi.fn()
    const refreshes = [context!.refresh().then(done), context!.refresh().then(done)]
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(done).not.toHaveBeenCalled()
    await act(async () => {
      poll.resolve({ projects: [], chats: [], totalTasks: 0 })
      await Promise.all(refreshes)
    })
    expect(harness.list).toHaveBeenCalledTimes(2)
    expect(list).toHaveBeenCalledTimes(1)
    expect(
      harness.commitStorage.mock.calls.filter(([key]) => key.endsWith(':history'))
    ).toHaveLength(1)
    expect(context!.history).toHaveLength(2)
    expect(context!.history).toContainEqual(
      expect.objectContaining({
        id: item.id,
        issueClosure: { status: 'archived', at: Date.parse(at) },
      })
    )
    expect(context!.replyDrafts[0]).toMatchObject({ text: 'keep', interaction: { id: item.id } })
    const remaining = ['approval', 'multi', 'new', 'same', 'sync', 'unknown']
    expect(context!.pending.map(row => row.payload.itemId).sort()).toEqual(remaining)
    for (const row of context!.pending) {
      expect(interactionReplyTarget(row)).toBe(
        ['new', 'unknown'].includes(row.payload.itemId!) ? 'owner' : null
      )
    }
    list.mockResolvedValue({ items: [], issue: { ...issue, status: 'in_progress' } })
    await act(() => context!.refresh())
    expect(context!.pending.map(row => row.payload.itemId).sort()).toEqual(remaining)
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('archives a just-closed Issue without sending the assistant reply or losing its draft', async () => {
    const questionTime = '2026-10-30T11:00:00Z'
    const { item, list } = await openStandInQuestion(questionTime)
    expect(item.createdAt).toBe(Date.parse(questionTime))
    act(() => context!.setDraft(item.id, 'keep'))
    const closedAt = '2026-10-30T12:00:00Z'
    list.mockResolvedValue({
      items: [],
      issue: {
        project_id: '22',
        issue_id: 'issue',
        status: 'completed',
        status_changed_at: closedAt,
      },
    })
    await act(async () => {
      expect(await context!.respond(item, 'keep')).toBe(false)
    })
    expect(harness.send).not.toHaveBeenCalled()
    expect(context!.pending).toHaveLength(0)
    expect(context!.history[0]).toMatchObject({
      id: item.id,
      issueClosure: { status: 'completed', at: Date.parse(closedAt) },
      answeredAt: Date.parse(closedAt),
    })
    expect(context!.replyDrafts[0]).toMatchObject({ text: 'keep', interaction: { id: item.id } })
    fireEvent.click(screen.getByTestId('interactions-history'))
    expect(screen.getByTestId('interaction-unsent-text')).toHaveValue('keep')
    expect(screen.queryByTestId('original-notification-entity')).toBeNull()
    fireEvent.click(screen.getByTestId('interaction-show-context'))
    expect(screen.getByTestId('original-notification-entity')).toBeVisible()
  })

  it('revalidates a request already answered in its original conversation', async () => {
    view()
    await waitFor(() => expect(context!.pending).toHaveLength(1))
    const item = context!.pending[0]
    act(() => context!.setDraft(item.id, 'keep'))
    harness.transcript.mockResolvedValue(
      interactionTranscript({ ...interactionQuestion, interactionStatus: 'answered' })
    )
    await act(async () => {
      expect(await context!.respond(item, 'keep')).toBe(false)
    })
    expect(harness.send).not.toHaveBeenCalled()
    expect(context!.pending).toHaveLength(0)
    expect(context!.history[0]).toMatchObject({ id: item.id })
    expect(context!.replyDrafts[0]).toMatchObject({ text: 'keep', interaction: { id: item.id } })
  })
})
