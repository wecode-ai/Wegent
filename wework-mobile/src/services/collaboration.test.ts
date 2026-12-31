import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIndependentIssueDraft } from '../../../packages/collaboration/src/platform/independentIssueDraft'
import { createCollaboration, type Project } from './collaboration'
import { RuntimeApi } from './runtimeApi'
import { createIssueDiscussion } from './issueDiscussion'
import {
  answerPendingProject,
  enrichPendingRuntime,
  mergePendingProjects,
  PendingCommentPersistedError,
  readPendingProjects,
  revalidatePendingProject,
} from './pendingProjects'
import { sharedEntry } from '@/domain/pendingProjects'
import type { PendingEntry } from '@/domain/pendingWork'
import type { IssueHumanRequest } from '../../../packages/collaboration/src/issueParticipation'
import type {
  ProjectChatClient,
  ProjectChatMessage,
} from '../../../packages/chat-core/src/project-chat'

vi.mock('expo-file-system', () => ({
  File: class {
    exists = true
  },
}))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'client-message' }))
const config = {
  backendUrl: 'https://example.test',
  apiBaseUrl: 'https://example.test/api',
  socketBaseUrl: 'https://example.test',
  socketPath: '/socket.io',
  accessToken: 'test',
}
const signal = new AbortController().signal
const issue = {
  id: 'i/1',
  cloud_project_id: 'p',
  title: 'Fix the app',
  status: 'pending',
  assignee_user_id: 7,
  version: 1,
  metadata: {},
  can_view_detail: true,
  task_bindings: [],
}
const project = {
  id: 'p',
  project_store: 'backend',
  task_provider: 'backend',
  current_user_id: 7,
} as Project
function setup() {
  const api = new RuntimeApi(config)
  api.updateBackend(config, 7)
  const client = api.collaborationTransport()
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  const service = createCollaboration(client, null, 7, 'viewer', api)
  return { api, fetcher, service }
}
afterEach(() => vi.unstubAllGlobals())
describe('mobile collaboration transport and ownership', () => {
  it.each(['local', 'backend'] as const)(
    'reuses the %s project list until that source disconnects',
    async store => {
      const load = vi.fn(async () => (store === 'local' ? [] : { items: [] }))
      const service = createCollaboration(
        { get: load } as unknown as Parameters<typeof createCollaboration>[0],
        { request: load } as unknown as Parameters<typeof createCollaboration>[1],
        7,
        'me'
      )
      async function open() {
        const catalog = store === 'local' ? service.localProjects : service.cloudProjects
        const done = Promise.withResolvers<void>()
        const check = () => {
          if (catalog.getSnapshot().settled) done.resolve()
        }
        const stop = catalog.subscribe(check)
        check()
        await done.promise
        expect(catalog.getSnapshot().status).toBe('ready')
        stop()
      }
      await open()
      service.invalidateProjects(store === 'local' ? 'backend' : 'local')
      await open()
      expect(load).toHaveBeenCalledOnce()
      service.invalidateProjects(store)
      await open()
      expect(load).toHaveBeenCalledTimes(2)
    }
  )

  it('respects discussion-only receipts and invitation scope and resolves explicit project agents on demand', async () => {
    const { api, service, fetcher } = setup()
    const executeTaskComment = vi.fn().mockResolvedValue([])
    const subscribe = vi.fn().mockResolvedValue({
      snapshot: { messages: [], latestSequence: 0, currentUserId: '7' },
      unsubscribe: vi.fn(),
    })
    const send = vi.fn(async ({ clientMessageId, text, mentions }) => ({
      messageId: clientMessageId + '-saved',
      taskId: issue.id,
      projectId: project.id,
      sender: { type: 'user', id: '7' },
      content: text,
      sequenceNumber: Number(clientMessageId),
      metadata: mentions[0]?.type === 'user' ? { execution_dispatch: 'comment_only' } : {},
    }))
    vi.spyOn(api, 'projectChat').mockReturnValue({
      subscribe,
      send,
      executeTaskComment,
    } as unknown as ProjectChatClient)
    const feed = createIssueDiscussion(service, api, { id: issue.id, project })
    const stop = feed.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('ready'))
      await feed.send('[$@同事](wework-member://8) 你好', '1', 'parent')
      expect(send.mock.calls[0][0]).toMatchObject({
        text: '@同事 你好',
        mentions: [{ type: 'user', id: '8', label: '同事' }],
      })
      await feed.send('@QA 请查看', '2', undefined, { commentOnly: true })
      expect(executeTaskComment).not.toHaveBeenCalled()
      await feed.send('继续', '3', 'parent')
      expect(executeTaskComment.mock.calls[0][0]).toEqual({
        projectId: 'p',
        taskId: issue.id,
        triggerMessageId: '3-saved',
        attachmentIds: [],
      })
      expect(fetcher).not.toHaveBeenCalled()
      fetcher.mockResolvedValueOnce(
        Response.json([
          { id: 21, name: 'Code Reviewer' },
          { id: 22, name: 'QA' },
        ])
      )
      await feed.send('@Code Reviewer，请检查', '4')
      await feed.send('再请 @QA 看一下 @QA', '5')
      expect(fetcher).toHaveBeenCalledOnce()
      expect(send.mock.calls[3][0].mentions).toEqual([
        { type: 'agent', id: '21', label: 'Code Reviewer' },
      ])
      expect(send.mock.calls[4][0].mentions).toEqual([{ type: 'agent', id: '22', label: 'QA' }])
      expect(executeTaskComment).toHaveBeenCalledTimes(3)
      expect(feed.getSnapshot().data).toHaveLength(5)
    } finally {
      stop()
    }
  })

  it('updates live text without rebuilding discussions and hides messages after access loss', async () => {
    const { api, service } = setup()
    const row: ProjectChatMessage = {
      projectId: 'p',
      taskId: issue.id,
      messageId: 'm',
      sequenceNumber: 1,
      content: 'a',
      traceRef: 'trace',
      traceState: 'available',
      runtimeAddress: { deviceId: 'desktop', taskId: 'run' },
      metadata: {},
      sender: { type: 'agent', id: 'qa', name: 'QA' },
      status: 'streaming',
      type: 'agent_chunk',
      createdAt: '2026-12-27',
      updatedAt: '2026-12-27',
    }
    let chunk!: (message: ProjectChatMessage) => void
    let denyRefresh!: (reason: Error) => void
    let page!: NonNullable<
      NonNullable<Parameters<ProjectChatClient['subscribe']>[5]>['onVerifiedPage']
    >
    const subscribe = vi
      .fn<ProjectChatClient['subscribe']>()
      .mockImplementationOnce(async (...args) => {
        chunk = args[4]!
        page = args[5]!.onVerifiedPage!
        return {
          snapshot: { currentUserId: '7', latestSequence: 1, messages: [row] },
          unsubscribe: vi.fn(),
        }
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            denyRefresh = reject
          })
      )
    let save!: (message: ProjectChatMessage) => void
    const send = vi.fn(
      () =>
        new Promise<ProjectChatMessage>(resolve => {
          save = resolve
        })
    )
    const executeTaskComment = vi.fn()
    vi.spyOn(api, 'projectChat').mockReturnValue({
      subscribe,
      send,
      executeTaskComment,
    } as unknown as ProjectChatClient)
    const feed = createIssueDiscussion(service, api, { id: issue.id, project })
    const changed = vi.fn()
    const stop = feed.subscribe(changed)
    try {
      await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('ready'))
      const first = feed.getSnapshot()
      changed.mockClear()
      chunk({ ...row, content: 'b' })
      chunk({ ...row, content: 'c' })
      expect(first.live?.streamingBody(row)).toBe('abc')
      expect(feed.getSnapshot()).toBe(first)
      expect(changed).not.toHaveBeenCalled()
      page([
        { kind: 'page', message: { ...row, content: 'done', status: 'completed' } },
        { kind: 'page', message: { ...row, messageId: 'm2', sequenceNumber: 2 } },
      ])
      expect(changed).toHaveBeenCalledOnce()
      expect(feed.getSnapshot().data?.map(item => item.content)).toEqual(['done', 'a'])
      if (!feed.setActive) throw new Error('Expected a live project discussion')
      feed.setActive(false)
      const covered = feed.getSnapshot()
      changed.mockClear()
      for (const sequenceNumber of [3, 4]) {
        page([
          { kind: 'page', message: { ...row, messageId: 'm' + sequenceNumber, sequenceNumber } },
        ])
      }
      expect(feed.getSnapshot()).toBe(covered)
      expect(changed).not.toHaveBeenCalled()
      feed.setActive(true)
      expect(changed).toHaveBeenCalledOnce()
      expect(subscribe).toHaveBeenCalledOnce()
      feed.setActive(false)
      const restricted = {
        ...row,
        traceState: 'restricted' as const,
        runtimeAddress: null,
        content: '',
      }
      page([{ kind: 'source', message: restricted }])
      expect(feed.getSnapshot().data?.[0]).toMatchObject({ content: '', runtimeAddress: null })
      chunk({ ...restricted, messageId: 'm2', sequenceNumber: 2, content: 'public' })
      expect(feed.getSnapshot().data?.[1]).toMatchObject({
        content: 'public',
        runtimeAddress: null,
      })
      feed.setActive(true)
      const latest = feed.getSnapshot().data
      expect(latest?.map(item => item.sequenceNumber)).toEqual([1, 2, 3, 4])
      const sending = feed.send('later', 'late')
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
      feed.reload()
      expect(feed.getSnapshot().status).toBe('loading')
      expect(feed.getSnapshot().data).toBe(latest)
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2))
      feed.reload()
      feed.setActive(false)
      denyRefresh(new Error('denied'))
      await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('error'))
      save({ ...row, messageId: 'late' })
      await sending
      expect(executeTaskComment).not.toHaveBeenCalled()
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(feed.getSnapshot().data).toBeUndefined()
      chunk({ ...row, content: 'late' })
      expect(feed.getSnapshot().data).toBeUndefined()
    } finally {
      stop()
    }
  })
  it('checks linked tasks on the owning executor and never falls through from a missing phone profile', async () => {
    const remote = {
      request: vi.fn(async () => ({ success: false, code: 'task_archived' })),
      executeCommand: vi.fn(),
    }
    const api = new RuntimeApi(
      config,
      undefined,
      undefined,
      remote as unknown as ConstructorParameters<typeof RuntimeApi>[3]
    )
    await expect(api.collaborationTask('mobile-local:previous', 'task')).rejects.toThrow(
      '本机执行环境'
    )
    expect(remote.request).not.toHaveBeenCalled()
    await expect(api.collaborationTask('authorized', 'task')).rejects.toThrow('任务已归档')
    expect(remote.request).toHaveBeenCalledWith(
      'runtime.tasks.get',
      { taskId: 'task' },
      'authorized'
    )
  })
  it('keeps independent and project pages scoped and rejects stale operations before sending', async () => {
    const { service, api, fetcher } = setup()
    expect(fetcher).not.toHaveBeenCalled()
    fetcher.mockResolvedValueOnce(Response.json({ items: [issue], next_cursor: 'next' }))
    const result = await service.backendSources[0].myWork!.page!({
      scope: 'assigned',
      includeCompleted: false,
      limit: 30,
      viewerIds: [0, 7],
    })
    const url = new URL(String(fetcher.mock.calls[0][0]))
    expect(url.pathname).toEqual('/api/v1/cloud-work-items/my-work')
    expect(url.searchParams.get('scope')).toEqual('assigned')
    expect(url.searchParams.has('viewerIds')).toBe(false)
    expect(result.nextCursor).toEqual('next')
    fetcher.mockResolvedValueOnce(
      Response.json({
        items: [issue, { ...issue, id: 'solo', cloud_project_id: '' }],
        next_cursor: null,
      })
    )
    const own = await service.personal!.list(
      'participating',
      false,
      undefined,
      false,
      'attention',
      30
    )
    expect(own.items.map(item => item.id)).toEqual(['solo'])
    const query = new URL(String(fetcher.mock.calls[1][0])).searchParams
    expect(query.get('unlinked')).toEqual('true')
    expect(query.get('limit')).toEqual('30')
    api.updateBackend({ ...config, accessToken: 'second' }, 8)
    await expect(
      service.change({ id: issue.id, project }, 1, { status: 'completed' })
    ).rejects.toThrow('账号已变化')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('loads other assignees in an authorized project, but rejects restricted and moved details', async () => {
    const { service, fetcher } = setup()
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...issue, assignee_user_id: 8 }] }))
    expect((await service.issues(project, signal))[0].assignee_user_id).toBe(8)
    const target = { id: issue.id, project }
    for (const detail of [
      { ...issue, can_view_detail: false },
      { ...issue, cloud_project_id: 'other' },
    ]) {
      fetcher.mockResolvedValueOnce(Response.json(detail))
      await expect(service.detail(target, signal)).rejects.toThrow('无权访问')
    }
    fetcher.mockResolvedValueOnce(Response.json(issue))
    expect((await service.detail(target, signal)).title).toBe(issue.title)
    fetcher.mockResolvedValueOnce(Response.json({ ...issue, status: 'completed', version: 2 }))
    expect((await service.change(target, issue.version, { status: 'completed' })).version).toEqual(
      2
    )
    const [path, request] = fetcher.mock.calls.at(-1)!
    expect(path).toBe(config.apiBaseUrl + '/v1/loop-items/i%2F1')
    expect(JSON.parse(String(request?.body))).toEqual({ version: 1, status: 'completed' })
  })
  it('replaces the implicit delegate, persists once and never starts the agent on save', async () => {
    const { service, fetcher } = setup()
    const draft = createIndependentIssueDraft(null, 7, undefined, {
      initialAssignee: { kind: 'human', id: 8, name: 'other' },
    })
    draft.setField('title', 'Check UI')
    draft.delegateTo({ kind: 'agent', id: 12, key: 'agent:12', name: 'Agent' })
    fetcher.mockResolvedValueOnce(Response.json({ id: 'solo' }))
    expect(await service.create(draft.getSnapshot().draft, null, 'pending', 'request-1')).toEqual({
      id: 'solo',
      project: null,
    })
    expect(fetcher).toHaveBeenCalledOnce()
    const input = JSON.parse(String(fetcher.mock.calls[0][1]?.body)).issue
    expect(input).toMatchObject({
      assignee_id: null,
      participants: [],
      assignee_resource: { kind: 'agent', id: 12 },
      resource_participants: [{ kind: 'agent', id: 12 }],
      request_id: 'request-1',
    })
    fetcher.mockResolvedValueOnce(Response.json({ detail: 'conflict' }, { status: 409 }))
    await expect(
      service.comment({ id: 'solo', project: null }, 'comment', 'client')
    ).rejects.toMatchObject({ status: 409 })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('checks the exact issue and file before handing a reference to the native viewer', async () => {
    const { service, fetcher } = setup()
    const target = { id: issue.id, project }
    const file = { id: 'gitlab-1', display_name: 'demo.png', loop_item_id: issue.id }
    const files = service.attachments(target)
    const open = () => files.open('wegent://attachments/gitlab-1', 'demo.png', signal)
    fetcher.mockResolvedValueOnce(Response.json([{ ...file, loop_item_id: 'foreign' }]))
    await expect(open()).rejects.toThrow('附件不属于当前事项')
    fetcher.mockResolvedValueOnce(Response.json([{ ...file, id: 'other' }]))
    await expect(open()).rejects.toThrow('missing or ambiguous')
    fetcher.mockResolvedValueOnce(Response.json([file, { ...file, id: 'other' }]))
    await expect(files.open('/etc/demo.png', undefined, signal)).rejects.toThrow(
      'missing or ambiguous'
    )
    fetcher.mockResolvedValueOnce(Response.json([file]))
    await expect(open()).resolves.toEqual({
      kind: 'issue-attachment',
      issueId: issue.id,
      id: file.id,
      name: file.display_name,
      mimeType: 'image/png',
    })
    await expect(open()).resolves.toMatchObject({ id: file.id })
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(
      Array(4).fill(config.apiBaseUrl + '/v1/loop-items/i%2F1/attachments')
    )
  })
  it('keeps phone projects, identities, comments and updates on the phone executor', async () => {
    const request = vi.fn().mockResolvedValueOnce({
      items: [{ issue, task_bindings: [], project_key: 'P', project_name: 'Phone' }],
    })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const service = createCollaboration(
      null,
      { request, status: { deviceId: 'mobile-local:current' } },
      0,
      ''
    )
    expect(service.backendSources).toEqual([])
    const page = await service.phoneSources[0].myWork!.page!({
      scope: 'assigned',
      viewerIds: [0],
      limit: 30,
    })
    expect(page.items[0].cloud_project_id).toEqual('p')
    expect(request.mock.calls[0]).toEqual([
      'todos.my_work',
      expect.objectContaining({ assignee_user_ids: [0], scope: 'assigned', limit: 30 }),
    ])
    const target = { id: issue.id, project: { ...project, project_store: 'local' as const } }
    request.mockResolvedValueOnce([
      { id: 'local-file', display_name: 'notes.txt', loop_item_id: issue.id },
    ])
    request.mockResolvedValueOnce({ path: '/owned/notes.txt' })
    await expect(
      service.attachments(target).open('wegent://attachments/local-file', 'notes.txt', signal)
    ).resolves.toEqual({
      kind: 'workspace',
      target: { deviceId: 'mobile-local:current', path: '/owned' },
      path: '/owned/notes.txt',
    })
    expect(request.mock.calls.at(-1)).toEqual([
      'attachments.access',
      { project_id: 'p', item_id: issue.id, attachment_id: 'local-file' },
      undefined,
      signal,
    ])
    request.mockResolvedValueOnce({ ...issue, status: 'completed', version: 2 })
    expect((await service.change(target, 1, { status: 'completed' })).status).toBe('completed')
    request.mockResolvedValueOnce(undefined)
    await service.comment(target, 'ok', 'new-comment')
    expect(request.mock.calls.at(-1)).toEqual([
      'todos.comment.create',
      {
        comment: expect.objectContaining({
          project_id: 'p',
          task_id: issue.id,
          client_message_id: 'new-comment',
          content: 'ok',
        }),
      },
    ])
    expect(fetcher).not.toHaveBeenCalled()
  })
})

