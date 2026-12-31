import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPendingSignals } from '@/domain/pendingSignals'
import { interactionId } from '@/domain/pendingRuntime'
import type { PendingEntry } from '@/domain/pendingWork'
import { RuntimeTaskLifecycleProjection, runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import type { Collaboration } from './collaboration'
import { createPendingQueue, type PendingQueue, type PendingRuntime } from './pendingQueue'
import { readPendingConversation, readPendingRuntime, answerPendingRuntime } from './pendingRuntime'

const files = vi.hoisted(() => new Map<string, string>())
const readFile = vi.hoisted(() => vi.fn(async (path: string) => files.get(path)))
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_: string, value: string) => value,
  randomUUID: () => 'retained',
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'test/',
  getInfoAsync: async (path: string) => ({ exists: files.has(path) }),
  readAsStringAsync: readFile,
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
function setup(
  backendScope = 'user-' + ++user,
  ids = ['mac'],
  cloudConnected = true,
  phone: Parameters<typeof createPendingQueue>[0]['phone'] = null
) {
  let revoke!: (ids: string[]) => void
  const receipt = vi.fn()
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const runtime = {
    api: {},
    devices: ids.map(device_id => ({ device_id, status: 'online' })),
    cloudConnected,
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
  const queue = createPendingQueue({ service, phone, backendScope, report })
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

it('loads only the recovered phone project source while cloud remains usable', async () => {
  const status = { state: 'failed' }
  const phone = { accountScope: 'phone-test', status } as unknown as NonNullable<
    Parameters<typeof createPendingQueue>[0]['phone']
  >
  const { queue, runtime, pendingWork } = setup(undefined, ['mac'], true, phone)
  await until(queue)
  expect(pendingWork.mock.calls).toEqual([['backend', expect.anything()]])
  expect(queue.getSnapshot().pending).toEqual([row])
  status.state = 'running'
  queue.configure(runtime, true, false)
  await until(queue)
  expect(pendingWork.mock.calls).toEqual([
    ['backend', expect.anything()],
    ['local', expect.anything()],
  ])
  expect(readPendingRuntime).toHaveBeenCalledOnce()
})

function dualQueue(backendScope?: string) {
  const deviceId = 'mobile-local:phone'
  const phone = {
    accountScope: 'test-local',
    status: { state: 'running' },
    ownsDevice: (id: string) => id === deviceId,
  } as unknown as NonNullable<Parameters<typeof setup>[3]>
  const localRow = {
    ...row,
    id: 'local-question',
    conversation: { ...row.conversation!, address: { ...address, deviceId } },
  }
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [localRow] : [row]
  )
  return { ...setup(backendScope, ['mac', deviceId], true, phone), localRow, deviceId }
}

it('refreshes local questions while a cloud request is unresolved', async () => {
  const { queue, localRow, deviceId } = dualQueue()
  await until(queue)
  let finish!: () => void
  const slow = new Promise<PendingEntry[]>(resolve => {
    finish = () => resolve([row])
  })
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) => (id === deviceId ? [] : slow))
  queue.refresh()
  await until(queue, q => q.loading && !q.pending.some(r => r.id === localRow.id))
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [localRow] : slow
  )
  queue.refresh()
  await until(queue, q => q.loading && q.pending.some(r => r.id === localRow.id))
  finish()
  await until(queue)
  expect(queue.getSnapshot().pending).toHaveLength(2)
})

