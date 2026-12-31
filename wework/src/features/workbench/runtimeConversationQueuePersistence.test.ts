import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { Attachment, RuntimeTaskAddress } from '@/types/api'
import type { RuntimeConversationTurn, RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  archiveRuntimeConversation,
  cacheRuntimeConversationQueuedMessages,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
  runtimeConversationKey,
  syncRuntimeConversationDeviceAliases,
} from './runtimeConversationCache'
import {
  cacheRuntimeConversationTurns,
  restoreRuntimeConversationQueues,
} from './runtimeConversationCacheStore'
import {
  getRuntimeConversationQueueController,
  resetRuntimeConversationQueueControllersForTests,
} from './runtimeConversationQueueController'
import { createPreparingAttachment, localRuntimeAttachments } from '@/lib/runtime-attachments'
import { idleStore } from './runtimeQueueTestFixtures'

const windowLabel = vi.hoisted(() => ({ current: 'main' }))
vi.mock('@/lib/runtime-environment', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/runtime-environment')>()),
  isElectronRuntime: vi.fn(() => true),
  getDesktopWindowLabel: () => windowLabel.current,
}))

const task: RuntimeTaskAddress = { deviceId: 'device', taskId: 'task' }
const storageKey = `wework.queuedFollowUps.v1:main:${encodeURIComponent(runtimeConversationKey(task))}`

function message(
  id: string,
  update: Partial<RuntimePaneQueuedMessage> = {}
): RuntimePaneQueuedMessage {
  return {
    id,
    content: `Message ${id}`,
    status: 'queued',
    createdAt: '2026-12-29T00:00:00Z',
    ...update,
  }
}

function attachment(update: Partial<Attachment> = {}): Attachment {
  return {
    id: -1,
    filename: 'notes.txt',
    file_size: 3,
    mime_type: 'text/plain',
    status: 'ready',
    file_extension: '.txt',
    created_at: '2026-12-29T00:00:00Z',
    local_path: 'C:/notes.txt',
    ...update,
  }
}

function sentTurn(clientUserMessageId: string): RuntimeConversationTurn {
  return { id: 'turn-1', clientUserMessageId, status: 'done', items: [] }
}

/** Memory is gone after a reload; only the stored queue survives. */
function reload(): void {
  resetRuntimeConversationQueueControllersForTests()
  clearRuntimeConversationCacheForTests()
  restoreRuntimeConversationQueues()
}

function queued() {
  return getRuntimeConversationQueuedMessages(task)
}

beforeEach(() => {
  localStorage.clear()
  windowLabel.current = 'main'
  vi.mocked(isElectronRuntime).mockReturnValue(true)
  clearRuntimeConversationCacheForTests()
})

afterEach(() => {
  resetRuntimeConversationQueueControllersForTests()
  clearRuntimeConversationCacheForTests()
  localStorage.clear()
})

