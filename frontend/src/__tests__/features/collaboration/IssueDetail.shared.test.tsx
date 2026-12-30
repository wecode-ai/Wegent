// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'

if (typeof globalThis.structuredClone !== 'function') {
  Object.defineProperty(globalThis, 'structuredClone', {
    configurable: true,
    value: <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T,
  })
}

/** The shared composer renders ProseMirror and mirrors its draft on `value`. */
function writeComposer(testId: string, value: string) {
  const composer = screen.getByTestId(testId) as HTMLElement & { value: string }
  act(() => {
    composer.value = value
    composer.dispatchEvent(new KeyboardEvent('keyup', { key: value.at(-1) ?? '', bubbles: true }))
  })
}

async function openIssueProperties() {
  await userEvent.click(screen.getByTestId('cloud-todo-more-properties'))
  expect(await screen.findByTestId('cloud-todo-more-properties-popover')).toBeInTheDocument()
}

async function removeParticipantButton(name: string) {
  const button = await screen.findByLabelText(`移除参与者 ${name}`)
  expect(button).toHaveRole('button')
  expect(button).toBeVisible()
  expect(button).toBeEnabled()
  return button
}

async function addParticipant(name: string, id: number) {
  fireEvent.click(screen.getByTestId('cloud-todo-add-collaborator'))
  fireEvent.input(screen.getByTestId('cloud-todo-collaborator-select'), { target: { value: name } })
  fireEvent.click(await screen.findByTestId(`cloud-todo-collaborator-option-${id}`))
  const confirm = screen.getByTestId('cloud-todo-confirm-collaborator')
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
}

async function openParticipants() {
  await userEvent.click(screen.getByTestId('cloud-todo-collaborators'))
  expect(await screen.findByTestId('cloud-todo-add-collaborator')).toBeVisible()
}