it.each(['read', 'reply'])(
  'preserves a manual refresh queued during a %s and consumes it once',
  async operation => {
    const { queue, runtime } = setup()
    await until(queue)
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const fresh = { ...row, id: 'fresh', title: 'Fresh' }
    const reads = vi.mocked(readPendingRuntime)
    reads.mockImplementation(async (_, __, ___, options) => (options?.force ? [fresh] : []))
    let reply: Promise<boolean> | undefined
    if (operation === 'read') {
      reads.mockImplementationOnce(async () => {
        started.resolve()
        await gate.promise
        return [row]
      })
      queue.refresh()
      await started.promise
    } else {
      vi.mocked(answerPendingRuntime).mockImplementationOnce(() => gate.promise)
      reply = queue.reply(row, 'yes')
    }
    queue.refresh()
    queue.refresh()
    gate.resolve()
    if (reply) expect(await reply).toBe(true)
    await until(queue, state => !state.loading && state.pending.some(item => item.id === fresh.id))
    expect(reads).toHaveBeenCalledTimes(operation === 'read' ? 3 : 2)
    queue.configure({ ...runtime, devices: [] }, true, false)
    queue.configure(runtime, true, false)
    await until(queue)
    expect(queue.getSnapshot().pending).toEqual([])
  }
)

