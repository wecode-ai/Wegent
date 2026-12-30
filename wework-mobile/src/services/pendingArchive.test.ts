import { afterEach, expect, it, vi } from 'vitest'
import type { PendingEntry } from '@/domain/pendingWork'
import { PendingArchive, draftRecipient, reminderKey } from './pendingArchive'

const storage = vi.hoisted(() => {
  const files = new Map<string, string>()
  const write = vi.fn(async (path: string, contents: string) => {
    files.set(path, contents)
  })
  return { files, write }
})

vi.mock('expo-crypto', async () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_: string, value: string) => value,
  randomUUID: (await import('node:crypto')).randomUUID,
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'test/',
  getInfoAsync: async (path: string) => ({ exists: storage.files.has(path) }),
  readAsStringAsync: async (path: string) => storage.files.get(path),
  writeAsStringAsync: storage.write,
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    storage.files.set(to, storage.files.get(from)!)
    storage.files.delete(from)
  },
}))

afterEach(() => {
  storage.files.clear()
  storage.write.mockClear()
  vi.useRealTimers()
})

const row: PendingEntry = {
  id: 'same-runtime-item',
  source: 'stand_in',
  title: 'Review',
  question: 'Proceed?',
  timestamp: 1,
  issue: { store: 'backend', projectId: '22', issueId: 'issue' },
  standInOwner: { userId: 7, roleId: 'reviewer' },
  replyTarget: 'owner',
  conversation: {
    address: { deviceId: 'mac', taskId: 'review' },
    sourceWorkspacePath: '/work',
    title: 'Review',
    deviceName: 'Mac',
    projectName: 'Design',
    updatedAt: 1,
    running: false,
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
      questions: [{ id: 'review', question: 'Proceed?' }],
    },
  },
}

async function load(scope = 'backend/7') {
  const archive = new PendingArchive(scope, vi.fn())
  await archive.load()
  return archive
}

it('keeps owner text recoverable without moving it into a public thread or another assignment', async () => {
  const archive = await load()
  const thread: PendingEntry = {
    ...row,
    source: 'project',
    replyTarget: 'shared',
    standInOwner: undefined,
    issue: { ...row.issue!, rootCommentId: 'root' },
    sharedRequest: {
      id: 'request',
      issue_id: 'issue',
      project_id: '22',
      root_comment_id: 'root',
      runtime_device_id: 'mac',
      runtime_task_id: 'review',
      item_id: 'item',
      question: 'Proceed?',
      recipient_user_id: 7,
      recipient_name: 'Reviewer',
      blocks_progress: true,
      status: 'pending',
      version: 1,
      created_at: 'initial',
      updated_at: 'initial',
    },
  }
  archive.draft(row, 'private')
  await archive.flush()
  const restored = await load()
  expect((await load('backend/8')).getDraft(row)).toBe('')
  expect(restored.getDraft(row)).toBe('private')
  expect(restored.getDraft({ ...row, standInOwner: { userId: 7, roleId: 'other' } })).toBe('')
  expect(reminderKey(thread)).toBe(reminderKey(row))
  expect(restored.getDraft(thread)).toBe('')
  restored.reconcile(thread)
  restored.draft(thread, 'public')
  expect(
    restored.getDraft({ ...thread, issue: { ...thread.issue!, rootCommentId: 'other' } })
  ).toBe('')
  const reassigned = {
    ...thread,
    sharedRequest: { ...thread.sharedRequest!, waiting_since: 'next' },
  }
  expect(draftRecipient(reassigned)).not.toBe(draftRecipient(thread))
  expect(restored.getDraft(reassigned)).toBe('')
  await restored.flush()
  const after = await load()
  const retained = [...after.drafts.values()].find(item => item.row.answeredAt != null)!.row
  expect(after.getDraft(retained)).toBe('private')
  expect(after.handled.size).toBe(0)
  after.draft(retained, '')
  expect(after.getDraft(thread)).toBe('public')
  await after.flush()
  expect((await load()).drafts.size).toBe(1)
})

