// @vitest-environment node

import type { RuntimeTranscriptResponse } from '@wegent/chat-core/runtime'
import { expect, test, vi } from 'vitest'
import type { ExecutorRuntimeClient } from '@/api/executorAccess'
import { BoardRuntimeConversations } from './boardRuntimeConversations'

test('keeps one transcript read in flight and loads the latest terminal request next', async () => {
  const first = Promise.withResolvers<RuntimeTranscriptResponse>()
  const terminal: RuntimeTranscriptResponse = {
    workspacePath: '/repo',
    runtime: 'codex',
    turns: [],
    messages: [],
    running: false,
    fullContent: true,
  }
  const read = vi
    .fn<ExecutorRuntimeClient['getRuntimeTranscript']>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue(terminal)
  const session = new BoardRuntimeConversations()
  const address = { deviceId: 'device', taskId: 'board-transcript-coalescing' }
  const observe = (signature: string, includeFullContent: boolean) =>
    session.observe([{ address, signature, includeFullContent }], read)

  const stopFirst = observe('active', false)
  stopFirst()
  const stopIntermediate = observe('progress', false)
  stopIntermediate()
  const stopTerminal = observe('terminal', true)
  try {
    expect(read.mock.calls).toEqual([[{ ...address, limit: 20, includeFullContent: false }]])
    first.resolve({ ...terminal, running: true, fullContent: false })
    await vi.waitFor(() =>
      expect(read.mock.calls).toEqual([
        [{ ...address, limit: 20, includeFullContent: false }],
        [{ ...address, limit: 20, includeFullContent: true }],
      ])
    )
  } finally {
    stopTerminal()
  }
})