it('serializes replies per source without blocking the other source', async () => {
  const { queue, localRow } = dualQueue()
  await until(queue)
  let finish!: () => void
  vi.mocked(answerPendingRuntime).mockImplementationOnce(
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  const cloudReply = queue.reply(row, 'cloud')
  expect(queue.isBusy(row)).toBe(true)
  expect(queue.isBusy(localRow)).toBe(false)
  expect(await queue.reply(localRow, 'local')).toBe(true)
  expect(await queue.reply(row, 'duplicate')).toBe(false)
  finish()
  expect(await cloudReply).toBe(true)
  await until(queue)
  expect(queue.getSnapshot().history).toHaveLength(2)
})

it('defers offline cloud reads until the connection is ready', async () => {
  const { queue, runtime, inbox } = setup(undefined, ['mac'], false)
  await until(queue)
  expect(inbox).not.toHaveBeenCalled()
  expect(readPendingRuntime).not.toHaveBeenCalled()
  queue.configure({ ...runtime, cloudConnected: true }, true, false)
  await until(queue)
  expect(inbox).toHaveBeenCalledOnce()
  expect(queue.getSnapshot().pending).toEqual([row])
})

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
it.each(['revoked', 'offline'])(
  'discards an old device read after rapid recovery from %s without cancelling siblings',
  async mode => {
    const old = Promise.withResolvers<PendingEntry[]>()
    const started = Promise.withResolvers<AbortSignal>()
    const sibling = {
      ...row,
      id: 'other',
      conversation: { ...row.conversation!, address: { ...address, deviceId: 'other' } },
    }
    vi.mocked(readPendingRuntime).mockImplementation(async (_, id, signal) => {
      if (id === 'other') return [sibling]
      started.resolve(signal)
      return old.promise
    })
    const { queue, runtime, revoke } = setup(undefined, ['mac', 'other'])
    const signal = await started.promise
    const visible: string[] = []
    const off = queue.subscribe(() => {
      for (const item of queue.getSnapshot().pending) visible.push(item.title)
    })
    if (mode === 'revoked') revoke(['mac'])
    const devices =
      mode === 'revoked'
        ? runtime.devices.slice(1)
        : runtime.devices.map(d =>
            d.device_id === 'mac' ? { ...d, status: 'offline' as const } : d
          )
    queue.configure({ ...runtime, devices }, true, false)
    expect(signal.aborted).toBe(true)
    vi.mocked(readPendingRuntime).mockResolvedValue([{ ...row, title: 'new grant' }])
    queue.configure(runtime, true, false)
    old.resolve([{ ...row, title: 'old grant' }])
    await until(queue, state => state.pending.some(item => item.title === 'new grant'))
    off()
    expect(visible).not.toContain('old grant')
    expect(queue.find('other', false)).toBeDefined()
    expect(
      vi.mocked(readPendingRuntime).mock.calls.filter(([, id]) => id === 'other')
    ).toHaveLength(1)
  }
)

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

it.each(['reply', 'assign'])(
  'never republishes an older inbox after a successful %s',
  async action => {
    vi.mocked(readPendingRuntime).mockResolvedValue([])
    const { queue, inbox, list, thread } = setup()
    inbox.mockResolvedValue([request])
    list.mockResolvedValue({ items: [request] })
    thread.mockResolvedValue({
      client: { send: async () => ({ messageId: 'reply' }), executeTaskComment: async () => [] },
      release: vi.fn(),
    })
    await until(queue)
    const item = queue.getSnapshot().pending[0]!
    const old = Promise.withResolvers<unknown[]>()
    const started = Promise.withResolvers<void>()
    inbox.mockImplementationOnce(() => {
      started.resolve()
      return old.promise
    })
    const device = Promise.withResolvers<PendingEntry[]>()
    vi.mocked(readPendingRuntime).mockReturnValueOnce(device.promise)
    queue.refresh()
    await started.promise
    inbox.mockResolvedValue(action === 'reply' ? [{ ...request, status: 'answering' }] : [])
    expect(
      await (action === 'reply'
        ? queue.reply(item, 'yes')
        : queue.assign(item, { id: 8, name: 'Alex' }))
    ).toBe(true)
    const stale = () =>
      queue
        .getSnapshot()
        .pending.some(row => row.id === item.id && row.sharedRequest?.status === 'pending')
    let reappeared = stale()
    const off = queue.subscribe(() => {
      reappeared ||= stale()
    })
    const afterWrite = queue.getSnapshot()
    old.resolve([request])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(queue.getSnapshot()).toBe(afterWrite)
    device.resolve([])
    await until(queue, state => !state.loading && inbox.mock.calls.length >= 3)
    off()
    expect(reappeared).toBe(false)
    expect(queue.getSnapshot().pending).toHaveLength(action === 'reply' ? 1 : 0)
  }
)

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

it('publishes phone tasks independently and caches linked cloud questions under the backend account', async () => {
  const { queue, localRow, deviceId, list, runtime, close } = dualQueue()
  await until(queue)
  const linked: PendingEntry = {
    ...localRow,
    id: 'linked',
    conversation: { ...localRow.conversation!, address: { deviceId, taskId: 'linked-task' } },
    source: 'project',
    issue: { store: 'backend', projectId: 'project', issueId: 'issue' },
  }
  let finish!: () => void
  list.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = () => resolve({ items: [] })
      })
  )
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [{ ...localRow, title: 'New' }, linked] : [row]
  )
  queue.refresh()
  await until(
    queue,
    q =>
      q.pending.some(r => r.title === 'New') && q.pending.some(r => r.id === 'linked' && !!r.cached)
  )
  expect(queue.getSnapshot().loading).toBe(true)
  expect(queue.find(localRow.id, false)?.replyTarget).toBe('task')
  const before = queue.getSnapshot().pending
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce())
  expect(queue.getSnapshot().pending).toBe(before)
  vi.mocked(readPendingConversation).mockResolvedValue([{ ...localRow, title: 'Updated' }])
  runtime.pendingSignals.changed(localRow.conversation!.address, 'terminal')
  await until(queue, q => q.pending.some(r => r.title === 'Updated'))
  expect(list).toHaveBeenCalledOnce()
  finish()
  await until(queue)
  expect(queue.find('linked', false)?.replyTarget).toBe('task')
  queue.setDraft(linked, 'review')
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) => {
    if (id === deviceId) throw new Error('phone interrupted')
    return [row]
  })
  queue.refresh()
  await until(queue)
  expect(queue.find('linked', false)?.cached).toBe(true)
  expect(queue.getSnapshot().errors).toHaveLength(1)
  list.mockResolvedValue({ items: [] })
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [localRow, linked] : [row]
  )
  queue.retryFailed()
  await until(queue)
  expect(queue.getSnapshot().errors).toEqual([])
  expect(queue.getDraft(queue.find('linked', false)!)).toBe('review')
  queue.configure({ ...runtime, cloudConnected: false }, true, false)
  expect(queue.find('linked', false)?.cached).toBe(true)
  close()
  await vi.waitFor(() =>
    expect(
      [...files.entries()].some(
        ([path, data]) =>
          path.includes('backend/') && !path.includes('drafts') && data.includes('linked')
      )
    ).toBe(true)
  )
  expect(
    [...files.entries()].some(([path, data]) => path.includes('phone/') && data.includes('linked'))
  ).toBe(false)
})

