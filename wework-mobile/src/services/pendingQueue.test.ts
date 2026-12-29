import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPendingSignals } from '@/domain/pendingSignals'
import type { PendingEntry } from '@/domain/pendingWork'
import { RuntimeTaskLifecycleProjection, runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import type { Collaboration } from './collaboration'
import { createPendingQueue, type PendingQueue, type PendingRuntime } from './pendingQueue'
import { readPendingConversation, readPendingRuntime, answerPendingRuntime } from './pendingRuntime'

const files = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_: string, value: string) => value,
  randomUUID: () => 'retained',
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'test/',
  getInfoAsync: async (path: string) => ({ exists: files.has(path) }),
  readAsStringAsync: async (path: string) => files.get(path),
  writeAsStringAsync: async (path: string, text: string) => {
    files.set(path, text)
  },
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    files.set(to, files.get(from)!)
    files.delete(from)
  },
}))
vi.mock('./pendingRuntime', () => ({
  readPendingRuntime: vi.fn(),
  readPendingConversation: vi.fn(),
  answerPendingRuntime: vi.fn(),
}))

const address = { deviceId: 'mac', taskId: 'one' }
const row: PendingEntry = {
  id: JSON.stringify(['mac', 'one', 'item:item']),
  title: 'Release',
  question: 'Ready?',
  timestamp: 100,
  source: 'task',
  replyTarget: 'task',
  conversation: {
    address,
    title: 'Release',
    deviceName: 'Mac',
    projectName: 'Design',
    updatedAt: 1,
    running: false,
    sourceWorkspacePath: '/work',
  },
  block: {
    id: 'question',
    subtaskId: 'turn',
    type: 'tool',
    toolName: 'request_user_input',
    status: 'pending',
    createdAt: 1,
    renderPayload: {
      kind: 'request_user_input',
      itemId: 'item',
      questions: [{ id: 'review', question: 'Ready?' }],
    },
  },
}
const stops = new Set<() => void>()
beforeEach(() => {
  vi.mocked(readPendingRuntime).mockResolvedValue([row])
  vi.mocked(readPendingConversation).mockResolvedValue([row])
})
afterEach(() => {
  for (const stop of stops) stop()
  stops.clear()
  files.clear()
  vi.resetAllMocks()
  vi.useRealTimers()
})
let user = 0
function setup(backendScope = 'user-' + ++user, ids = ['mac']) {
  let revoke!: (ids: string[]) => void
  const receipt = vi.fn()
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const runtime = {
    api: {},
    devices: ids.map(device_id => ({ device_id, status: 'online' })),
    cloudConnected: true,
    captureReceipt: () => receipt,
    pendingSignals: createPendingSignals(lifecycle),
    subscribeRevocations: (listener: typeof revoke) => {
      revoke = listener
      return () => {}
    },
    taskRunningByKey: new Map(),
    issueTasks: new Map(),
  } as unknown as PendingRuntime
  const inbox = vi.fn(async () => [] as unknown[])
  let notify!: Parameters<Collaboration['pending']['subscribe']>[1]
  const subscribe: Collaboration['pending']['subscribe'] = (_store, changed) => {
    notify = changed
    return () => {}
  }
  const detail = vi.fn()
  const assignments: unknown[] = []
  const pendingWork = vi.fn(() => async () => ({ items: assignments, nextCursor: null }))
  const list = vi.fn()
  const assignPending = vi.fn()
  const thread = vi.fn()
  let changed!: Parameters<Collaboration['onChange']>[0]
  const service = {
    personal: {},
    onChange(listener: typeof changed) {
      changed = listener
      return () => {}
    },
    detail,
    userId: 7,
    pending: { inbox, subscribe, list, thread },
    pendingWork,
    assignPending,
  } as unknown as Collaboration
  const report = vi.fn()
  const queue = createPendingQueue({ service, phone: null, backendScope, report })
  const stop = queue.connect(runtime)
  stops.add(stop)
  queue.configure(runtime, true, true)
  return {
    queue,
    runtime,
    lifecycle,
    assignments,
    receipt,
    report,
    inbox,
    pendingWork,
    revoke,
    list,
    notify,
    changed,
    detail,
    assignPending,
    thread,
    close() {
      stop()
      stops.delete(stop)
    },
  }
}
function until(
  queue: PendingQueue,
  predicate = (q: ReturnType<PendingQueue['getSnapshot']>) => !q.loading
) {
  if (predicate(queue.getSnapshot())) return Promise.resolve()
  return new Promise<void>(resolve => {
    const off = queue.subscribe(() => {
      if (predicate(queue.getSnapshot())) {
        off()
        resolve()
      }
    })
  })
}

