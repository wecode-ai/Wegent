import { createInteractionDelivery } from './interactionDelivery'
import { issueHumanInteraction } from './issueHumanInteractions'
import { interactionReplyTarget } from './runtimeInteractions'
import { getI18n } from 'react-i18next'
import { createElement } from 'react'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { NotificationTaskContext, type TaskSource } from './NotificationTaskSourceContext'
import { PendingProjectWork } from './PendingProjectWork'
import type { PendingProjectIssueWithAge } from './usePendingProjectIssues'
import { expect, it, vi } from 'vitest'
import type { ProjectChatClient, ProjectChatMessage } from '@wegent/chat-core'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeInteraction } from './runtimeInteractions'
import { interactionQuestion, interactionTask } from './runtimeInteractions.fixtures'
import { replyToInteractionProject } from './interactionProjectReply'
import type { Attachment } from '@/types/api'

function setup(store: 'local' | 'backend' = 'backend') {
  const item: RuntimeInteraction = {
    id: 'question',
    requestKey: 'question',
    task: interactionTask,
    payload: interactionQuestion,
    question: 'Keep old behavior?',
    createdAt: 1,
    answered: false,
    project: { projectId: 'project', issueId: 'issue', rootCommentId: 'root', store },
  }
  const root = {
    messageId: 'root',
    metadata: {},
    sender: { type: 'user', id: '1', name: 'Me' },
  } as ProjectChatMessage
  const run = {
    ...root,
    messageId: 'run',
    rootMessageId: 'root',
    sender: { type: 'agent', id: 'review', name: 'Review' },
    runtimeAddress: interactionTask.address,
  } as ProjectChatMessage
  const send = vi.fn().mockResolvedValue({ ...root, messageId: 'persisted-reply' })
  const execute = vi.fn().mockResolvedValue([run])
  const unsubscribe = vi.fn()
  const subscribe = vi.fn().mockResolvedValue({ snapshot: { messages: [root, run] }, unsubscribe })
  const client = { send, executeTaskComment: execute, subscribe } as unknown as ProjectChatClient
  const bareSend = vi.fn()
  const services = {
    [store === 'local' ? 'localProjectChatClient' : 'projectChatClient']: client,
    runtimeWorkApi: { sendRuntimeMessage: bareSend },
    taskApi: {},
    deviceApi: { listDevices: vi.fn().mockResolvedValue([]) },
  } as unknown as WorkbenchServices
  return { item, send, execute, subscribe, unsubscribe, services, root, run, bareSend }
}

it.each(['local', 'backend'] as const)(
  'persists question files on the owning %s Issue before continuing',
  async store => {
    const h = setup(store)
    const attachment = {
      id: store === 'local' ? -1 : 42,
      filename: 'brief.txt',
      local_path: '/tmp/brief.txt',
      status: 'ready',
    } as Attachment
    const importFiles = vi
      .fn()
      .mockResolvedValue([{ display_name: 'brief.txt', markdown_url: 'attachment://brief' }])
    h.services.projectSpaceApis = {
      defaultLocation: 'cloud',
      [store === 'local' ? 'local' : 'cloud']: { importLoopItemAttachments: importFiles },
    } as WorkbenchServices['projectSpaceApis']
    await replyToInteractionProject(h.item, 'Review this', 'reply-file', h.services, 'Failed', [
      attachment,
    ])
    expect(h.subscribe).toHaveBeenCalledWith(
      'project',
      'issue',
      0,
      expect.any(Function),
      undefined,
      {
        waitForSourceRootId: 'root',
      }
    )
    expect(importFiles).toHaveBeenCalledWith('issue', [
      expect.objectContaining({ filename: 'brief.txt' }),
    ])
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Review this\n\n[brief.txt](attachment://brief)' })
    )
    expect(h.execute).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentIds: store === 'local' ? [] : [42] })
    )
  }
)