it('preserves the dismissal key offline and persists neither grants nor form values', async () => {
  const archive = await load()
  const native: PendingEntry = {
    ...row,
    question: 'token from command',
    replyTarget: 'native',
    block: {
      ...row.block!,
      renderPayload: {
        ...row.block!.renderPayload,
        interactionKind: 'approval',
        command: 'token from command',
      },
    },
  }
  archive.updateCache([native])
  await archive.flush()
  const cached = (await load()).cache[0]!
  expect(cached.cached).toBe(true)
  expect(reminderKey(cached)).toBe(reminderKey(native))
  expect(cached.block).toBeUndefined()
  expect(cached.replyTarget).toBeUndefined()
  archive.archive([{ ...native, answer: 'allow_once' }])
  const form = {
    ...native,
    id: 'form',
    question: 'tool secret',
    answer: 'form value',
    block: { ...row.block!, renderPayload: { interactionKind: 'mcp_form' } },
  }
  archive.draft(form, 'unsent secret')
  archive.archive([form])
  await archive.flush()
  expect([...storage.files.values()].join('')).not.toMatch(
    /token from command|allow_once|tool secret|form value|unsent secret/
  )
  expect((await load()).handled.has(reminderKey(row))).toBe(true)
})

it('prunes only markers outside the live, history and retained draft sets', async () => {
  const archive = await load()
  archive.draft(row, 'unsent')
  archive.archive([row], true)
  const items = Array.from({ length: 102 }, (_, i) => ({
    id: String(i),
    source: 'task' as const,
    title: 'Task',
    question: 'Q',
    timestamp: i,
    answeredAt: Date.now() + i + 1,
  }))
  archive.archive(items, true)
  archive.prune(new Set(['0']))
  await archive.flush()
  const restored = await load()
  expect(restored.history).toHaveLength(100)
  expect(restored.handled.has('0')).toBe(true)
  expect(restored.handled.has('1')).toBe(false)
  expect(restored.handled.has('2')).toBe(true)
  expect(restored.handled.has(reminderKey(row))).toBe(true)
})

it('keeps a departed question readable without treating it as handled or losing the draft on reconnect', async () => {
  const archive = await load()
  archive.draft(row, 'in progress')
  archive.prune(new Set([reminderKey(row)]))
  expect(archive.drafts.get(row.id)?.row.answeredAt).toBeUndefined()
  archive.prune(new Set())
  await archive.flush()
  const restored = await load()
  const retained = restored.drafts.get(row.id)!.row
  expect(retained.retainedDraft).toBe(true)
  expect(restored.getDraft(retained)).toBe('in progress')
  expect(restored.handled.size).toBe(0)
  expect(restored.getDraft({ ...row, cached: true })).toBe('')
  expect(restored.getDraft(row)).toBe('in progress')
  restored.draft(retained, '')
  await restored.flush()
  expect((await load()).drafts.size).toBe(0)
})

it('trails typing and merges in-flight saves into a single latest snapshot', async () => {
  vi.useFakeTimers()
  const archive = await load()
  archive.updateCache([{ ...row, title: 'large list snapshot' }])
  await archive.flush()
  storage.write.mockClear()
  let finish!: () => void
  storage.write.mockImplementationOnce(
    (path, text) =>
      new Promise<void>(resolve => {
        storage.files.set(path, text)
        finish = resolve
      })
  )
  archive.draft(row, 'a')
  await vi.advanceTimersByTimeAsync(200)
  archive.draft(row, 'ab')
  await vi.advanceTimersByTimeAsync(200)
  expect(storage.write).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(150)
  expect(storage.write).toHaveBeenCalledTimes(1)
  archive.draft(row, 'abc')
  const first = archive.flush()
  archive.draft(row, 'abcd')
  const second = archive.flush()
  finish()
  await Promise.all([first, second])
  expect(storage.write).toHaveBeenCalledTimes(2)
  for (const [, contents] of storage.write.mock.calls)
    expect(contents).not.toContain('large list snapshot')
  const restored = await load()
  expect(restored.cache[0]?.title).toBe('large list snapshot')
  expect(restored.getDraft(row)).toBe('abcd')
})