it('keeps an unrelated task read failure without forcing another device scan', async () => {
  const failure = new Error('task offline')
  vi.mocked(readPendingRuntime).mockImplementation(async (_, __, ___, options) => {
    options?.onError?.(failure, { ...row.conversation!, address: { ...address, taskId: 'failed' } })
    return [row]
  })
  const { queue, runtime } = setup()
  await until(queue)
  vi.mocked(readPendingConversation).mockResolvedValue([{ ...row, title: 'Refreshed' }])
  runtime.pendingSignals.changed(address, 'terminal')
  await until(queue)
  expect(queue.find(row.id, false)?.title).toBe('Refreshed')
  expect(queue.getSnapshot().errors).toEqual([failure])
  expect(readPendingRuntime).toHaveBeenCalledOnce()
})

it('finishes a slow linked issue independently of another issue changing on the same phone', async () => {
  const { queue, runtime, localRow, deviceId, list, close } = dualQueue('linked-isolation')
  await until(queue)
  const issue = (id: string): PendingEntry => ({
    ...localRow,
    id,
    source: 'project',
    issue: { store: 'backend', projectId: 'p', issueId: id },
    conversation: { ...localRow.conversation!, address: { deviceId, taskId: id } },
  })
  const a = issue('a'),
    b = issue('b')
  let finish!: () => void
  list.mockImplementation(({ issueId }) =>
    issueId === 'a'
      ? new Promise(resolve => {
          finish = () => resolve({ items: [] })
        })
      : Promise.resolve({ items: [] })
  )
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [a, b] : [row]
  )
  queue.refresh()
  await until(queue, q => q.pending.some(r => r.id === 'b' && !r.cached))
  vi.mocked(readPendingConversation).mockResolvedValue([{ ...b, title: 'Changed' }])
  runtime.pendingSignals.changed(b.conversation!.address, 'terminal')
  await until(queue, q => q.pending.some(r => r.title === 'Changed' && !r.cached))
  expect(list.mock.calls.filter(([issue]) => issue.issueId === 'a')).toHaveLength(1)
  finish()
  await until(queue)
  expect(queue.find('a', false)?.replyTarget).toBe('task')
  vi.mocked(readPendingConversation).mockResolvedValue([a])
  runtime.pendingSignals.changed(a.conversation!.address, 'terminal')
  await until(queue, q => q.pending.some(r => r.id === 'a' && !!r.cached))
  vi.mocked(readPendingConversation).mockResolvedValue([])
  runtime.pendingSignals.changed(b.conversation!.address, 'terminal')
  await until(queue, q => !q.pending.some(r => r.id === 'b'))
  expect(queue.find('b', false)).toBeUndefined()
  expect(queue.find('a', false)?.cached).toBe(true)
  queue.configure({ ...runtime, cloudConnected: false }, true, false)
  finish()
  close()
  await vi.waitFor(() => {
    const file = files.get('test/pending-backend/linked-isolation.json')
    expect(file).toBeDefined()
    const ids = JSON.parse(file!).cache.map((r: PendingEntry) => r.id)
    expect(ids).toContain('a')
    expect(ids).not.toContain('b')
  })
})