it('reuses the drawer snapshot and updates only the known task when a question settles elsewhere', async () => {
  const { queue, runtime, inbox } = setup()
  await until(queue)
  expect(queue.getSnapshot().pending).toEqual([row])
  queue.configure(runtime, false, true)
  queue.configure(runtime, true, false)
  runtime.pendingSignals.changed({ ...address, taskId: 'unrelated' }, 'terminal')
  expect(readPendingRuntime).toHaveBeenCalledTimes(1)
  expect(inbox).toHaveBeenCalledTimes(1)
  expect(readPendingConversation).not.toHaveBeenCalled()
  runtime.pendingSignals.answered(address, { itemId: 'item', answers: {} })
  await until(queue)
  expect(readPendingConversation).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().pending).toHaveLength(0)
  expect(queue.find(row.id, true)?.answeredAt).toBeDefined()
  expect(answerPendingRuntime).not.toHaveBeenCalled()
})
it('shows a ready source before the slow device and retries only the failed device', async () => {
  let fail!: (error: Error) => void
  const slow = new Promise<PendingEntry[]>((_, reject) => {
    fail = reject
  })
  vi.mocked(readPendingRuntime).mockImplementation(async (_, device) =>
    device === 'mac' ? [row] : slow
  )
  const { queue, inbox } = setup('other', ['slow', 'mac'])
  await until(queue, q => q.pending.length === 1)
  expect(queue.getSnapshot().loading).toBe(true)
  fail(new Error('offline'))
  await until(queue)
  expect(queue.getSnapshot().errors).toHaveLength(1)
  vi.mocked(readPendingRuntime).mockResolvedValue([])
  queue.retryFailed()
  await until(queue)
  expect(queue.getSnapshot().errors).toEqual([])
  expect(vi.mocked(readPendingRuntime).mock.calls.map(call => call[1])).toEqual([
    'slow',
    'mac',
    'slow',
  ])
  expect(inbox).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().pending).toEqual([row])
})
it('local ignore retains the draft and does not send, even after reloading or switching accounts', async () => {
  const first = setup('same-user')
  await until(first.queue)
  first.queue.setDraft(row, 'check scope')
  expect(await first.queue.dismiss([row])).toBe(true)
  first.close()
  const next = setup('same-user')
  await until(next.queue)
  expect(next.queue.getSnapshot().pending).toEqual([])
  const saved = next.queue.find(row.id, true)!
  expect(saved.dismissed).toBe(true)
  expect(next.queue.getDraft(saved)).toBe('check scope')
  next.queue.setDraft(saved, '')
  expect(next.queue.getDraft(saved)).toBe('')
  const other = setup('user-b')
  await until(other.queue)
  expect(other.queue.getSnapshot().history).toHaveLength(0)
  expect(other.queue.getDraft(row)).toBe('')
  expect(other.queue.getSnapshot().pending).toEqual([row])
  expect(answerPendingRuntime).not.toHaveBeenCalled()
})
it('keeps failed text, serializes with the original conversation and records a single confirmed answer', async () => {
  const { queue, runtime, receipt, report } = setup()
  await until(queue)
  expect(queue.find(row.id, false)).toBe(row)
  queue.setDraft(row, 'ready')
  expect(queue.getDraft(row)).toBe('ready')
  const release = runtime.pendingSignals.acquire(row.id)!
  expect(await queue.reply(row, 'ready')).toBe(false)
  release()
  vi.mocked(answerPendingRuntime).mockRejectedValueOnce(new Error('offline'))
  expect(await queue.reply(row, 'ready')).toBe(false)
  await until(queue)
  expect(report).toHaveBeenCalledTimes(1)
  expect(queue.getDraft(row)).toBe('ready')
  expect(queue.getSnapshot().history).toEqual([])
  const accepted = queue.reply(row, 'ready')
  expect(await queue.reply(row, 'ready')).toBe(false)
  expect(await accepted).toBe(true)
  await until(queue)
  expect(receipt).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().pending).toHaveLength(0)
  expect(queue.getSnapshot().history).toMatchObject([{ answer: 'ready' }])
  expect(queue.getDraft(row)).toBe('')
  expect(answerPendingRuntime).toHaveBeenCalledTimes(2)
})
it('cancels a pending reply on device revocation without acknowledging the old session', async () => {
  const { queue, revoke, receipt } = setup()
  await until(queue)
  vi.mocked(answerPendingRuntime).mockImplementationOnce(async (_api, _row, _response, signal) => {
    await new Promise<void>(resolve =>
      signal!.addEventListener('abort', () => resolve(), { once: true })
    )
  })
  const result = queue.reply(row, 'ready')
  expect(answerPendingRuntime).toHaveBeenCalledTimes(1)
  revoke(['mac'])
  expect(await result).toBe(false)
  expect(receipt).not.toHaveBeenCalled()
  expect(queue.getSnapshot()).toMatchObject({ pending: [], history: [], busy: false })
  expect(await queue.reply(row, 'ready')).toBe(false)
})

