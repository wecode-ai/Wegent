import { act, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import {
  setComponentRenderDiagnosticPhase,
  startComponentRenderDiagnosticCapture,
  stopComponentRenderDiagnosticCapture,
} from '@wegent/collaboration/conversation/conversationDiagnostics'
import type { LiveTranscript } from '@/components/chat/useConversationSnapshot'
import { ScrollableMessageArea } from '@/components/chat/ScrollableMessageArea'
import { getPlatform } from '@/lib/platform'
import {
  applyRuntimeConversationAction,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationSnapshot,
  getRuntimeConversationTurns,
  subscribeRuntimeConversation,
} from './runtimeConversationCache'

afterEach(() => {
  clearRuntimeConversationCacheForTests()
  vi.useRealTimers()
})

test('shows a pending append immediately when find takes over or the turn settles', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
  onTestFinished(() => vi.unstubAllGlobals())
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  })
  const address = { deviceId: 'device', taskId: 'task' }
  const subtaskId = 'turn'
  applyRuntimeConversationAction(address, {
    type: 'assistant_started',
    taskId: address.taskId,
    subtaskId,
  })
  // A pane exposes the last published snapshot, not unpublished executor deltas.
  let displayed = getRuntimeConversationSnapshot(address)
  const transcript: LiveTranscript = {
    readDisplaySnapshot(atDeadline) {
      if (atDeadline) displayed = getRuntimeConversationSnapshot(address)
      return displayed
    },
    subscribe: listener =>
      subscribeRuntimeConversation(address, (_, coalesced) => {
        displayed = getRuntimeConversationSnapshot(address)
        listener(coalesced)
      }),
  }
  const append = (content: string) =>
    act(() => {
      applyRuntimeConversationAction(address, {
        type: 'assistant_chunk',
        subtaskId,
        itemId: 'reply',
        content,
      })
      vi.advanceTimersByTime(100)
    })
  const list = render(
    createElement(ScrollableMessageArea, {
      conversationKey: 'task',
      messages: [],
      searchActive: true,
      transcript,
    })
  )
  onTestFinished(() => list.unmount())
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  startComponentRenderDiagnosticCapture()
  setComponentRenderDiagnosticPhase('single-task-start')
  append('First')
  setComponentRenderDiagnosticPhase('single-task-end')
  const initial = stopComponentRenderDiagnosticCapture()
  expect(initial?.phases[0].components['assistant-row'].renderCount).toBeGreaterThan(0)
  expect(initial?.phases[0].components['reply-markdown'].renderCount).toBeGreaterThan(0)
  const paragraph = list.getByText('First')
  append(' second')
  append(' third')
  expect(paragraph.textContent).toBe('First')
  expect(transcript.readDisplaySnapshot().messages.at(-1)?.content).toBe('First second third')
  await advance(25)
  expect(paragraph.textContent).toBe('First second third')
  // The navigation preview stops changing while the same answer is still growing.
  const continuation = ' continued'.repeat(10)
  const longReply = 'First second third' + continuation
  append(continuation)
  await advance(125)
  expect(paragraph.textContent).toBe(longReply)
  startComponentRenderDiagnosticCapture()
  setComponentRenderDiagnosticPhase('single-task-start')
  append(' after')
  append(' the')
  // A newer append is readable before its notification. Do not buffer it twice.
  append(' preview')
  expect(paragraph.textContent).toBe(longReply + ' after the preview')
  setComponentRenderDiagnosticPhase('single-task-end')
  const capture = stopComponentRenderDiagnosticCapture()
  // The buffered Markdown leaf owns plain appends after the initial render.
  expect(capture?.phases[0].components['assistant-row'].renderCount).toBe(0)
  expect(capture?.phases[0].components['reply-markdown'].renderCount).toBe(0)
  expect(capture?.phases[0].components['assistant-message'].renderCount).toBe(0)
  expect(capture?.phases[0].components['message-list'].renderCount).toBe(0)
  append(' before files')
  expect(paragraph.textContent).toBe(longReply + ' after the preview')
  act(() =>
    applyRuntimeConversationAction(address, {
      type: 'file_changes_updated',
      subtaskId,
      fileChanges: {
        version: 1,
        status: 'active',
        artifact_id: 'artifact',
        device_id: address.deviceId,
        workspace_path: '/workspace',
        file_count: 0,
        additions: 0,
        deletions: 0,
        files: [],
      },
    })
  )
  expect(paragraph.textContent).toBe(longReply + ' after the preview before files')
  for (const word of [' one', ' two']) {
    append(word)
    await advance(120)
    expect(paragraph.textContent?.endsWith(word)).toBe(false)
    fireEvent.keyDown(window, {
      key: 'f',
      ...(getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }),
    })
    expect(list.getByTestId('conversation-find-input')).toBeInTheDocument()
    expect(paragraph.textContent?.endsWith(word)).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(paragraph.textContent?.endsWith(word)).toBe(true)
    fireEvent.keyDown(window, {
      key: 'f',
      ...(getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }),
    })
    append(' more')
    expect(paragraph.textContent?.endsWith(word)).toBe(true)
    await advance(150)
    expect(paragraph.textContent?.endsWith(' more')).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(list.queryByTestId('conversation-find-input')).toBeNull()
  }
  append(' final')
  act(() => applyRuntimeConversationAction(address, { type: 'assistant_done', subtaskId }))
  const completed = longReply + ' after the preview before files one more two more final'
  expect(paragraph.textContent).toBe(completed)
  await advance(250)
  expect(list.getByText(completed)).toBe(paragraph)
})