it('keeps other phone-linked questions when a task changes or is removed while offline', async () => {
  const { queue, runtime, localRow, deviceId, list, close } = dualQueue('offline-deltas')
  await until(queue)
  const issue = (id: string): PendingEntry => ({
    ...localRow,
    id,
    source: 'project',
    issue: { store: 'backend', projectId: 'p', issueId: id },
    conversation: { ...localRow.conversation!, address: { deviceId, taskId: id } },
  })
  const first = issue('one'),
    second = issue('two')
  list.mockResolvedValue({ items: [] })
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? [first, second] : [row]
  )
  queue.refresh()
  await until(queue)
  const history = queue.getSnapshot().history
  queue.configure({ ...runtime, cloudConnected: false }, true, false)
  vi.mocked(readPendingConversation).mockResolvedValue([{ ...second, title: 'updated' }])
  runtime.pendingSignals.changed(second.conversation!.address, 'terminal')
  await until(queue)
  expect(queue.find('one', false)?.cached).toBe(true)
  expect(queue.find('two', false)).toMatchObject({ cached: true, title: 'updated' })
  vi.mocked(readPendingConversation).mockResolvedValue([])
  runtime.pendingSignals.changed(second.conversation!.address, 'terminal')
  await until(queue)
  expect(queue.find('two', false)).toBeUndefined()
  expect(queue.find('one', false)?.cached).toBe(true)
  expect(queue.getSnapshot().history).toBe(history)
  expect(list).toHaveBeenCalledTimes(2)
  const phoneReads = () =>
    vi.mocked(readPendingRuntime).mock.calls.filter(([, id]) => id === deviceId).length
  const before = phoneReads()
  queue.configure(runtime, false, false)
  expect(list).toHaveBeenCalledTimes(2)
  queue.configure(runtime, true, false)
  await until(queue)
  expect(phoneReads()).toBe(before)
  expect(list).toHaveBeenCalledTimes(3)
  expect(queue.find('one', false)?.replyTarget).toBe('task')
  expect(queue.find('two', false)).toBeUndefined()
  close()
  await vi.waitFor(() => {
    const data = files.get('test/pending-backend/offline-deltas.json')
    expect(data).toBeDefined()
    const ids = JSON.parse(data!).cache.map((r: PendingEntry) => r.id)
    expect(ids).toContain('one')
    expect(ids).not.toContain('two')
  })
})

it('clears the last linked question and its cache before reconnect', async () => {
  const { queue, runtime, localRow, deviceId, list, close } = dualQueue('last-linked')
  try {
    await until(queue)
    const linked: PendingEntry = {
      ...localRow,
      id: 'last',
      source: 'project',
      issue: { store: 'backend', projectId: 'p', issueId: 'last' },
      conversation: { ...localRow.conversation!, address: { deviceId, taskId: 'last' } },
    }
    list.mockResolvedValue({ items: [] })
    vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
      id === deviceId ? [localRow, linked] : [row]
    )
    queue.refresh()
    await until(queue)
    expect(queue.find('last', false)?.replyTarget).toBe('task')
    queue.configure({ ...runtime, cloudConnected: false }, true, false)
    vi.mocked(readPendingConversation).mockResolvedValue([])
    runtime.pendingSignals.changed(linked.conversation!.address, 'terminal')
    await until(queue)
    expect(queue.find('last', false)).toBeUndefined()
    queue.configure(runtime, true, false)
    await until(queue)
    await queue.save()
    const cache: PendingEntry[] = JSON.parse(
      files.get('test/pending-backend/last-linked.json')!
    ).cache
    expect(cache.some(item => item.id === 'last')).toBe(false)
    expect(queue.find(localRow.id, false)).toBeDefined()
    expect(list).toHaveBeenCalledOnce()
  } finally {
    close()
  }
})

it('persists the first verified linked question when disconnect cancels the rest', async () => {
  const { queue, runtime, localRow, deviceId, list, close } = dualQueue('partial-linked')
  await until(queue)
  const questions = ['slow', 'verified'].map((id): PendingEntry => ({
    ...localRow,
    id,
    source: 'project',
    issue: { store: 'backend', projectId: 'p', issueId: id },
    conversation: { ...localRow.conversation!, address: { deviceId, taskId: id } },
  }))
  list.mockImplementation(({ issueId }, signal: AbortSignal) =>
    issueId === 'verified'
      ? Promise.resolve({ items: [] })
      : new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('offline')), { once: true })
        )
  )
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId ? questions : [row]
  )
  queue.refresh()
  await until(queue, q => q.pending.some(r => r.id === 'verified' && !r.cached))
  expect(queue.getSnapshot().loading).toBe(true)
  queue.configure({ ...runtime, cloudConnected: false }, true, false)
  close()
  await vi.waitFor(() => {
    const data = files.get('test/pending-backend/partial-linked.json')
    expect(data).toBeDefined()
    expect(JSON.parse(data!).cache.map((r: PendingEntry) => r.id)).toContain('verified')
  })
})