it('posts all answers together on the assigned Issue thread and keeps the request identity', async () => {
  const h = setup()
  const item = issueHumanInteraction(
    {
      id: 'request',
      item_id: 'choice',
      project_id: 'project',
      issue_id: 'issue',
      root_comment_id: 'root',
      runtime_device_id: 'device',
      runtime_task_id: 'review',
      recipient_user_id: 7,
      recipient_name: 'Reviewer',
      question: 'Review',
      questions: [
        { id: 'what', question: 'What?' },
        { id: 'when', question: 'When?' },
      ],
      status: 'pending',
      blocks_progress: true,
      version: 1,
      created_at: '',
      updated_at: '',
    },
    'backend'
  )
  expect(interactionReplyTarget(item)).toBe('shared')
  const request = item.sharedRequest!
  expect(
    interactionReplyTarget({ ...item, sharedRequest: { ...request, can_reply: false } })
  ).toBeNull()
  expect(
    interactionReplyTarget({ ...item, sharedRequest: { ...request, delivery_error: 'uncertain' } })
  ).toBeNull()
  await createInteractionDelivery()({
    item,
    answer: 'Review\nToday',
    source: {
      services: h.services,
      items: [],
      userId: 7,
      unreadTaskKeys: new Set(),
      markRuntimeTaskRead: vi.fn(),
    },
    options: {
      response: {
        itemId: 'choice',
        answers: { when: { answers: ['Today'] }, what: { answers: ['Review'] } },
      },
    },
    t: getI18n().t,
    active: () => true,
    inbox: () => [],
  })
  expect(h.send).toHaveBeenCalledWith(
    expect.objectContaining({
      replyToMessageId: 'root',
      text: 'What?\nReview\n\nWhen?\nToday',
    })
  )
  expect(h.execute).toHaveBeenCalledWith(expect.objectContaining({ humanRequestId: 'request' }))
  expect(h.bareSend).not.toHaveBeenCalled()
})

it('leaves the question unanswered if Issue attachment import fails', async () => {
  const h = setup('local')
  h.services.projectSpaceApis = {
    defaultLocation: 'local',
    local: { importLoopItemAttachments: vi.fn().mockRejectedValue(new Error('Import failed')) },
  } as unknown as WorkbenchServices['projectSpaceApis']
  await expect(
    replyToInteractionProject(h.item, 'Review this', 'reply-file', h.services, 'Failed', [
      { id: -1 } as Attachment,
    ])
  ).rejects.toThrow('Import failed')
  expect(h.send).not.toHaveBeenCalled()
  expect(h.execute).not.toHaveBeenCalled()
})

it('rejects an unknown runtime identity even when a task id is reused', async () => {
  const h = setup()
  h.subscribe.mockResolvedValue({
    snapshot: {
      messages: [
        h.root,
        {
          ...h.run,
          runtimeAddress: { deviceId: 'other-device', taskId: interactionTask.address.taskId },
        },
      ],
    },
    unsubscribe: h.unsubscribe,
  })
  await expect(
    replyToInteractionProject(h.item, 'Keep old behavior', 'reply-once', h.services, 'Failed')
  ).rejects.toThrow('interaction_issue_owner_mismatch')
  expect(h.send).not.toHaveBeenCalled()
})

it('rejects ambiguous authenticated aliases instead of selecting an executor by guesswork', async () => {
  const h = setup()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.subscribe.mockResolvedValue({
    snapshot: {
      messages: [
        h.root,
        {
          ...h.run,
          runtimeAddress: { deviceId: 'app-record-70', taskId: interactionTask.address.taskId },
        },
      ],
    },
    unsubscribe: h.unsubscribe,
  })
  vi.mocked(h.services.deviceApi.listDevices).mockResolvedValue(
    [70, 71].map(id => ({
      id,
      device_id: `app-record-${id}`,
      app_device_id: interactionTask.address.deviceId,
      name: 'Executor',
      status: 'online' as const,
      device_type: 'app' as const,
      is_default: false,
      runtime_instance_id: `different-runtime-${id}`,
    }))
  )
  try {
    await expect(
      replyToInteractionProject(h.item, 'Keep old behavior', 'reply-once', h.services, 'Failed')
    ).rejects.toThrow('ambiguous-executor-identity')
    expect(h.send).not.toHaveBeenCalled()
    expect(h.execute).not.toHaveBeenCalled()
    expect(h.unsubscribe).toHaveBeenCalledOnce()
  } finally {
    warning.mockRestore()
  }
})