describe('queued follow-up persistence', () => {
  test('restores unsent messages in order and waits for the user', async () => {
    cacheRuntimeConversationQueuedMessages(task, [
      message('a', { attachments: [attachment()] }),
      message('b'),
    ])
    reload()

    expect(queued().map(item => [item.id, item.status])).toEqual([
      ['a', 'queued'],
      ['b', 'queued'],
    ])
    expect(queued()[0].attachments?.[0].local_path).toBe('C:/notes.txt')
    expect(getRuntimeConversationQueuePaused(task)).toBe(true)

    const send = vi.fn(async () => true)
    const detach = getRuntimeConversationQueueController(task).attach({
      lifecycleStore: idleStore(task),
      sendRuntimePaneMessage: send,
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(send).not.toHaveBeenCalled()
    detach()
  })

  test('never resends a message that was in flight by itself', () => {
    cacheRuntimeConversationQueuedMessages(task, [
      message('a', { status: 'sending', deliveryMode: 'message', awaitingTurnStart: true }),
    ])
    reload()
    expect(queued()).toMatchObject([{ id: 'a', status: 'failed' }])
    expect(queued()[0].restoreIssue).toBe('unconfirmed')
  })

  test.each(['queued', 'sending'] as const)(
    'drops a restored %s message once the transcript shows it was sent',
    status => {
      cacheRuntimeConversationQueuedMessages(task, [message('a', { status })])
      reload()
      cacheRuntimeConversationTurns(runtimeConversationKey(task), [sentTurn('a')])
      expect(queued()).toEqual([])
      expect(getRuntimeConversationQueuePaused(task)).toBe(false)
      expect(localStorage.getItem(storageKey)).toBeNull()
    }
  )

  test('only confirms restored messages in the conversation that received the turn', () => {
    const other = { ...task, taskId: 'other' }
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    cacheRuntimeConversationQueuedMessages(other, [message('a')])
    reload()
    cacheRuntimeConversationTurns(runtimeConversationKey(task), [sentTurn('a')])
    expect(queued()).toEqual([])
    expect(getRuntimeConversationQueuedMessages(other)).toHaveLength(1)
    cacheRuntimeConversationTurns(runtimeConversationKey(other), [sentTurn('a')])
    expect(getRuntimeConversationQueuedMessages(other)).toEqual([])
    expect(getRuntimeConversationQueuePaused(other)).toBe(false)
  })

  test('keeps the other messages paused when one was already sent', () => {
    cacheRuntimeConversationQueuedMessages(task, [
      message('a', { status: 'sending' }),
      message('b'),
    ])
    reload()
    cacheRuntimeConversationTurns(runtimeConversationKey(task), [sentTurn('a')])
    expect(queued().map(item => item.id)).toEqual(['b'])
    expect(getRuntimeConversationQueuePaused(task)).toBe(true)
  })

  test('explains an attachment that never finished uploading', () => {
    cacheRuntimeConversationQueuedMessages(task, [
      message('a', { attachments: [attachment({ status: 'uploading' })] }),
    ])
    reload()
    expect(queued()).toMatchObject([{ id: 'a', status: 'failed' }])
    expect(queued()[0].restoreIssue).toBe('attachment_missing')
  })

  test('saves an upload that finished while its message was queued', async () => {
    let finish!: (result: Attachment) => void
    const upload = createPreparingAttachment(
      new File(['abc'], 'notes.txt'),
      new Promise(resolve => (finish = resolve))
    )
    // The composer queues a copy, which the upload does not update.
    const alias = { ...task, deviceId: 'socket-device' }
    cacheRuntimeConversationQueuedMessages(alias, [
      message('a', { attachments: localRuntimeAttachments([upload]) }),
    ])
    // The device list can resolve the socket alias before the transfer finishes.
    syncRuntimeConversationDeviceAliases([
      {
        id: 1,
        device_id: task.deviceId,
        name: 'Local',
        device_type: 'local',
        status: 'online',
        is_default: true,
        bind_shell: 'claudecode',
        socket_device_id: alias.deviceId,
        app_device_id: task.deviceId,
      },
    ])
    expect(localStorage.getItem(storageKey)).toContain('uploading')
    finish(attachment({ local_preview_url: 'blob:preview' }))
    await vi.waitFor(() => expect(localStorage.getItem(storageKey)).not.toContain('uploading'))
    reload()
    expect(queued()[0]).toMatchObject({ status: 'queued' })
    expect(queued()[0].attachments?.[0]).toMatchObject({ local_path: 'C:/notes.txt' })
    expect(localStorage.getItem(storageKey)).not.toContain('blob:')
  })

  test('leaves executor-owned messages to the executor', () => {
    cacheRuntimeConversationQueuedMessages(task, [message('a', { runtimeQueued: true })])
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  test('forgets sent, removed and archived messages', () => {
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    cacheRuntimeConversationQueuedMessages(task, [])
    expect(localStorage.getItem(storageKey)).toBeNull()

    cacheRuntimeConversationQueuedMessages(task, [message('b')])
    archiveRuntimeConversation(task)
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  test('does not restore the queue of another window', () => {
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    windowLabel.current = 'popout-window'
    reload()
    expect(queued()).toEqual([])
  })

  test('ignores damaged storage', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    localStorage.setItem(storageKey, '{broken')
    reload()
    expect(queued()).toEqual([])
    localStorage.setItem(storageKey, JSON.stringify([null, { id: 1 }, message('a')]))
    reload()
    expect(queued().map(item => item.id)).toEqual(['a'])
    warn.mockRestore()
  })

  test('keeps the text of a message whose attachment entry is damaged', () => {
    const other: RuntimeTaskAddress = { deviceId: 'device', taskId: 'other' }
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    cacheRuntimeConversationQueuedMessages(other, [message('b')])
    localStorage.setItem(
      storageKey,
      JSON.stringify([{ ...message('a'), attachments: [null, attachment()] }])
    )
    reload()
    expect(queued()).toMatchObject([{ id: 'a', status: 'failed', content: 'Message a' }])
    expect(queued()[0].restoreIssue).toBe('attachment_missing')
    expect(queued()[0].attachments).toHaveLength(1)
    expect(getRuntimeConversationQueuedMessages(other).map(item => item.id)).toEqual(['b'])
  })

  test('writes only the conversation whose queue changed', () => {
    const other: RuntimeTaskAddress = { deviceId: 'device', taskId: 'other' }
    cacheRuntimeConversationQueuedMessages(other, [message('b')])
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    expect(setItem.mock.calls.map(([key]) => key)).toEqual([storageKey])
    setItem.mockRestore()
  })

  test('stays out of the browser version, where tabs share storage', () => {
    vi.mocked(isElectronRuntime).mockReturnValue(false)
    cacheRuntimeConversationQueuedMessages(task, [message('a')])
    expect(localStorage.length).toBe(0)
  })
})