const request = {
  id: 'request',
  project_id: 'project',
  issue_id: 'issue',
  root_comment_id: 'root',
  runtime_device_id: 'mac',
  runtime_task_id: 'one',
  item_id: 'item',
  question: 'Approve?',
  recipient_user_id: 7,
  can_assign: true,
  status: 'pending',
  version: 2,
  created_at: '2026-01-01T00:00:00Z',
}
it('checks version before assigning a shared question and preserves a draft after a handoff', async () => {
  vi.mocked(readPendingRuntime).mockResolvedValue([])
  const { queue, assignPending, inbox, list } = setup()
  inbox.mockResolvedValue([request])
  list.mockResolvedValueOnce({ items: [{ ...request, version: 3 }] })
  await until(queue)
  const person = { id: 8, name: 'Alex' }
  const first = queue.getSnapshot().pending[0]!
  queue.setDraft(first, 'context')
  expect(await queue.assign(first, person)).toBe(false)
  expect(assignPending).not.toHaveBeenCalled()
  await until(queue)
  list.mockResolvedValueOnce({ items: [request] })
  inbox.mockResolvedValue([])
  expect(await queue.assign(queue.getSnapshot().pending[0]!, person)).toBe(true)
  await until(queue)
  expect(assignPending).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().pending).toEqual([])
  expect(queue.getDraft(queue.getSnapshot().history[0]!)).toBe('context')
  expect(answerPendingRuntime).not.toHaveBeenCalled()
})

it('does not report a shared reply as handled until the project confirms resolution', async () => {
  vi.mocked(readPendingRuntime).mockResolvedValue([])
  const { queue, inbox, list, thread } = setup()
  inbox.mockResolvedValue([request])
  list.mockResolvedValueOnce({ items: [request] })
  const send = vi.fn(async () => ({ messageId: 'reply' }))
  thread.mockResolvedValue({
    client: { send, executeTaskComment: async () => [] },
    release: vi.fn(),
  })
  await until(queue)
  const item = queue.getSnapshot().pending[0]!
  inbox.mockResolvedValue([{ ...request, status: 'answering' }])
  expect(await queue.reply(item, 'yes')).toBe(true)
  await until(queue)
  expect(send).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().history).toEqual([])
  expect(queue.getSnapshot().pending[0]?.replyTarget).toBeUndefined()
  expect(await queue.reply(item, 'yes')).toBe(false)
  inbox.mockResolvedValue([])
  list.mockResolvedValueOnce({
    items: [{ ...request, status: 'resolved', updated_at: '2026-01-02T00:00:00Z' }],
  })
  queue.updateIssue('backend')
  await until(queue)
  expect(queue.getSnapshot().pending).toEqual([])
  expect(queue.getSnapshot().history[0]?.answeredAt).toBe(Date.parse('2026-01-02T00:00:00Z'))
})

const issue = {
  id: 'issue',
  cloud_project_id: 'project',
  status: 'open',
  assignee_user_id: 7,
  title: 'Review changes',
  project_name: 'Mobile',
  updated_at: '2026-12-29T10:00:00Z',
}

