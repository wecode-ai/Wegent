import { act, renderHook } from '@testing-library/react'
import { generateMessageId, type UnifiedMessage } from '@wegent/chat-core'
import { useGuidanceQueue } from '@/features/tasks/components/chat/useGuidanceQueue'

function guidance(content: string, taskId = 42) {
  return {
    taskId,
    subtaskId: 77,
    guidanceId: `guidance-${content}`,
    content,
  }
}

describe('useGuidanceQueue', () => {
  it('removes pending guidance when it is applied', () => {
    const { result } = renderHook(() => useGuidanceQueue({ taskId: 42 }))

    act(() => {
      result.current.enqueue(guidance('first'))
    })

    expect(result.current.activeGuidanceQueue).toHaveLength(1)

    act(() => {
      result.current.markApplied('guidance-first')
    })

    expect(result.current.activeGuidanceQueue).toEqual([])
    expect(result.current.guidanceQueue).toEqual([])
  })

  it('removes expired guidance only after cleanup', () => {
    const { result } = renderHook(() => useGuidanceQueue({ taskId: 42 }))

    act(() => {
      result.current.enqueue(guidance('first'))
      result.current.markExpired('guidance-first', 'timed out')
    })

    expect(result.current.activeGuidanceQueue).toHaveLength(1)
    expect(result.current.activeGuidanceQueue[0]).toMatchObject({
      guidanceId: 'guidance-first',
      status: 'expired',
      error: 'timed out',
    })

    act(() => {
      result.current.removeExpiredGuidance()
    })

    expect(result.current.activeGuidanceQueue).toEqual([])
    expect(result.current.guidanceQueue).toEqual([])
  })

  it('preserves a cancellation receipt when the original send fails later', () => {
    const { result } = renderHook(() => useGuidanceQueue({ taskId: 42 }))

    act(() => {
      result.current.enqueue(guidance('stopped'))
      result.current.markSending('guidance-stopped')
      result.current.markExpired('guidance-stopped', 'stopped', true)
      result.current.markFailed('guidance-stopped', 'ack disconnected')
    })

    expect(result.current.expiredGuidance).toEqual([
      expect.objectContaining({
        guidanceId: 'guidance-stopped',
        status: 'expired',
        error: 'stopped',
        requiresManualSend: true,
      }),
    ])
  })

  it('recovers applied guidance and keeps unknown outcomes manual after switching tasks', () => {
    const messages = new Map<string, UnifiedMessage>()
    const initial = { taskId: 42, turnSettled: false, messages }
    const { result, rerender } = renderHook(options => useGuidanceQueue(options), {
      initialProps: initial,
    })

    act(() => {
      result.current.enqueue(guidance('applied'))
      result.current.markSending('guidance-applied')
      result.current.markQueued('guidance-applied')
      result.current.enqueue(guidance('unknown'))
      result.current.markSending('guidance-unknown')
    })
    rerender({ ...initial, taskId: 99 })
    expect(result.current.activeGuidanceQueue).toEqual([])

    const messageId = generateMessageId('ai', 77)
    const recovered = new Map<string, UnifiedMessage>([
      [
        messageId,
        {
          id: messageId,
          type: 'ai',
          status: 'completed',
          content: 'answer',
          subtaskId: 77,
          timestamp: 1,
          result: {
            blocks: [
              {
                id: 'block',
                type: 'guidance',
                status: 'done',
                guidance_id: 'guidance-applied',
                content: 'applied',
                timestamp: 1,
              },
            ],
          },
        },
      ],
    ])
    rerender({ ...initial, turnSettled: true, messages: recovered })

    expect(result.current.activeGuidanceQueue).toEqual([
      expect.objectContaining({
        guidanceId: 'guidance-unknown',
        status: 'expired',
        requiresManualSend: true,
      }),
    ])
    act(() => result.current.removeExpiredGuidance('guidance-unknown'))
    expect(result.current.guidanceQueue).toEqual([])
  })
})
