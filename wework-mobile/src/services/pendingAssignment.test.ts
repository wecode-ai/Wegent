import { afterEach, expect, it, vi } from 'vitest'
import type { IssueHumanRequest } from '../../../packages/collaboration/src/issueParticipation'
import { createCollaboration } from './collaboration'
import { RuntimeApi } from './runtimeApi'

vi.mock('expo-file-system', () => ({ File: class {} }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'client-message' }))

const target = {
  store: 'backend' as const,
  projectId: 'project',
  issueId: 'i/1',
  rootCommentId: 'root',
}
const question: IssueHumanRequest = {
  id: 'q/1',
  project_id: target.projectId,
  issue_id: target.issueId,
  root_comment_id: target.rootCommentId,
  runtime_device_id: 'device',
  runtime_task_id: 'task',
  item_id: 'item',
  question: 'Proceed?',
  recipient_user_id: null,
  recipient_name: null,
  responsible_user_id: 7,
  blocks_progress: false,
  status: 'pending',
  can_assign: true,
  version: 3,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}
const person = { id: 8, name: 'other' }
const signal = new AbortController().signal
const config = {
  backendUrl: 'https://example.test',
  apiBaseUrl: 'https://example.test/api',
  socketBaseUrl: 'https://example.test',
  socketPath: '/socket.io',
  accessToken: 'test',
}

afterEach(() => vi.unstubAllGlobals())

it('assigns a single question at its exact version without changing the issue or replying', async () => {
  const api = new RuntimeApi(config)
  api.updateBackend(config, 7)
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  const service = createCollaboration(api.collaborationTransport(), null, 7, 'viewer')
  const saved = {
    ...question,
    version: 4,
    recipient_user_id: person.id,
    recipient_name: person.name,
  }
  fetcher.mockResolvedValueOnce(Response.json(saved))
  await expect(service.assignPending(target, question, person, signal)).resolves.toEqual(saved)
  expect(fetcher).toHaveBeenCalledTimes(1)
  const [url, request] = fetcher.mock.calls[0]!
  expect(url).toBe('https://example.test/api/v1/loop-items/i%2F1/human-requests/q%2F1')
  expect(request?.method).toBe('PUT')
  expect(JSON.parse(String(request?.body))).toEqual({
    version: 3,
    recipient_user_id: 8,
    blocks_progress: false,
  })
  fetcher.mockResolvedValueOnce(Response.json({ ...saved, version: 3 }))
  await expect(service.assignPending(target, question, person, signal)).rejects.toThrow(
    '确认指派结果'
  )
  api.updateBackend({ ...config, accessToken: 'other' }, 8)
  await expect(service.assignPending(target, question, person, signal)).rejects.toThrow(
    '账号已变化'
  )
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('rejects forbidden, stale and wrong-scope requests before dispatch, including across stores', async () => {
  const request = vi.fn()
  const phone = { status: { deviceId: 'local' }, request }
  const service = createCollaboration(null, phone, 0, 'local')
  const local = { ...target, store: 'local' as const }
  const self = { id: 0, name: 'local' }
  for (const invalid of [
    { can_assign: false },
    { status: 'answering' as const },
    { root_comment_id: 'other' },
    { version: 0 },
  ]) {
    await expect(
      service.assignPending(local, { ...question, ...invalid }, self, signal)
    ).rejects.toThrow('不可指派')
  }
  await expect(service.assignPending(local, question, person, signal)).rejects.toThrow('处理人')
  await expect(service.assignPending(target, question, person, signal)).rejects.toThrow(
    '来源不可用'
  )
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce({
    ...question,
    recipient_user_id: 0,
    recipient_name: 'local',
    version: 4,
  })
  await expect(service.assignPending(local, question, self, signal)).resolves.toMatchObject({
    can_reply: true,
    recipient_user_id: 0,
  })
  expect(request).toHaveBeenCalledWith(
    'todos.humanRequests.assign',
    {
      project_id: target.projectId,
      task_id: target.issueId,
      request_id: question.id,
      recipient_user_id: 0,
      recipient_name: 'local',
      blocks_progress: false,
      version: 3,
    },
    undefined,
    signal
  )
})