it('restores an assignment when transcripts confirm the last task stopped without a terminal event', async () => {
  vi.mocked(readPendingRuntime).mockResolvedValue([])
  const { queue, runtime, lifecycle, assignments, pendingWork } = setup()
  assignments.push(issue)
  await until(queue)
  expect(queue.getSnapshot().pending).toMatchObject([
    { title: issue.project_name, issue: { issueId: issue.id } },
  ])
  const other = { ...address, taskId: 'two' }
  const issueTasks = new Map(
    [address, other].map(task => [
      runtimeTaskKey(task),
      {
        taskId: task.taskId,
        runtime: 'codex',
        title: 'Issue',
        workspacePath: '/work',
        running: true,
        runtimeHandle: { origin: { cloudProjectId: issue.cloud_project_id, loopItemId: issue.id } },
      },
    ])
  )
  const sync = (active = true) =>
    queue.configure(
      { ...runtime, issueTasks, taskRunningByKey: lifecycle.snapshot() },
      active,
      false
    )
  sync()
  expect(queue.getSnapshot().pending).toEqual([])
  lifecycle.transcriptReceived(lifecycle.transcriptRequested(address), false)
  sync()
  expect(queue.getSnapshot().pending).toEqual([])
  const stale = lifecycle.transcriptRequested(other)
  lifecycle.executorStarted(other)
  lifecycle.transcriptReceived(stale, false)
  sync()
  expect(queue.getSnapshot().pending).toEqual([])
  lifecycle.transcriptReceived(lifecycle.transcriptRequested(other), false)
  sync()
  const restored = queue.getSnapshot().pending
  expect(restored).toMatchObject([{ title: issue.project_name, issue: { issueId: issue.id } }])
  sync(false)
  const send = lifecycle.sendRequested(address)
  sync(false)
  lifecycle.sendRejected(send)
  sync()
  expect(queue.getSnapshot().pending).toBe(restored)
  expect(pendingWork).toHaveBeenCalledOnce()
  expect(readPendingRuntime).toHaveBeenCalledOnce()
  expect(readPendingConversation).not.toHaveBeenCalled()
})

it('coalesces live notifications for one issue without reloading work pages or unaffected devices', async () => {
  vi.useFakeTimers()
  const { queue, notify, detail, pendingWork } = setup()
  await until(queue)
  detail.mockResolvedValue(issue)
  const event = { projectId: 'project', itemId: 'issue', reason: 'runtime_status', version: 1 }
  notify('backend', event)
  notify('backend', { ...event, version: 2 })
  await vi.runOnlyPendingTimersAsync()
  await until(queue)
  expect(pendingWork).toHaveBeenCalledTimes(1)
  expect(readPendingRuntime).toHaveBeenCalledTimes(1)
  expect(detail).toHaveBeenCalledTimes(1)
  expect(queue.getSnapshot().pending.some(r => r.issue?.issueId === 'issue' && r.projectItem)).toBe(
    true
  )
})

it('defers a report edit until drawer open and merges its cloud notification by issue', async () => {
  vi.useFakeTimers()
  const { queue, runtime, changed, notify, detail, pendingWork, inbox } = setup()
  await until(queue)
  queue.configure(runtime, false, false)
  detail.mockImplementation(async ({ id }) => ({ ...issue, id }))
  changed({ project: null, projectId: 'project', id: 'report-only' })
  changed({ project: null, projectId: 'project', id: 'issue' })
  await vi.runOnlyPendingTimersAsync()
  expect(detail).not.toHaveBeenCalled()
  expect(inbox).toHaveBeenCalledOnce()
  notify('backend', { projectId: 'project', itemId: 'issue', reason: 'updated', version: 2 })
  queue.configure(runtime, false, true)
  await until(queue)
  expect(
    queue
      .getSnapshot()
      .pending.flatMap(r => r.issue?.issueId ?? [])
      .sort()
  ).toEqual(['issue', 'report-only'])
  expect(detail).toHaveBeenCalledTimes(2)
  expect(pendingWork).toHaveBeenCalledOnce()
  expect(readPendingRuntime).toHaveBeenCalledOnce()
})