it('publishes retained drafts immediately after the last device finishes discovery', async () => {
  const { queue, deviceId, localRow } = dualQueue()
  await until(queue)
  queue.setDraft(row, 'still needed')
  let finish!: () => void
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id) =>
    id === deviceId
      ? new Promise(resolve => {
          finish = () => resolve([localRow])
        })
      : []
  )
  queue.refresh()
  await until(queue, q => q.loading && !q.pending.some(r => r.id === row.id))
  expect(queue.find(row.id, true)).toBeUndefined()
  finish()
  await until(queue)
  expect(queue.getDraft(queue.find(row.id, true)!)).toBe('still needed')
})

it('retries failed phone tasks and cloud issues without interrupting a slow sibling', async () => {
  const { queue, deviceId, localRow, list } = dualQueue()
  await until(queue)
  const questions = ['slow', 'failed'].map((id): PendingEntry => ({
    ...localRow,
    id,
    source: 'project',
    issue: { store: 'backend', projectId: 'p', issueId: id },
    conversation: { ...localRow.conversation!, address: { deviceId, taskId: id } },
  }))
  let finish!: () => void
  let offline = true
  list.mockImplementation(({ issueId }) =>
    issueId === 'slow'
      ? new Promise(resolve => {
          finish = () => resolve({ items: [] })
        })
      : offline
        ? Promise.reject(new Error('retry me'))
        : Promise.resolve({ items: [] })
  )
  vi.mocked(readPendingRuntime).mockImplementation(async (_, id, _signal, options) => {
    if (id !== deviceId) return [row]
    options?.onError?.(new Error('phone task failed'), localRow.conversation!)
    return [...questions, { ...localRow, cached: true, replyTarget: undefined }]
  })
  vi.mocked(readPendingConversation).mockResolvedValue([localRow])
  queue.refresh()
  await until(queue, q => q.errors.length === 2)
  const before = vi.mocked(readPendingRuntime).mock.calls.length
  offline = false
  queue.retryFailed()
  await until(queue, q => q.pending.some(item => item.id === 'failed' && !item.cached))
  expect(queue.getSnapshot().errors).toEqual([])
  expect(readPendingRuntime).toHaveBeenCalledTimes(before)
  expect(queue.find(localRow.id, false)?.replyTarget).toBe('task')
  expect(list.mock.calls.filter(([issue]) => issue.issueId === 'slow')).toHaveLength(1)
  finish()
  await until(queue)
  expect(queue.find('slow', false)?.replyTarget).toBe('task')
})

it('preserves hidden remote caches across an offline phone launch and removes revoked devices', async () => {
  const scope = 'offline-start'
  const first = setup(scope)
  await until(first.queue)
  await first.queue.save()
  first.close()
  const deviceId = 'mobile-local:phone'
  const phone = {
    accountScope: 'offline-phone',
    status: { state: 'running' },
    ownsDevice: (id: string) => id === deviceId,
  } as unknown as NonNullable<Parameters<typeof setup>[3]>
  const linked: PendingEntry = {
    ...row,
    id: 'phone-linked',
    source: 'project',
    issue: { store: 'backend', projectId: 'p', issueId: 'i' },
    conversation: { ...row.conversation!, address: { deviceId, taskId: 'linked' } },
  }
  vi.mocked(readPendingRuntime).mockResolvedValue([linked])
  const { queue, runtime, revoke } = setup(scope, [deviceId], false, phone)
  await until(queue)
  expect(queue.find(row.id, false)).toBeUndefined()
  expect(queue.find(linked.id, false)?.cached).toBe(true)
  const cacheIds = () =>
    JSON.parse(files.get('test/pending-backend/offline-start.json')!).cache.map(
      (r: PendingEntry) => r.id
    )
  await queue.save()
  expect(cacheIds().sort()).toEqual([row.id, linked.id].sort())
  const mac = { ...runtime.devices[0]!, device_id: 'mac', status: 'offline' as const }
  queue.configure(
    { ...runtime, cloudConnected: true, devices: [...runtime.devices, mac] },
    true,
    false
  )
  expect(queue.find(row.id, false)?.cached).toBe(true)
  revoke(['mac'])
  await until(queue)
  await queue.save()
  expect(queue.find(row.id, false)).toBeUndefined()
  expect(cacheIds()).toEqual([linked.id])
})