function openTasks() {
  const toggle = screen.getByTestId('cloud-todo-toggle-tasks')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

async function openIssueScheduleRange() {
  await userEvent.click(screen.getByRole('button', { name: '时间范围' }))
  expect(await screen.findByTestId('cloud-todo-detail-due-date')).toBeInTheDocument()
}

import {
  IssueCreate,
  IssueDetail,
  collaborationMessages,
  dueDateTimeLocalFromSource,
  type CollaborationIssue,
  type CollaborationExecution,
  type SharedWorkspaceApi,
  type WorkspaceDelivery,
} from '@wegent/collaboration'

const issue: CollaborationIssue = {
  id: 'issue-1',
  cloud_project_id: 'project-1',
  sequence_number: 7,
  parent_id: null,
  created_by_user_id: 1,
  assignee_user_id: null,
  title: '共享详情',
  description: '原描述',
  status: 'pending',
  priority: 'none',
  due_at: null,
  tags: [],
  sort_order: 0,
  version: 1,
  created_at: '2026-09-10T00:00:00Z',
  updated_at: '2026-09-10T00:00:00Z',
  completed_at: null,
  can_edit: true,
}

const project = {
  id: 'project-1',
  public_id: 'project-1',
  project_key: 'COL',
  name: '共享协作项目',
  description: '',
  project_store: 'backend' as const,
  task_provider: 'native',
  provider_config: {},
  board_config: {
    group_by: 'status' as const,
    processing_start_status_id: null,
    statuses: [
      { id: 'pending', name: '待开始', color: 'blue' as const },
      { id: 'in_progress', name: '进行中', color: 'orange' as const },
    ],
  },
  created_by_user_id: 1,
  current_user_id: 1,
  access_role: 'Owner' as const,
  status: 'active',
  tags: [],
  version: 1,
  created_at: '2026-09-10T00:00:00Z',
  updated_at: '2026-09-10T00:00:00Z',
}

describe('shared IssueDetail', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true
      },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false
      },
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: jest.fn().mockReturnValue('blob:attachment-preview'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: jest.fn(),
    })
  })

  type IssueDetailApi = Pick<
    SharedWorkspaceApi,
    | 'activity'
    | 'issues'
    | 'members'
    | 'agents'
    | 'attachments'
    | 'comments'
    | 'assignments'
    | 'collaborators'
    | 'taskBindings'
    | 'deliveries'
  >

  const member = {
    id: 5,
    user_id: 5,
    user_name: '张三',
    email: null,
    role: 'Developer' as const,
  }
  const secondMember = {
    id: 6,
    user_id: 6,
    user_name: '李四',
    email: null,
    role: 'Developer' as const,
  }
  const collaborator = {
    id: 'collaborator-5',
    issueId: issue.id,
    userId: 5,
    userName: '张三',
    email: null,
    source: 'manual',
    addedByUserId: 1,
    createdAt: '2026-09-10T00:00:00Z',
  }
  const delivery: WorkspaceDelivery = {
    id: 'delivery-1',
    issueId: issue.id,
    createdByUserId: 5,
    status: 'delivered',
    markdown: '详情交付',
    assets: [],
    fulfillments: [],
    createdAt: '2026-09-10T00:00:00Z',
    deliveredAt: '2026-09-10T01:00:00Z',
  }

  function createApi(overrides: Record<string, unknown> = {}): IssueDetailApi {
    return {
      issues: {
        get: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        assign: jest.fn(),
        approveRun: jest.fn(),
        rejectRun: jest.fn(),
      },
      members: {
        list: jest.fn().mockResolvedValue([member, secondMember]),
      },
      agents: {
        list: jest.fn().mockResolvedValue([{ id: 'bot-1', name: '代码机器人' }]),
      },
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload: jest.fn(),
        access: jest.fn().mockResolvedValue({
          url: 'wegent://attachments/attachment-1',
          expiresInSeconds: 0,
        }),
        read: jest.fn().mockResolvedValue(new Blob(['attachment'])),
        remove: jest.fn(),
      },
      comments: {
        create: jest.fn(),
      },
      assignments: {
        list: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      collaborators: {
        list: jest.fn().mockResolvedValue([]),
        add: jest.fn().mockResolvedValue(collaborator),
        remove: jest.fn().mockResolvedValue(undefined),
      },
      taskBindings: {
        list: jest.fn().mockResolvedValue([]),
      },
      deliveries: {
        list: jest.fn().mockResolvedValue([]),
        get: jest.fn().mockResolvedValue(delivery),
        create: jest.fn(),
        addAsset: jest.fn(),
        finalize: jest.fn(),
        discardDraft: jest.fn(),
      },
      ...overrides,
    } as unknown as IssueDetailApi
  }

  function detailView(
    api: IssueDetailApi,
    props: Partial<ComponentProps<typeof IssueDetail>> = {}
  ) {
    return (
      <IssueDetail
        api={api}
        project={project}
        issue={issue}
        allIssues={[issue]}
        comments={[]}
        messages={collaborationMessages['zh-CN']}
        onClose={jest.fn()}
        onChange={jest.fn()}
        onRead={jest.fn()}
        onCommentsChange={jest.fn()}
        onConflict={jest.fn()}
        onError={jest.fn()}
        {...props}
      />
    )
  }

  function renderDetail(
    api: IssueDetailApi,
    props: Partial<ComponentProps<typeof IssueDetail>> = {}
  ) {
    return render(detailView(api, props))
  }

  it('loads the PC project thread and sends replies through the same transport', async () => {
    const message = {
      messageId: 'chat-root',
      projectId: project.id,
      taskId: issue.id,
      sequenceNumber: 1,
      sender: { type: 'agent' as const, id: 'bot-1', name: 'Codex' },
      type: 'text' as const,
      content: 'Shared project conversation',
      metadata: {},
      status: 'completed' as const,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
    }
    const unsubscribe = jest.fn()
    const subscribe = jest.fn().mockResolvedValue({
      snapshot: { messages: [message], latestSequence: 1, currentUserId: '1' },
      unsubscribe,
    })
    const send = jest.fn().mockResolvedValue({
      ...message,
      messageId: 'reply-1',
      rootMessageId: message.messageId,
      sequenceNumber: 2,
      content: 'Follow up',
    })
    const createComment = jest.fn()
    const api = createApi({
      activity: { subscribe, send } as unknown as NonNullable<SharedWorkspaceApi['activity']>,
      comments: { create: createComment },
    })
    const { unmount } = renderDetail(api)
    expect(await screen.findByText(message.content)).toBeInTheDocument()
    expect(subscribe).toHaveBeenCalledWith(
      project.id,
      issue.id,
      0,
      expect.any(Function),
      expect.any(Function),
      { onVerifiedMessage: expect.any(Function), onVerifiedPage: expect.any(Function) }
    )
    expect(screen.queryByTestId('collaboration-current-assignment')).not.toBeInTheDocument()
    writeComposer('collaboration-chat-reply-input-chat-root', 'Follow up')
    fireEvent.click(screen.getByTestId('collaboration-chat-reply-send-chat-root'))
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: project.id,
          taskId: issue.id,
          text: 'Follow up',
          replyToMessageId: message.messageId,
        })
      )
    )
    expect(await screen.findByTestId('collaboration-chat-replies-chat-root')).toHaveTextContent(
      'Follow up'
    )
    const missed = {
      ...message,
      messageId: 'chat-missed',
      sequenceNumber: 3,
      content: 'Posted while offline',
    }
    const { onVerifiedPage } = subscribe.mock.calls[0][5]
    act(() => {
      onVerifiedPage([
        { message, kind: 'page' },
        { message: missed, kind: 'page' },
      ])
    })
    expect(await screen.findByText(missed.content)).toBeInTheDocument()
    expect(screen.getAllByText(message.content)).toHaveLength(1)
    expect(screen.getByTestId('collaboration-chat-replies-chat-root')).toHaveTextContent(
      'Follow up'
    )
    expect(createComment).not.toHaveBeenCalled()
    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('loads details only for a changed Issue or API, not changed callbacks', async () => {
    const api = createApi()
    const view = renderDetail(api)
    await act(async () => {})
    for (let index = 0; index < 10; index += 1) {
      view.rerender(detailView(api))
      await act(async () => {})
    }
    const requests = [
      api.attachments.list,
      api.deliveries.list,
      api.taskBindings.list,
      api.collaborators.list,
      api.members.list,
      api.agents.list,
    ]
    for (const request of requests) expect(request).toHaveBeenCalledTimes(1)

    const nextIssue = { ...issue, id: 'issue-2' }
    view.rerender(detailView(api, { issue: nextIssue }))
    await act(async () => {})
    for (const request of requests) expect(request).toHaveBeenCalledTimes(2)
    expect(api.attachments.list).toHaveBeenLastCalledWith(nextIssue.id)

    const nextApi = createApi()
    view.rerender(detailView(nextApi, { issue: nextIssue }))
    await act(async () => {})
    expect(nextApi.attachments.list).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      name: 'version conflict',
      error: Object.assign(new Error('Save failed'), {
        status: 409,
        detail: { code: 'version_conflict', message: 'TODO changed' },
      }),
      conflict: true,
    },
    {
      name: 'business rejection',
      error: Object.assign(new Error('Save failed'), {
        status: 409,
        detail: 'This action is unavailable',
      }),
      conflict: false,
    },
    {
      name: 'server failure',
      error: Object.assign(new Error('Save failed'), { status: 500 }),
      conflict: false,
    },
  ])('uses the latest callbacks after a $name', async ({ error, conflict }) => {
    const api = createApi()
    jest.mocked(api.issues.update).mockRejectedValue(error)
    jest
      .mocked(api.issues.get)
      .mockResolvedValue({ ...issue, title: 'Concurrent title', version: 2 })
    const original = { onError: jest.fn(), onConflict: jest.fn() }
    const latest = { onError: jest.fn(), onConflict: jest.fn() }
    const view = renderDetail(api, original)
    await act(async () => {})
    view.rerender(detailView(api, latest))
    fireEvent.click(screen.getByTestId('cloud-todo-detail-title'))
    fireEvent.change(screen.getByTestId('cloud-todo-detail-title'), {
      target: { value: '修改标题' },
    })
    fireEvent.blur(screen.getByTestId('cloud-todo-detail-title'))
    await waitFor(() =>
      expect(conflict ? latest.onConflict : latest.onError).toHaveBeenCalledTimes(1)
    )
    expect(conflict ? latest.onError : latest.onConflict).not.toHaveBeenCalled()
    expect(original.onError).not.toHaveBeenCalled()
    expect(original.onConflict).not.toHaveBeenCalled()
    expect(api.attachments.list).toHaveBeenCalledTimes(1)
  })

  it('rebases an unrelated version change before reporting a conflict to the host', async () => {
    const api = createApi()
    const conflict = Object.assign(new Error('Save failed'), {
      status: 409,
      detail: { code: 'version_conflict' },
    })
    jest
      .mocked(api.issues.update)
      .mockRejectedValueOnce(conflict)
      .mockResolvedValue({ ...issue, title: 'New title', version: 3 })
    jest.mocked(api.issues.get).mockResolvedValue({ ...issue, version: 2, is_unread: false })
    const onError = jest.fn()
    const onConflict = jest.fn()
    const onChange = jest.fn()
    renderDetail(api, { onError, onConflict, onChange })
    fireEvent.change(screen.getByTestId('cloud-todo-detail-title'), {
      target: { value: 'New title' },
    })
    fireEvent.blur(screen.getByTestId('cloud-todo-detail-title'))
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'New title', version: 3 })
      )
    )
    expect(api.issues.update).toHaveBeenNthCalledWith(1, issue.id, {
      version: 1,
      title: 'New title',
    })
    expect(api.issues.update).toHaveBeenNthCalledWith(2, issue.id, {
      version: 2,
      title: 'New title',
    })
    expect(onConflict).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('wires the PC approval toolbar through the complete Web Issue host', async () => {
    const api = createApi()
    const approved = { ...issue, version: 2, execution_state: 'queued' }
    jest.mocked(api.issues.approveRun).mockResolvedValue(approved)
    const onChange = jest.fn()
    renderDetail(api, {
      issue: { ...issue, can_approve: true, execution_state: 'waiting_approval' },
      onChange,
    })
    fireEvent.click(await screen.findByTestId('cloud-task-activity-approve-issue-1'))
    await waitFor(() =>
      expect(api.issues.approveRun).toHaveBeenCalledWith('project-1', 'issue-1', issue.version)
    )
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(approved))
  })

  it('separates bound task drawers from execution details and preserves the Issue draft', async () => {
    // JSDOM does not lay out the viewport. Keep the real virtualizer and supply
    // the browser geometry it observes instead of replacing the message list.
    const dimensions = ['offsetHeight', 'clientHeight', 'offsetWidth', 'clientWidth'] as const
    const geometry = dimensions.map(name =>
      jest.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(600)
    )
    const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D)
    const scrollTo = jest.spyOn(Element.prototype, 'scrollTo').mockImplementation(() => {})
    const originalMatchMedia = window.matchMedia
    window.matchMedia = jest.fn().mockReturnValue({
      matches: false,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    })
    try {
      const runtime = {
        listDevices: jest.fn().mockResolvedValue([]),
        subscribeChatStream: jest.fn().mockResolvedValue(jest.fn()),
        work: {
          createRuntimeTask: jest.fn(),
          listRuntimeWork: jest.fn().mockResolvedValue({
            projects: [],
            totalTasks: 1,
            chats: [
              {
                deviceId: 'device-1',
                deviceName: 'Actual execution device',
                workspacePath: '/work',
                available: true,
                tasks: [
                  {
                    taskId: 'actual-runtime-task',
                    title: 'Current task title',
                    runtime: 'codex',
                    workspacePath: '/work',
                    modelSelection: { modelName: 'Current task model' },
                  },
                ],
              },
            ],
          }),
          sendRuntimeMessage: jest.fn(),
          guideRuntimeTask: jest.fn(),
          interruptAndSendRuntimeMessage: jest.fn(),
          cancelRuntimeTask: jest.fn(),
        },
        getTranscript: jest.fn().mockResolvedValue({
          runtime: 'codex',
          workspacePath: '/work',
          running: false,
          title: '检查 pwd',
          messages: [],
          turns: [
            {
              id: 'turn-1',
              status: 'done',
              items: [
                {
                  id: 'answer',
                  type: 'assistant_text',
                  content: 'Actual runtime output',
                  createdAt: '2026-09-17T00:00:00Z',
                },
              ],
            },
          ],
        }),
        subscribe: jest.fn().mockResolvedValue(jest.fn()),
        cancel: jest.fn().mockResolvedValue(undefined),
        listModels: jest.fn().mockResolvedValue([]),
        uploadAttachment: jest.fn(),
        deleteAttachment: jest.fn(),
        openModelSettings: jest.fn(),
        openCloudConnections: jest.fn(),
        readAttachment: jest.fn(),
        readWorkspaceFile: jest.fn(),
        dispose: jest.fn(),
      }
      const api = createApi({
        runtime,
        taskBindings: {
          bindTask: jest.fn(),
          unbindTask: jest.fn(),
          list: jest.fn().mockResolvedValue([
            {
              id: 'binding-1',
              projectId: project.id,
              issueId: issue.id,
              taskUserId: 1,
              deviceId: 'device-1',
              taskId: 'actual-runtime-task',
              taskTitle: '检查 pwd',
              backendTaskId: null,
              linkedAt: '2026-09-17T00:00:00Z',
            },
          ]),
        },
      })
      const execution = {
        id: 92,
        loop_item_id: issue.id,
        task_title: '检查 pwd',
        executor_type: 'project_robot',
        display_state: 'succeeded',
        runtime_device_id: 'device-1',
        runtime_task_id: 'actual-runtime-task',
        created_at: '2026-09-10T01:00:00Z',
      } as CollaborationExecution
      await act(async () => {
        renderDetail(api, { executions: [execution] })
      })
      const editor = screen.getByTestId('cloud-todo-detail')
      const comment = screen.getByTestId('collaboration-issue-comment')
      writeComposer('collaboration-issue-comment', '保留这条草稿')
      fireEvent.click(screen.getByTestId('collaboration-open-execution-92'))
      expect(await screen.findByText('Actual runtime output')).toBeInTheDocument()
      expect(await screen.findByText(/Actual execution device/)).toBeInTheDocument()
      expect(screen.getByText(/Current task model/)).toBeInTheDocument()
      expect(runtime.getTranscript).toHaveBeenCalledWith({
        deviceId: 'device-1',
        taskId: 'actual-runtime-task',
        limit: 50,
        refresh: true,
        projectSession: { projectId: 'project-1', issueId: 'issue-1' },
      })
      expect(screen.getByTestId('runtime-execution-detail-overlay')).toBeInTheDocument()
      expect(screen.getByTestId('runtime-execution-detail-close')).toHaveFocus()
      fireEvent.keyDown(screen.getByTestId('runtime-execution-detail-close'), {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      expect(screen.queryByTestId('runtime-execution-detail-overlay')).not.toBeInTheDocument()
      expect(screen.getByTestId('cloud-todo-detail')).toBe(editor)
      expect(comment).toHaveValue('保留这条草稿')
      fireEvent.click(screen.getByTestId('collaboration-open-task-92'))
      expect(await screen.findByTestId('ai-chat-modal')).toBeInTheDocument()
      expect(screen.queryByTestId('runtime-execution-detail-overlay')).not.toBeInTheDocument()
      expect(screen.getByTestId('project-chat-composer')).toBeInTheDocument()
      expect(await screen.findByText('Actual runtime output')).toBeInTheDocument()
      const track = document.querySelector('.issue-conversation-drawers')
      expect(track).toHaveAttribute('data-has-conversation', 'true')
      fireEvent.click(screen.getByTestId('collaboration-open-execution-92'))
      expect(await screen.findByTestId('runtime-execution-detail-overlay')).toBeInTheDocument()
      fireEvent.keyDown(screen.getByTestId('runtime-execution-detail-close'), {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      expect(screen.queryByTestId('runtime-execution-detail-overlay')).not.toBeInTheDocument()
      expect(screen.getByTestId('ai-chat-modal')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('ai-chat-modal-close'))
      await waitFor(() => expect(screen.queryByTestId('ai-chat-modal')).not.toBeInTheDocument())
      expect(track).toHaveAttribute('data-has-conversation', 'false')
      expect(screen.getByTestId('cloud-todo-detail')).toBe(editor)
      expect(comment).toHaveValue('保留这条草稿')
    } finally {
      geometry.forEach(mock => mock.mockRestore())
      canvas.mockRestore()
      scrollTo.mockRestore()
      window.matchMedia = originalMatchMedia
    }
  })

  it('creates an Issue through the same shared editor and detail port used by Wework', async () => {
    const created = {
      ...issue,
      id: 'issue-created',
      title: '共享创建界面',
      description: '由共享详情编辑器创建',
      priority: 'high' as const,
    }
    const create = jest.fn().mockResolvedValue(created)
    const onCreated = jest.fn()
    const api = createApi({
      issues: {
        create,
        update: jest.fn(),
        assign: jest.fn(),
      },
    })

    render(
      <IssueCreate
        api={api}
        project={project}
        allIssues={[issue]}
        messages={collaborationMessages['zh-CN']}
        onClose={jest.fn()}
        onCreated={onCreated}
        onError={jest.fn()}
      />
    )

    expect(screen.getByTestId('collaboration-issue-create-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-create-panel')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('cloud-todo-title'), {
      target: { value: created.title },
    })
    fireEvent.change(screen.getByTestId('cloud-todo-detail-description'), {
      target: { value: created.description },
    })
    await userEvent.click(screen.getByTestId('cloud-todo-create-priority'))
    await userEvent.click(await screen.findByRole('option', { name: '高' }))
    fireEvent.click(screen.getByTestId('cloud-todo-create-confirm'))

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(project.id, {
        title: created.title,
        description: created.description,
        status: 'pending',
        priority: 'high',
        tags: [],
      })
    )
    expect(onCreated).toHaveBeenCalledWith(created)
  }, 30_000)

  it('persists content and assigns through the shared assignee control', async () => {
    const updated = { ...issue, version: 3, description: '新描述', priority: 'high' as const }
    const update = jest
      .fn()
      .mockResolvedValueOnce({ ...issue, priority: 'high', version: 2 })
      .mockResolvedValueOnce(updated)
      .mockResolvedValueOnce({ ...updated, assignee_user_id: 5, version: 4 })
    const onChange = jest.fn()
    const onAssignmentsChange = jest.fn()
    const onCommentsChange = jest.fn()
    const api = createApi({
      issues: { update },
    })
    renderDetail(api, {
      agents: [{ id: 'bot-1', name: '代码机器人' }],
      members: [member, secondMember],
      onAssignmentsChange,
      onCommentsChange,
      onChange,
    })

    expect(screen.getByTestId('cloud-todo-detail')).toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-execution-task-count')).toHaveTextContent('0')
    openTasks()
    expect(screen.getByTestId('cloud-todo-task-list')).toBeEmptyDOMElement()
    expect(screen.queryByTestId('cloud-todo-create-task')).not.toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-state-summary')).toHaveTextContent('待开始')
    expect(screen.getByTestId('cloud-todo-state-summary')).not.toHaveTextContent('执行任务')
    expect(screen.getByTestId('collaboration-comments')).toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-detail-assignee')).toBeEnabled()
    expect(screen.queryByTestId('collaboration-assignment-target')).not.toBeInTheDocument()
    expect(screen.queryByTestId('collaboration-assignment-workflow-step')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    // Let the editor's animation-frame focus finish before opening another control.
    await waitFor(() => expect(screen.getByTestId('cloud-todo-detail-description')).toHaveFocus())
    fireEvent.change(screen.getByTestId('cloud-todo-detail-description'), {
      target: { value: '新描述' },
    })
    await openIssueProperties()
    await userEvent.click(screen.getByTestId('cloud-todo-detail-priority'))
    await userEvent.click(await screen.findByRole('option', { name: '高' }))
    await waitFor(() =>
      expect(update).toHaveBeenNthCalledWith(1, 'issue-1', {
        version: 1,
        priority: 'high',
      })
    )
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ description: issue.description })
    )
    await userEvent.click(screen.getByTestId('cloud-todo-save'))
    await waitFor(() =>
      expect(update).toHaveBeenNthCalledWith(2, 'issue-1', {
        version: 2,
        description: '新描述',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cloud-todo-save')).not.toBeInTheDocument())
    fireEvent.click(screen.getByTestId('cloud-todo-detail-assignee'))
    fireEvent.click(await screen.findByTestId('cloud-todo-detail-assignee-option-user:5'))
    expect(screen.queryByTestId('wework-assignment-notify-confirm')).not.toBeInTheDocument()
    expect(screen.queryByTestId('cloud-todo-save')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(update).toHaveBeenNthCalledWith(3, issue.id, {
        version: 3,
        assigneeUserId: 5,
        notifyAssignee: true,
      })
    )
    expect(screen.queryByTestId('collaboration-current-assignment')).not.toBeInTheDocument()
    expect(onCommentsChange).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ assignee_user_id: 5 }))
  })

  it.each([true, false])(
    'allows assignment with notifyAssignee=%s without granting permission to edit Issue content',
    async notifyAssignee => {
      const update = jest.fn().mockResolvedValue({ ...issue, assignee_user_id: 5, version: 2 })
      const api = createApi({ issues: { update } })
      renderDetail(api, { issue: { ...issue, can_edit: false }, members: [member] })
      await userEvent.click(screen.getByTestId('cloud-todo-detail-assignee'))
      const notify = screen.getByTestId('cloud-todo-assignee-notify')
      expect(notify).toBeChecked()
      if (!notifyAssignee) await userEvent.click(notify)
      await userEvent.click(await screen.findByTestId('cloud-todo-detail-assignee-option-user:5'))
      expect(screen.queryByTestId('wework-assignment-notify-confirm')).not.toBeInTheDocument()
      expect(screen.queryByTestId('cloud-todo-save')).not.toBeInTheDocument()
      await waitFor(() =>
        expect(update).toHaveBeenCalledWith(issue.id, {
          version: 1,
          assigneeUserId: 5,
          notifyAssignee,
        })
      )
      expect(update).toHaveBeenCalledTimes(1)
    }
  )

  it('uploads to an empty-description Issue and preserves it when an older list resolves', async () => {
    let resolveAttachments: (attachments: []) => void = () => undefined
    const list = jest.fn(
      () =>
        new Promise<[]>(resolve => {
          resolveAttachments = resolve
        })
    )
    const uploaded = {
      id: 'attachment-race',
      loop_item_id: issue.id,
      display_name: 'race.txt',
      content_type: 'text/plain',
      size_bytes: 4,
      created_by_user_id: 1,
      created_at: '2026-09-15T00:00:00Z',
      markdown_url: 'attachment://attachment-race',
    }
    const upload = jest.fn().mockResolvedValue(uploaded)
    const api = createApi({
      attachments: {
        list,
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })

    const emptyIssue = { ...issue, description: '' }
    renderDetail(api, { issue: emptyIssue, allIssues: [emptyIssue] })
    expect(screen.getByTestId('cloud-todo-detail-description')).toBeInTheDocument()
    expect(screen.queryByTestId('cloud-todo-attachment-input')).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    expect(screen.getByTestId('cloud-todo-detail-title')).not.toHaveAttribute('readonly')
    expect(screen.getByTestId('cloud-todo-attachment-input')).toBeEnabled()
    fireEvent.change(screen.getByTestId('cloud-todo-attachment-input'), {
      target: { files: [new File(['race'], uploaded.display_name, { type: 'text/plain' })] },
    })

    expect(await screen.findByText(uploaded.display_name)).toBeVisible()
    await act(async () => {
      resolveAttachments([])
    })
    expect(screen.getByText(uploaded.display_name)).toBeVisible()
  })

  it('keeps an uploaded attachment when a list request starts during the upload', async () => {
    const uploaded = {
      id: 'attachment-concurrent-race',
      loop_item_id: issue.id,
      display_name: 'concurrent-race.txt',
      content_type: 'text/plain',
      size_bytes: 4,
      created_by_user_id: 1,
      created_at: '2026-09-14T00:00:00Z',
      markdown_url: 'attachment://attachment-concurrent-race',
    }
    let resolveUpload: (attachment: typeof uploaded) => void = () => undefined
    let resolveAttachments: (attachments: []) => void = () => undefined
    const list = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise<[]>(resolve => {
            resolveAttachments = resolve
          })
      )
    const upload = jest.fn(
      () =>
        new Promise<typeof uploaded>(resolve => {
          resolveUpload = resolve
        })
    )
    const api = createApi({
      attachments: {
        list,
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    const { rerender } = renderDetail(api)

    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    fireEvent.change(screen.getByTestId('cloud-todo-attachment-input'), {
      target: { files: [new File(['race'], uploaded.display_name, { type: 'text/plain' })] },
    })
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))

    rerender(detailView(api, { issue: { ...issue, version: issue.version + 1 } }))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    await act(async () => {
      resolveUpload(uploaded)
    })
    expect(await screen.findByText(uploaded.display_name)).toBeVisible()

    await act(async () => {
      resolveAttachments([])
    })
    expect(screen.getByText(uploaded.display_name)).toBeVisible()
  })

  it('ignores an attachment upload completion after switching to another Issue', async () => {
    const secondIssue = {
      ...issue,
      id: 'issue-2',
      sequence_number: 8,
      title: '第二个任务',
      description: '第二个任务描述',
    }
    const uploaded = {
      id: 'attachment-from-first-issue',
      loop_item_id: issue.id,
      display_name: 'first-issue.txt',
      content_type: 'text/plain',
      size_bytes: 4,
      created_by_user_id: 1,
      created_at: '2026-09-14T00:00:00Z',
      markdown_url: 'attachment://attachment-from-first-issue',
    }
    let resolveUpload: (attachment: typeof uploaded) => void = () => undefined
    const upload = jest.fn(
      () =>
        new Promise<typeof uploaded>(resolve => {
          resolveUpload = resolve
        })
    )
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    const { rerender } = renderDetail(api)

    fireEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    fireEvent.change(screen.getByTestId('cloud-todo-attachment-input'), {
      target: { files: [new File(['race'], uploaded.display_name, { type: 'text/plain' })] },
    })
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))

    await act(async () => {
      rerender(
        detailView(api, {
          issue: secondIssue,
          allIssues: [issue, secondIssue],
        })
      )
    })
    fireEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    expect(screen.getByTestId('cloud-todo-attachment-input')).not.toBeDisabled()

    await act(async () => {
      resolveUpload(uploaded)
    })
    expect(screen.queryByText(uploaded.display_name)).not.toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-detail-description')).toHaveValue(secondIssue.description)
  })

  it('ignores an attachment paste completion after switching away and back', async () => {
    const secondIssue = {
      ...issue,
      id: 'issue-2',
      sequence_number: 8,
      title: '第二个任务',
      description: '第二个任务描述',
    }
    const uploaded = {
      id: 'pasted-attachment-from-old-load',
      loop_item_id: issue.id,
      display_name: 'old-load.png',
      content_type: 'image/png',
      size_bytes: 4,
      created_by_user_id: 1,
      created_at: '2026-09-14T00:00:00Z',
      markdown_url: 'attachment://pasted-attachment-from-old-load',
      markdown: '![old-load.png](attachment://pasted-attachment-from-old-load)',
    }
    let resolveUpload: (attachment: typeof uploaded) => void = () => undefined
    const upload = jest.fn(
      () =>
        new Promise<typeof uploaded>(resolve => {
          resolveUpload = resolve
        })
    )
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    const { rerender } = renderDetail(api)

    fireEvent.click(screen.getByTestId('cloud-todo-detail-description'))
    fireEvent.paste(screen.getByTestId('cloud-todo-detail-description'), {
      clipboardData: {
        files: [new File(['race'], uploaded.display_name, { type: uploaded.content_type })],
        getData: () => '',
      },
    })
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))

    await act(async () => {
      rerender(
        detailView(api, {
          issue: secondIssue,
          allIssues: [issue, secondIssue],
        })
      )
    })
    await act(async () => {
      rerender(
        detailView(api, {
          issue,
          allIssues: [issue, secondIssue],
        })
      )
    })

    await act(async () => {
      resolveUpload(uploaded)
    })
    expect(screen.queryByText(uploaded.display_name)).not.toBeInTheDocument()
    expect(screen.getByTestId('cloud-todo-detail-description')).toHaveValue(issue.description)
  })

  it('does not paste a screenshot file URL into the description', async () => {
    const screenshot = new File(['tiff'], '2026-11-06_17-46-02.tiff', {
      type: 'image/tiff',
    })
    const upload = jest.fn().mockResolvedValue({
      id: 'pasted-screenshot',
      loop_item_id: issue.id,
      display_name: screenshot.name,
      content_type: null,
      size_bytes: screenshot.size,
      created_by_user_id: 1,
      created_at: '2026-11-06T09:46:58Z',
      markdown_url: 'wegent://attachments/pasted-screenshot',
      markdown: '![2026-11-06_17-46-02.tiff](wegent://attachments/pasted-screenshot)',
    })
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    renderDetail(api)

    const editor = screen.getByTestId('cloud-todo-detail-description')
    const pasteAccepted = fireEvent.paste(editor, {
      clipboardData: {
        files: [screenshot],
        types: ['Files', 'text/plain'],
        getData: (type: string) =>
          type === 'text/plain'
            ? 'file:///Users/alice/Library/Metadata/CoreSpotlight/PasteboardHistory/2026-11-06_17-46-02.tiff'
            : '',
      },
    })

    expect(pasteAccepted).toBe(false)
    await waitFor(() => expect(upload).toHaveBeenCalledWith(issue.id, screenshot))
    expect(editor).toHaveValue(issue.description)
  })

  it('preserves clipboard text while stripping a pasted screenshot file URL', async () => {
    const screenshot = new File(['tiff'], '2026-11-06_17-46-02.tiff', {
      type: 'image/tiff',
    })
    const upload = jest.fn().mockResolvedValue({
      id: 'mixed-paste-screenshot',
      loop_item_id: issue.id,
      display_name: screenshot.name,
      content_type: null,
      size_bytes: screenshot.size,
      created_by_user_id: 1,
      created_at: '2026-11-06T09:46:58Z',
      markdown_url: 'wegent://attachments/mixed-paste-screenshot',
      markdown: '![mixed](wegent://attachments/mixed-paste-screenshot)',
    })
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    renderDetail(api)

    const editor = screen.getByTestId('cloud-todo-detail-description') as HTMLTextAreaElement
    editor.setSelectionRange(2, 2)
    const pasteAccepted = fireEvent.paste(editor, {
      clipboardData: {
        files: [screenshot],
        types: ['Files', 'text/plain'],
        getData: (type: string) =>
          type === 'text/plain'
            ? '截图说明\nfile:///Users/alice/Library/Metadata/CoreSpotlight/PasteboardHistory/2026-11-06_17-46-02.tiff'
            : '',
      },
    })

    expect(pasteAccepted).toBe(false)
    expect(editor).toHaveValue('原描截图说明述')
    await waitFor(() => expect(upload).toHaveBeenCalledWith(issue.id, screenshot))
  })

  it('leaves a text-only paste to the browser', async () => {
    const upload = jest.fn()
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: jest.fn(),
      },
    })
    renderDetail(api)

    const editor = screen.getByTestId('cloud-todo-detail-description')
    const pasteAccepted = fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? '普通文字' : ''),
      },
    })

    expect(pasteAccepted).toBe(true)
    expect(upload).not.toHaveBeenCalled()
  })

  it('keeps Issue editing, comments, assignment and starting work as separate permissions', async () => {
    const update = jest.fn()
    const legacyAssign = jest.fn()
    const createComment = jest.fn()
    const upload = jest.fn()
    const removeAttachment = jest.fn()
    const addCollaborator = jest.fn()
    const removeCollaborator = jest.fn()
    const onCreateTask = jest.fn()
    const readOnlyIssue = {
      ...issue,
      can_edit: false,
      can_view_detail: true,
      tags: ['只读'],
    }
    const api = createApi({
      issues: { update, assign: legacyAssign },
      comments: { create: createComment },
      attachments: {
        list: jest.fn().mockResolvedValue([
          {
            id: 'attachment-read-only',
            loop_item_id: issue.id,
            display_name: 'readonly.txt',
            content_type: 'text/plain',
            size_bytes: 8,
            created_by_user_id: 1,
            created_at: '2026-09-10T00:00:00Z',
            markdown_url: 'attachment://attachment-read-only',
          },
        ]),
        upload,
        access: jest.fn(),
        read: jest.fn(),
        remove: removeAttachment,
      },
      collaborators: {
        list: jest.fn().mockResolvedValue([collaborator]),
        add: addCollaborator,
        remove: removeCollaborator,
      },
    })

    renderDetail(api, {
      issue: readOnlyIssue,
      allIssues: [readOnlyIssue],
      members: [member],
      onCreateTask,
    })

    expect(screen.getByTestId('cloud-todo-detail-title')).toHaveAttribute('readonly')
    expect(screen.getByTestId('cloud-todo-detail-description')).toHaveAttribute('readonly')
    expect(screen.getByTestId('cloud-todo-detail-status')).toBeDisabled()
    await openIssueProperties()
    expect(screen.getByTestId('cloud-todo-detail-priority')).toBeDisabled()
    expect(screen.getByTestId('cloud-todo-detail-assignee')).toBeEnabled()
    expect(screen.getByTestId('cloud-todo-detail-parent')).toBeDisabled()
    expect(screen.getByRole('button', { name: '时间范围' })).toBeDisabled()
    expect(screen.queryByTestId('cloud-todo-detail-tag-input')).not.toBeInTheDocument()
    expect(screen.queryByTestId('cloud-todo-detail-tag-tag-remove-只读')).not.toBeInTheDocument()
    expect(screen.getByTestId('collaboration-issue-comment')).toHaveAttribute(
      'contenteditable',
      'true'
    )
    expect(screen.queryByTestId('collaboration-assignment-target')).not.toBeInTheDocument()
    openTasks()
    fireEvent.click(screen.getByTestId('cloud-todo-create-task'))
    expect(onCreateTask).toHaveBeenCalledWith()
    await openParticipants()
    expect(screen.getByTestId('cloud-todo-add-collaborator')).toBeDisabled()
    expect(screen.getByRole('dialog', { name: '参与者' })).toHaveTextContent('张三')
    expect(screen.queryByRole('button', { name: '移除参与者 张三' })).not.toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByTestId('cloud-todo-detail-title'))
    expect(await screen.findByText('readonly.txt')).toBeInTheDocument()
    expect(screen.queryByTestId('cloud-todo-attachment-input')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('cloud-todo-attachment-delete-attachment-read-only')
    ).not.toBeInTheDocument()

    fireEvent.change(screen.getByTestId('cloud-todo-detail-title'), {
      target: { value: '不应保存' },
    })
    fireEvent.keyDown(screen.getByTestId('cloud-todo-detail'), {
      key: 'Enter',
      metaKey: true,
    })

    expect(update).not.toHaveBeenCalled()
    expect(legacyAssign).not.toHaveBeenCalled()
    expect(createComment).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(removeAttachment).not.toHaveBeenCalled()
    expect(addCollaborator).not.toHaveBeenCalled()
    expect(removeCollaborator).not.toHaveBeenCalled()
  })

  it('allows a project member to comment and start work without assignment permission', () => {
    const onCreateTask = jest.fn()

    renderDetail(createApi(), {
      project: { ...project, access_role: 'Developer' },
      issue: { ...issue, can_edit: false, can_view_detail: true },
      allIssues: [{ ...issue, can_edit: false, can_view_detail: true }],
      members: [member],
      onCreateTask,
    })

    expect(screen.getByTestId('collaboration-issue-comment')).toBeEnabled()
    expect(screen.queryByTestId('collaboration-assignment-target')).not.toBeInTheDocument()
    openTasks()
    fireEvent.click(screen.getByTestId('cloud-todo-create-task'))
    expect(onCreateTask).toHaveBeenCalledWith()
  })

  it('keeps comments, assignment, and work closed for a viewer', () => {
    const onCreateTask = jest.fn()

    renderDetail(createApi(), {
      project: { ...project, access_role: 'Viewer' },
      issue: { ...issue, can_edit: false, can_view_detail: true },
      allIssues: [{ ...issue, can_edit: false, can_view_detail: true }],
      onCreateTask,
    })

    expect(screen.getByTestId('collaboration-issue-comment')).toHaveAttribute(
      'contenteditable',
      'false'
    )
    expect(screen.queryByTestId('collaboration-assignment-target')).not.toBeInTheDocument()
    openTasks()
    expect(screen.queryByTestId('cloud-todo-create-task')).not.toBeInTheDocument()
    expect(onCreateTask).not.toHaveBeenCalled()
  })

  it('allows an explicitly editable Issue to submit a comment', async () => {
    const createdComment = {
      id: 'comment-1',
      author: 'Owner',
      body: '可编辑评论',
      web_url: null,
      created_at: '2026-09-11T00:00:00Z',
      updated_at: '2026-09-11T00:00:00Z',
    }
    const createComment = jest.fn().mockResolvedValue(createdComment)
    const onCommentsChange = jest.fn()
    const api = createApi({
      comments: { create: createComment },
    })

    renderDetail(api, { onCommentsChange })

    writeComposer('collaboration-issue-comment', createdComment.body)
    fireEvent.click(screen.getByTestId('collaboration-issue-comment-submit'))

    await waitFor(() => expect(createComment).toHaveBeenCalledWith(issue.id, createdComment.body))
    expect(onCommentsChange).toHaveBeenCalledWith([createdComment])
  })

  it('preserves a date-only due_at when saving another field', async () => {
    const dateOnlyIssue = { ...issue, due_at: '2026-09-12' }
    const updated = { ...dateOnlyIssue, title: '仅修改标题', version: 2 }
    const update = jest.fn().mockResolvedValue(updated)
    const api = createApi({ issues: { update, assign: jest.fn() } })

    renderDetail(api, { issue: dateOnlyIssue, allIssues: [dateOnlyIssue] })

    await openIssueProperties()
    await openIssueScheduleRange()
    expect(screen.getByTestId('cloud-todo-detail-due-date')).toHaveValue('2026-09-12T00:00')
    await userEvent.click(screen.getByTestId('cloud-todo-detail-title'))
    fireEvent.change(screen.getByTestId('cloud-todo-detail-title'), {
      target: { value: '仅修改标题' },
    })
    fireEvent.blur(screen.getByTestId('cloud-todo-detail-title'))

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('issue-1', {
        version: 1,
        title: '仅修改标题',
      })
    )
  })

  it('converts an edited datetime-local due date to UTC before saving', async () => {
    const timestampIssue = {
      ...issue,
      due_at: '2026-09-12T02:30:00.000Z',
    }
    const updated = { ...timestampIssue, version: 2 }
    const update = jest.fn().mockResolvedValue(updated)
    const api = createApi({ issues: { update, assign: jest.fn() } })
    const editedLocalValue = '2026-09-13T09:45'
    const expectedUtcValue = new Date(editedLocalValue).toISOString()

    renderDetail(api, { issue: timestampIssue, allIssues: [timestampIssue] })

    await openIssueProperties()
    await openIssueScheduleRange()
    expect(screen.getByTestId('cloud-todo-detail-due-date')).toHaveValue(
      dueDateTimeLocalFromSource(timestampIssue.due_at)
    )
    fireEvent.change(screen.getByTestId('cloud-todo-detail-due-date'), {
      target: { value: editedLocalValue },
    })

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        'issue-1',
        expect.objectContaining({ dueAt: expectedUtcValue })
      )
    )
  })

  it('reads native Issue attachment bytes when opening the preview', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null)
    const api = createApi()
    jest.mocked(api.attachments.list).mockResolvedValue([
      {
        id: 'attachment-1',
        loop_item_id: issue.id,
        display_name: '截屏.png',
        content_type: 'image/png',
        size_bytes: 512,
        created_by_user_id: 1,
        created_at: '2026-09-10T00:00:00Z',
        markdown_url: 'wegent://attachments/attachment-1',
      },
    ])
    const view = renderDetail(api)
    const trigger = await screen.findByTestId('cloud-todo-attachment-open-attachment-1')
    await waitFor(() => expect(api.attachments.read).toHaveBeenCalledWith('attachment-1'))
    jest.mocked(api.attachments.read).mockClear()

    fireEvent.click(trigger)

    try {
      await waitFor(() =>
        expect(api.attachments.read).toHaveBeenCalledWith('attachment-1', {
          projectId: project.id,
          issueId: issue.id,
        })
      )
      expect(await screen.findByTestId('browser-attachment-preview-dialog')).toBeInTheDocument()
      expect(api.attachments.access).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      view.rerender(detailView(api, { issue: { ...issue, id: 'issue-2' } }))
      expect(screen.queryByTestId('browser-attachment-preview-dialog')).not.toBeInTheDocument()
      view.rerender(detailView(api))
      expect(screen.queryByTestId('browser-attachment-preview-dialog')).not.toBeInTheDocument()
    } finally {
      open.mockRestore()
    }
  })

  it.each([
    'participants',
    'gitlab participants',
    'github participants',
    'dingtalk_aitable participants',
    'assignee',
  ] as const)(
    'prioritizes project members and matches roster-only email in the %s search',
    async picker => {
      const outsider = { id: 7, user_name: '王五', email: 'directory-outsider@example.com' }
      const searchUsers = jest.fn().mockResolvedValue([
        outsider,
        {
          id: member.user_id,
          user_name: member.user_name,
          email: 'directory-member@example.com',
        },
      ])
      const rosterMember = { ...member, email: 'roster-only@example.com' }
      const api = createApi({
        members: { list: jest.fn().mockResolvedValue([rosterMember]), searchUsers },
      })
      const provider = picker.includes(' ') ? picker.split(' ')[0] : project.task_provider
      renderDetail(api, {
        project: { ...project, task_provider: provider },
        members: [rosterMember],
      })
      const participants = picker !== 'assignee'
      if (participants) await openParticipants()
      await userEvent.click(
        screen.getByTestId(
          participants ? 'cloud-todo-add-collaborator' : 'cloud-todo-detail-assignee'
        )
      )
      const input = screen.getByTestId(
        participants ? 'cloud-todo-collaborator-select' : 'cloud-todo-detail-assignee-search'
      )
      fireEvent.input(input, { target: { value: 'directory' } })

      const prefix = participants
        ? 'cloud-todo-collaborator-option-'
        : 'cloud-todo-detail-assignee-option-user:'
      const outsideOption = await screen.findByTestId(prefix + outsider.id)
      const memberOption = screen.getByTestId(prefix + member.user_id)
      expect(outsideOption).toHaveTextContent('非项目成员')
      expect(memberOption.compareDocumentPosition(outsideOption)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      )
      expect(searchUsers).toHaveBeenCalledWith('directory')

      searchUsers.mockResolvedValue([])
      fireEvent.input(input, { target: { value: 'ROSTER-ONLY' } })
      await waitFor(() => expect(searchUsers).toHaveBeenCalledWith('ROSTER-ONLY'))
      expect(screen.getByTestId(prefix + member.user_id)).toBeVisible()
      expect(screen.queryByTestId(prefix + outsider.id)).not.toBeInTheDocument()
    }
  )

  it.each(['add', 'remove'] as const)(
    'ignores a collaborator %s completion after switching Issues',
    async operation => {
      let finish!: (value?: unknown) => void
      const pending = new Promise(resolve => {
        finish = resolve
      })
      let finishOther!: (value: unknown) => void
      const otherPending = new Promise(resolve => {
        finishOther = resolve
      })
      const other = { ...issue, id: 'issue-other', title: 'Other Issue' }
      const list = jest
        .fn()
        .mockImplementation(async (id: string) =>
          operation === 'remove' && id === issue.id ? [collaborator] : []
        )
      const add = jest
        .fn()
        .mockReturnValueOnce(operation === 'add' ? pending : otherPending)
        .mockReturnValue(otherPending)
      const remove = jest.fn().mockReturnValue(pending)
      const api = createApi({ collaborators: { list, add, remove } })
      const view = renderDetail(api, { members: [member] })
      await openParticipants()
      if (operation === 'add') {
        await addParticipant('张三', 5)
        await waitFor(() => expect(add).toHaveBeenCalledWith(issue.id, 5))
      } else {
        fireEvent.click(await removeParticipantButton('张三'))
        await waitFor(() => expect(remove).toHaveBeenCalledWith(issue.id, 5))
      }
      view.rerender(detailView(api, { issue: other, allIssues: [issue, other], members: [member] }))
      await waitFor(() => expect(list).toHaveBeenCalledWith(other.id))
      await openParticipants()
      await addParticipant('张三', 5)
      await waitFor(() => expect(add).toHaveBeenCalledWith(other.id, 5))
      await act(async () => {
        finish(operation === 'add' ? collaborator : undefined)
      })
      expect(screen.queryByRole('button', { name: '移除参与者 张三' })).not.toBeInTheDocument()
      expect(screen.getByTestId('cloud-todo-confirm-collaborator')).toBeDisabled()
      await act(async () => {
        finishOther({ ...collaborator, issueId: other.id })
      })
      expect(screen.getByTestId('cloud-todo-add-collaborator')).toBeEnabled()
    }
  )

  it('opens attachments and manages collaborators, bindings, and delivery detail', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null)
    const api = createApi({
      attachments: {
        list: jest.fn().mockResolvedValue([
          {
            id: 'attachment-1',
            loop_item_id: issue.id,
            display_name: 'design.png',
            content_type: 'image/png',
            size_bytes: 512,
            created_by_user_id: 1,
            created_at: '2026-09-10T00:00:00Z',
            markdown_url: 'attachment://attachment-1',
          },
        ]),
        upload: jest.fn(),
        access: jest.fn().mockResolvedValue({
          url: 'wegent://attachments/attachment-1',
          expiresInSeconds: 0,
        }),
        read: jest.fn().mockResolvedValue(new Blob(['attachment'])),
        remove: jest.fn(),
      },
      collaborators: {
        list: jest.fn().mockResolvedValue([collaborator]),
        add: jest.fn().mockResolvedValue({
          ...collaborator,
          id: 'collaborator-6',
          userId: 6,
          userName: '李四',
        }),
        remove: jest.fn().mockResolvedValue(undefined),
      },
      taskBindings: {
        list: jest.fn().mockResolvedValue([
          {
            id: 9,
            projectId: issue.cloud_project_id,
            issueId: issue.id,
            taskUserId: 5,
            deviceId: 'device-1',
            taskId: 'task-1',
            taskTitle: '实现任务',
            backendTaskId: 91,
            linkedAt: '2026-09-10T00:00:00Z',
          },
        ]),
      },
      deliveries: {
        list: jest.fn().mockResolvedValue([
          {
            ...delivery,
            assets: [
              {
                id: 'asset-1',
                kind: 'file',
                displayName: 'report.md',
                relativePath: 'report.md',
                contentType: 'text/markdown',
                sizeBytes: 128,
                sha256: 'abc',
              },
            ],
          },
        ]),
        get: jest.fn().mockResolvedValue({
          ...delivery,
          assets: [
            {
              id: 'asset-1',
              kind: 'file',
              displayName: 'report.md',
              relativePath: 'report.md',
              contentType: 'text/markdown',
              sizeBytes: 128,
              sha256: 'abc',
            },
          ],
        }),
      },
    })

    renderDetail(api)

    openTasks()
    expect(await screen.findByText('实现任务')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cloud-todo-attachment-open-attachment-1'))
    expect(await screen.findByTestId('browser-attachment-preview-dialog')).toBeInTheDocument()
    expect(api.attachments.access).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('browser-attachment-preview-close'))

    await openParticipants()
    await removeParticipantButton('张三')
    await addParticipant('李四', 6)
    await waitFor(() => expect(api.collaborators.add).toHaveBeenCalledWith(issue.id, 6))
    await removeParticipantButton('李四')

    fireEvent.click(await removeParticipantButton('张三'))
    await waitFor(() => expect(api.collaborators.remove).toHaveBeenCalledWith(issue.id, 5))

    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByTestId('todo-detail-toggle-deliveries'))
    const deliveryRow = screen.getByTestId('todo-detail-open-delivery-delivery-1')
    expect(deliveryRow).toHaveTextContent('详情交付')
    expect(deliveryRow).toHaveTextContent('交付说明 · 1 个附件')
    expect(deliveryRow).toHaveTextContent('张三 交付')
    await userEvent.click(deliveryRow)
    expect(await screen.findByText('report.md')).toBeInTheDocument()
    open.mockRestore()
  })
})