it('rejects an Issue thread whose current execution no longer owns the question', async () => {
  const h = setup()
  h.subscribe.mockResolvedValue({
    snapshot: {
      messages: [h.root, { ...h.run, runtimeAddress: { deviceId: 'other', taskId: 'other' } }],
    },
    unsubscribe: h.unsubscribe,
  })
  await expect(
    replyToInteractionProject(h.item, 'Keep old behavior', 'reply-once', h.services, 'Failed')
  ).rejects.toThrow('Failed')
  expect(h.send).not.toHaveBeenCalled()
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.unsubscribe).toHaveBeenCalledOnce()
})

it('never falls back to bare runtime sending when the Issue write is denied', async () => {
  const h = setup()
  h.send.mockRejectedValue(new Error('Permission denied'))
  await expect(
    replyToInteractionProject(h.item, 'Keep old behavior', 'reply-once', h.services, 'Failed')
  ).rejects.toThrow('Permission denied')
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.bareSend).not.toHaveBeenCalled()
  expect(h.unsubscribe).toHaveBeenCalledOnce()
})

it('keeps the inline reply during a list refresh and sends it only to the assigned thread', async () => {
  const h = setup()
  const onOpen = vi.fn()
  const message = {
    ...h.run,
    taskId: 'issue',
    projectId: 'project',
    content: '[单选] Which option?\n- A\n- B',
  }
  h.subscribe.mockResolvedValue({ snapshot: { messages: [message] }, unsubscribe: h.unsubscribe })
  const source = {
    userId: 7,
    services: { ...h.services, projectSpaceApis: { cloud: {} } },
  } as unknown as TaskSource
  const renderCard = () =>
    createElement(
      NotificationTaskContext.Provider,
      { value: { taskSource: source } },
      createElement(PendingProjectWork, {
        action: 'reply',
        onOpen,
        project: {
          store: 'backend',
          item: {
            id: 'issue',
            cloud_project_id: 'project',
            coordination: {
              pendingReply: {
                threadId: 'root',
                questionId: 'run',
                recipients: [{ id: 7 }],
                waitingSince: '2026-12-25',
              },
              pendingMemberReplies: [
                { threadId: 'other', questionId: 'other', recipients: [{ id: 8 }] },
              ],
            },
          },
        } as unknown as PendingProjectIssueWithAge,
      })
    )
  const ui = render(renderCard())
  const input = await ui.findByTestId('request-user-input-custom-run')
  fireEvent.click(ui.getByTestId('request-user-input-option-run-1'))
  fireEvent.change(input, { target: { value: 'Choice B' } })
  ui.rerender(renderCard())
  expect(ui.getByTestId('request-user-input-custom-run')).toHaveValue('Choice B')
  expect(h.subscribe).toHaveBeenCalledOnce()
  expect(h.unsubscribe).toHaveBeenCalledOnce()
  ui.rerender(null)
  ui.rerender(renderCard())
  expect(await ui.findByTestId('request-user-input-custom-run')).toHaveValue('Choice B')
  expect(ui.getByTestId('request-user-input-option-run-1')).toHaveAttribute('aria-checked', 'true')
  const transport = Promise.withResolvers<never>()
  h.send.mockReturnValueOnce(transport.promise)
  fireEvent.click(ui.getByTestId('request-user-input-submit-button'))
  expect(ui.getByTestId('request-user-input-custom-run')).toHaveValue('')
  expect(ui.getByText('B Choice B')).toBeVisible()
  transport.reject(new Error('Permission denied'))
  const error = await ui.findByRole('alert')
  expect(error).toHaveTextContent(getI18n().t('common:interactions.failed'))
  expect(error).not.toHaveTextContent('Permission denied')
  expect(ui.getByTestId('request-user-input-custom-run')).toHaveValue('Choice B')
  await waitFor(() => expect(ui.getByTestId('request-user-input-submit-button')).toBeEnabled())
  fireEvent.click(ui.getByTestId('request-user-input-submit-button'))
  await waitFor(() =>
    expect(h.send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        taskId: 'issue',
        projectId: 'project',
        replyToMessageId: 'root',
        text: 'B\nChoice B',
      })
    )
  )
  expect(h.send).toHaveBeenCalledTimes(2)
  const [first, retry] = h.send.mock.calls
  expect(first[0].clientMessageId).toBeTruthy()
  expect(retry[0].clientMessageId).toBe(first[0].clientMessageId)
  expect(h.subscribe).toHaveBeenCalledTimes(2)
  expect(h.unsubscribe).toHaveBeenCalledTimes(2)
  expect(onOpen).not.toHaveBeenCalled()
})