test('coalesces native block bursts while preserving bounded item order and terminal state', () => {
  const address = { deviceId: 'device-1', taskId: 'task-1', workspacePath: '/workspace/one' }
  vi.useFakeTimers()
  applyRuntimeConversationAction(address, {
    type: 'assistant_started',
    taskId: address.taskId,
    subtaskId: 'burst-turn',
  })
  const notifications: Array<string | undefined> = []
  const unsubscribe = subscribeRuntimeConversation(address, action => {
    notifications.push(action?.type)
  })
  const replies: string[] = []
  const thinking: string[] = []
  for (let index = 0; index < 520; index += 1) {
    const id = `progress-${index}`
    const isReply = index % 2 === 0
    if (isReply) replies.push(id)
    else thinking.push(id)
    // A native burst spans multiple paint frames; it must not render on each one.
    if (index > 0 && index % 100 === 0) vi.advanceTimersByTime(16)
    applyRuntimeConversationAction(address, {
      type: 'block_created',
      subtaskId: 'burst-turn',
      block: {
        id,
        subtaskId: 'burst-turn',
        type: isReply ? 'text' : 'thinking',
        content: `progress ${index}`,
        status: 'streaming',
        createdAt: index,
      },
    })
    applyRuntimeConversationAction(address, {
      type: 'block_updated',
      subtaskId: 'burst-turn',
      blockId: id,
      updates: { status: 'done' },
    })
  }
  expect(notifications).toEqual([])
  // Only process output is capped. Preserve the original interleaving of retained items.
  const retained = getRuntimeConversationTurns(address)[0].items.map(item => item.id)
  const expected = new Set([...replies, ...thinking.slice(-256)])
  expect(retained).toEqual(
    Array.from({ length: 520 }, (_, index) => `progress-${index}`).filter(id => expected.has(id))
  )
  vi.advanceTimersByTime(19)
  expect(notifications).toEqual([])
  vi.advanceTimersByTime(1)
  expect(notifications).toEqual([undefined])
  applyRuntimeConversationAction(address, { type: 'assistant_done', subtaskId: 'burst-turn' })
  expect(notifications).toEqual([undefined, 'assistant_done'])
  expect(getRuntimeConversationTurns(address)[0].status).toBe('done')
  vi.advanceTimersByTime(100)
  expect(notifications).toEqual([undefined, 'assistant_done'])
  unsubscribe()
})