const question: IssueHumanRequest = {
  id: 'request',
  project_id: 'p',
  issue_id: issue.id,
  root_comment_id: 'root',
  item_id: 'question',
  runtime_device_id: 'desktop',
  runtime_task_id: 'run',
  question: 'Proceed?',
  recipient_user_id: 7,
  recipient_name: 'viewer',
  blocks_progress: true,
  status: 'pending',
  version: 1,
  created_at: '2026-12-26T09:00:00Z',
  updated_at: '2026-12-26T09:00:00Z',
}

function privateQuestion(): PendingEntry {
  return {
    ...sharedEntry(question, 'backend', 7)!,
    id: 'native',
    source: 'stand_in',
    sharedRequest: undefined,
    issue: { store: 'backend', projectId: 'p', issueId: issue.id },
    replyTarget: 'owner',
    standInOwner: { userId: 7, roleId: 'role' },
    conversation: {
      address: { deviceId: 'runtime-alias', taskId: 'run' },
      title: 'Assistant',
      projectName: 'Test',
      deviceName: 'Desktop',
      sourceWorkspacePath: '',
      updatedAt: 1,
      running: true,
    },
  }
}

describe('pending issue participation', () => {
  it('shares discovery by issue and bounds simultaneous reads across devices', async () => {
    const { service } = setup()
    let active = 0
    let peak = 0
    const list = vi.spyOn(service.pending, 'list').mockImplementation(async () => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      return { items: [] }
    })
    const batches = Array.from({ length: 4 }, (_, device) => {
      const row = privateQuestion()
      const own = { ...row, id: String(device), issue: { ...row.issue!, issueId: String(device) } }
      return enrichPendingRuntime(service, [row, own], new AbortController().signal)
    })
    const rows = await Promise.all(batches)
    expect(rows.every(batch => batch.length === 2)).toBe(true)
    expect(peak).toBe(4)
    expect(list).toHaveBeenCalledTimes(5)
  })
  it('isolates cancellation and rechecks permission outside a concurrent discovery', async () => {
    const { service } = setup()
    const row = privateQuestion()
    let release!: () => void
    const wait = new Promise<void>(resolve => (release = resolve))
    vi.spyOn(service.pending, 'list')
      .mockImplementationOnce(async (_, transport) => {
        await wait
        if (transport.aborted) throw new Error('cancelled another reader')
        return { items: [] }
      })
      .mockResolvedValue({ items: [question] })
    const controller = new AbortController()
    const departing = enrichPendingRuntime(service, [row], controller.signal)
    const remaining = enrichPendingRuntime(service, [row], signal)
    controller.abort()
    await expect(departing).rejects.toThrow()
    const authorization = revalidatePendingProject(service, row, signal)
    release()
    await expect(authorization).rejects.toThrow()
    await expect(remaining).resolves.toEqual([row])
  })
  it('stops cloud notifications immediately while the socket is still connecting', async () => {
    const { api, service } = setup()
    const event = { projectId: 'project', itemId: 'issue', version: 2, reason: 'runtime_status' }
    let notify!: (change: typeof event) => void
    const release = vi.fn()
    const changed = vi.fn()
    const onError = vi.fn()
    vi.spyOn(api, 'projectChat').mockReturnValue({
      subscribeLoopItemChanges: async (listener: typeof notify) => {
        notify = listener
        return release
      },
    } as unknown as ProjectChatClient)
    const stop = service.pending.subscribe('backend', changed, onError)
    notify(event)
    stop()
    notify(event)
    await Promise.resolve()
    expect(changed).toHaveBeenCalledExactlyOnceWith('backend', event)
    expect(release).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })
  it('deduplicates paginated work and native aliases, then distinguishes handoff from settlement', async () => {
    const { service, fetcher } = setup()
    let listed = question
    let inbox = [question]
    fetcher.mockImplementation(async url => {
      const path = new URL(String(url))
      if (path.pathname.endsWith('/wework-human-requests')) return Response.json({ items: inbox })
      if (path.pathname.endsWith('/human-requests')) return Response.json({ items: [listed] })
      return Response.json({
        items: [issue],
        next_cursor: path.searchParams.has('cursor') ? null : 'next',
      })
    })
    const first = await readPendingProjects(service, 'backend', signal)
    expect(first).toHaveLength(2)
    const native = privateQuestion()
    const merged = mergePendingProjects([native], first, 7)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      source: 'stand_in',
      replyTarget: 'shared',
      issue: { rootCommentId: 'root' },
    })
    inbox = []
    listed = { ...question, recipient_user_id: 8, version: 2 }
    await expect(revalidatePendingProject(service, native, signal)).rejects.toThrow()
    expect(
      (await readPendingProjects(service, 'backend', signal, first)).some(row => row.answeredAt)
    ).toBe(false)
    listed = { ...question, status: 'resolved', version: 3 }
    const settled = await readPendingProjects(service, 'backend', signal, first)
    expect(settled.find(row => row.sharedRequest)?.answeredAt).toBe(Date.parse(question.updated_at))
  })
  it('retains uncertain private questions and only retires those predating a verified transition', async () => {
    const { service, fetcher } = setup()
    const native = privateQuestion()
    const changed = '2026-12-26T10:00:00Z'
    fetcher.mockResolvedValueOnce(
      Response.json({
        issue: {
          project_id: 'p',
          issue_id: issue.id,
          status: 'completed',
          status_changed_at: changed,
        },
        items: [],
      })
    )
    const rows = await enrichPendingRuntime(
      service,
      [native, { ...native, id: 'inferred', createdAtInferred: true }],
      signal
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject({ closure: 'completed', answeredAt: Date.parse(changed) })
    expect(rows[1].answeredAt).toBeUndefined()
    const failure = vi.fn()
    fetcher.mockRejectedValueOnce(new TypeError('offline'))
    const [cached] = await enrichPendingRuntime(service, [native], signal, failure)
    expect(failure).toHaveBeenCalledOnce()
    expect(cached.replyTarget).toBeUndefined()
    await expect(revalidatePendingProject(service, cached, signal)).rejects.toThrow()
  })
  it('requires fresh permission and resumes the acknowledged reply without posting twice', async () => {
    const { api, service, fetcher } = setup()
    const send = vi.fn().mockResolvedValue({ messageId: 'reply', metadata: {} })
    const executeTaskComment = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([])
    vi.spyOn(api, 'projectChat').mockReturnValue({
      send,
      executeTaskComment,
    } as unknown as ProjectChatClient)
    const row = sharedEntry(question, 'backend', 7)!
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...question, can_reply: false }] }))
    await expect(answerPendingProject(service, row, 'yes', signal)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    fetcher.mockResolvedValueOnce(Response.json({ items: [question] }))
    const first = answerPendingProject(service, row, 'yes', signal)
    await expect(first).rejects.toBeInstanceOf(PendingCommentPersistedError)
    await expect(first).rejects.toMatchObject({ messageId: 'reply', detail: 'offline' })
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...question, can_reply: false }] }))
    await expect(answerPendingProject(service, row, 'yes', signal)).rejects.toThrow('问题已处理')
    expect(executeTaskComment).toHaveBeenCalledOnce()
    fetcher.mockResolvedValueOnce(Response.json({ items: [question] }))
    await answerPendingProject(service, row, 'yes', signal)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ replyToMessageId: 'root', text: 'yes' })
    )
    expect(executeTaskComment).toHaveBeenCalledTimes(2)
    expect(executeTaskComment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        humanRequestId: 'request',
        triggerMessageId: 'reply',
        taskId: issue.id,
      })
    )
  })
  it('discovers local owner and account questions but only dispatches to the current author’s thread', async () => {
    const old = { ...question, id: 'old', recipient_user_id: 0, item_id: 'old' }
    let saved: object | undefined
    let attempts = 0
    const request = vi
      .fn()
      .mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'todos.my_work') return { items: [] }
        if (method === 'todos.humanRequests.inbox') return { items: [question, old] }
        if (method === 'todos.humanRequests.list') return { items: [question] }
        if (method === 'todos.comment.list')
          return [
            {
              project_id: 'p',
              task_id: issue.id,
              message_id: 'root',
              sender_type: 'agent',
              sender_id: 'a',
              metadata: { execution_id: 8 },
            },
            ...(saved ? [saved] : []),
          ]
        if (method === 'todos.comment.create') {
          saved = { ...(params.comment as object), message_id: 'saved' }
          return saved
        }
        if (method === 'executions.enqueue') {
          if (++attempts === 1) throw new Error('executor unavailable')
          return { id: 23 }
        }
        throw new Error(method)
      })
    const service = createCollaboration(
      null,
      { request, status: { deviceId: 'mobile-local:current' } },
      7,
      'viewer'
    )
    const [current, owner] = await readPendingProjects(service, 'local', signal)
    expect(owner.replyTarget).toBeUndefined()
    const signedOut = createCollaboration(
      null,
      { request, status: { deviceId: 'mobile-local:current' } },
      0,
      'local'
    )
    const [local] = await readPendingProjects(signedOut, 'local', signal)
    expect(local.replyTarget).toBe('shared')
    await expect(answerPendingProject(service, current, 'yes', signal)).rejects.toMatchObject({
      messageId: 'saved',
      message: '已发到讨论，AI 尚未接收',
    })
    await answerPendingProject(service, current, 'yes', signal)
    expect(request.mock.calls.filter(([name]) => name === 'todos.comment.create')).toHaveLength(1)
    expect(attempts).toBe(2)
    expect(request).toHaveBeenCalledWith(
      'todos.humanRequests.inbox',
      { user_ids: [0, 7] },
      undefined,
      signal
    )
    expect(request).toHaveBeenCalledWith(
      'executions.enqueue',
      expect.objectContaining({
        agent_id: 'a',
        trigger_message_id: 'saved',
        payload: { message: 'yes', human_request_id: 'request' },
      }),
      undefined,
      signal
    )
  })
})