it('shows the latest visible AI report on the selected issue before commenting', async () => {
  const h = setup()
  const report = {
    ...h.run,
    projectId: 'project',
    taskId: 'issue',
    content: '[Tests](https://example.org) passed.\nAwaiting `review`.\n\n- Verify logs',
    sequenceNumber: 2,
    status: 'completed',
    createdAt: '2026-12-24',
  }
  h.subscribe.mockResolvedValue({
    snapshot: {
      messages: [
        report,
        { ...report, sequenceNumber: 1, content: 'Old' },
        { ...report, sequenceNumber: 3, content: 'Hidden', traceState: 'restricted' },
        { ...report, sequenceNumber: 4, content: 'Unrelated', taskId: 'another' },
        { ...report, sequenceNumber: 5, content: 'Partial', status: 'streaming' },
      ],
    },
    unsubscribe: h.unsubscribe,
  })
  const source = {
    userId: 7,
    services: { ...h.services, projectSpaceApis: { cloud: {} } },
  } as unknown as TaskSource
  const ui = render(
    createElement(
      NotificationTaskContext.Provider,
      { value: { taskSource: source } },
      createElement(PendingProjectWork, {
        action: 'handle',
        onOpen: vi.fn(),
        project: {
          store: 'backend',
          followUp: { kind: 'progress' },
          item: { id: 'issue', cloud_project_id: 'project', execution_state: 'running' },
        } as unknown as PendingProjectIssueWithAge,
      })
    )
  )
  expect(await ui.findByText('Verify logs')).toBeVisible()
  const message = ui.getByTestId('pending-progress-message')
  expect(message).toHaveTextContent('Tests passed.')
  expect(message.querySelector('br')).toBeTruthy()
  expect(message.querySelector('li')).toHaveTextContent('Verify logs')
  expect(message.querySelector('code')).toHaveTextContent('review')
  expect(ui.queryByText(/^(Old|Hidden|Unrelated|Partial)$/)).toBeNull()
  expect(h.unsubscribe).toHaveBeenCalledOnce()
  fireEvent.change(ui.getByTestId('pending-progress-input'), {
    target: { value: 'Please attach the test report.' },
  })
  const comment = Promise.withResolvers<ProjectChatMessage>()
  h.send.mockReturnValueOnce(comment.promise)
  fireEvent.click(ui.getByTestId('pending-post-progress'))
  expect(ui.getByTestId('pending-progress-input')).toHaveValue('')
  expect(ui.getByText('Please attach the test report.')).toBeVisible()
  comment.resolve(h.root)
  await waitFor(() =>
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project',
        taskId: 'issue',
        text: 'Please attach the test report.',
      })
    )
  )
})