it('applies a revocation received before the device archive has loaded', async () => {
  const scope = 'cold-revoke'
  const first = setup(scope)
  await until(first.queue)
  await first.queue.save()
  first.close()
  const path = 'test/pending-backend/cold-revoke.json'
  expect(JSON.parse(files.get(path)!).cache).toHaveLength(1)
  const { queue, revoke } = setup(scope, [])
  revoke(['mac'])
  await until(queue)
  await queue.save()
  expect(JSON.parse(files.get(path)!).cache).toEqual([])
})

it.each([false, true])(
  'reconciles a late backend archive after a phone read (failed=%s)',
  async failed => {
    const scope = 'late-archive'
    const path = 'test/pending-backend/late-archive.json'
    const deviceId = 'mobile-local:phone'
    const phone = {
      accountScope: 'empty-phone',
      status: { state: 'running' },
      ownsDevice: (id: string) => id === deviceId,
    } as unknown as NonNullable<Parameters<typeof setup>[3]>
    const linked: PendingEntry = {
      ...row,
      id: 'linked',
      issue: { store: 'backend', projectId: 'p', issueId: 'i' },
      conversation: { ...row.conversation!, address: { deviceId, taskId: 'linked' } },
    }
    vi.mocked(readPendingRuntime).mockResolvedValueOnce([linked])
    const first = setup(scope, [deviceId], false, phone)
    await until(first.queue)
    await first.queue.save()
    first.close()
    expect(JSON.parse(files.get(path)!).cache).toHaveLength(1)
    const gate = Promise.withResolvers<void>()
    readFile.mockImplementation(async file => {
      if (file === path) await gate.promise
      return files.get(file)
    })
    const item = linked.conversation!
    const placeholder = interactionId(item.address, 'unavailable')
    const other = {
      ...row,
      id: 'other',
      conversation: { ...item, address: { deviceId, taskId: 'other' } },
    }
    vi.mocked(readPendingRuntime).mockImplementationOnce(async (_, _id, _signal, options) => {
      if (!failed) return []
      options?.onError?.(new Error('Transcript unavailable'), item)
      return [
        other,
        { ...row, id: placeholder, conversation: item, cached: true, replyTarget: undefined },
      ]
    })
    const { queue, runtime } = setup(scope, [deviceId], false, phone)
    await until(queue)
    const ids = () => queue.getSnapshot().pending.map(entry => entry.id)
    expect(ids()).toEqual(failed ? [other.id, placeholder] : [])
    const otherRead = Promise.withResolvers<PendingEntry[]>()
    if (failed) {
      const started = Promise.withResolvers<void>()
      vi.mocked(readPendingConversation).mockImplementationOnce(() => {
        started.resolve()
        return otherRead.promise
      })
      runtime.pendingSignals.changed(other.conversation.address, 'terminal')
      await started.promise
    }
    const published = new Promise<void>(resolve => {
      const off = queue.subscribe(() => {
        off()
        resolve()
      })
    })
    gate.resolve()
    await published
    otherRead.resolve([])
    await until(queue)
    await queue.save()
    const expected = failed ? [linked.id] : []
    expect(ids()).toEqual(expected)
    expect(JSON.parse(files.get(path)!).cache.map((entry: PendingEntry) => entry.id)).toEqual(
      expected
    )
    if (failed) {
      expect(queue.find(linked.id, false)?.cached).toBe(true)
      vi.mocked(readPendingConversation).mockResolvedValueOnce([])
      queue.retryFailed()
      await until(queue)
      expect(ids()).toEqual([])
    }
  }
)
