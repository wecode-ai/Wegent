import { act, fireEvent, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectRuntimeConversationTurns } from '@wegent/chat-core/runtime-conversation-turns'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimeConversationTurn } from '@/types/workbench'
import { useConversationFind } from '@/components/chat/useConversationFind'
import { conversationOutcomePresentation } from './conversationOutcomePresentation'
import { useTemporaryChatSearch } from './useTemporaryChatSearch'

vi.mock('@/lib/platform', () => ({ getPlatform: () => 'mac' }))

const address: RuntimeTaskAddress = {
  deviceId: 'device-1',
  taskId: 'stand-in-chat-7-primary',
  workspacePath: '/tmp/workspace',
}

function makeTurn(
  turnId: string,
  items: RuntimeConversationTurn['items']
): RuntimeConversationTurn {
  return {
    id: turnId,
    status: 'done',
    createdAt: '2026-12-16T00:00:00.000Z',
    items,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useTemporaryChatSearch', () => {
  it('requests outcomeOnly search and hydrates assistant outcome bubbles without processing blocks', async () => {
    const liveTurns: RuntimeConversationTurn[] = [
      makeTurn('turn-live', [
        {
          id: 'user-live',
          type: 'user_message',
          message: {
            id: 'user-live',
            role: 'user',
            content: 'latest question',
            createdAt: '2026-12-16T00:01:00.000Z',
            status: 'done',
            turnId: 'turn-live',
          },
        },
        {
          id: 'reply-live',
          type: 'assistant_text',
          content: 'latest answer',
          createdAt: '2026-12-16T00:01:01.000Z',
        },
      ]),
    ]
    const liveOutcome = conversationOutcomePresentation(
      projectRuntimeConversationTurns(liveTurns),
      liveTurns
    )

    const historicalTurns: RuntimeConversationTurn[] = [
      makeTurn('turn-old', [
        {
          id: 'ack-old',
          type: 'block',
          block: {
            id: 'ack-old',
            type: 'text',
            content: 'Ack needle',
            status: 'done',
            createdAt: 1,
          },
        },
        {
          id: 'tool-old',
          type: 'block',
          block: {
            id: 'tool-old',
            type: 'tool',
            toolName: 'read_file',
            content: 'hidden tool output',
            status: 'done',
            createdAt: 2,
          },
        },
        {
          id: 'commentary-old',
          type: 'block',
          block: {
            id: 'commentary-old',
            type: 'text',
            content: 'Hidden commentary needle',
            status: 'done',
            createdAt: 3,
          },
        },
        {
          id: 'reply-old-1',
          type: 'assistant_text',
          content: 'First needle',
          createdAt: '2026-12-16T00:00:04.000Z',
        },
        {
          id: 'reply-old-2',
          type: 'assistant_text',
          content: 'Second needle',
          createdAt: '2026-12-16T00:00:05.000Z',
        },
      ]),
    ]
    const searchRuntimeTranscript = vi.fn(async () => ({
      matches: [
        {
          turnId: 'turn-old',
          itemId: 'reply-old-2',
          regionId: 'reply-old-2',
          range: { start: 7, end: 13 },
          occurrence: 0,
          cursor: 'cursor-old',
        },
      ],
      totalMatches: 1,
      isCapped: false,
    }))
    const loadRuntimeTranscript = vi.fn(async () => ({
      messages: projectRuntimeConversationTurns(historicalTurns),
      turns: historicalTurns,
      hasMoreBefore: false,
      hasMoreAfter: false,
      beforeCursor: null,
      afterCursor: null,
    }))

    const { result } = renderHook(() => {
      const search = useTemporaryChatSearch({
        active: true,
        address,
        hideProcessing: true,
        hasHistorySource: false,
        searchRuntimeTranscript,
        loadRuntimeTranscript,
      })
      const find = useConversationFind(
        {
          conversationKey: address.taskId,
          messages: liveOutcome.messages,
          loading: false,
          searchMessages: search.searchPage?.messages,
          onSearchTranscript: search.onSearchTranscript,
          onEnsureSearchMatch: search.onEnsureSearchMatch,
          onReleaseSearchPage: search.onReleaseSearchPage,
        },
        true
      )
      return { search, find }
    })

    act(() => {
      fireEvent.keyDown(window, { key: 'f', metaKey: true })
    })
    expect(result.current.find.open).toBe(true)

    act(() => {
      result.current.find.changeQuery('needle')
      result.current.find.submit(1)
    })

    await waitFor(() =>
      expect(searchRuntimeTranscript).toHaveBeenCalledWith(address, 'needle', { outcomeOnly: true })
    )
    await waitFor(() =>
      expect(loadRuntimeTranscript).toHaveBeenCalledWith(
        address,
        expect.objectContaining({ beforeCursor: 'cursor-old', isolated: true })
      )
    )
    await waitFor(() => expect(result.current.find.searchTarget).not.toBeNull())

    expect(result.current.find.searchTarget).toMatchObject({
      query: 'needle',
      messageId: 'runtime-outcome:turn-old:reply-old-2',
      regionId: 'reply-old-2',
      occurrence: 0,
      range: { start: 7, end: 13 },
      source: 'page',
    })
    expect(result.current.search.searchPage?.messages.map(message => message.id)).toEqual([
      'runtime-outcome:turn-old:ack-old',
      'runtime-outcome:turn-old:reply-old-1',
      'runtime-outcome:turn-old:reply-old-2',
    ])

    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(result.current.find.open).toBe(false)
    await waitFor(() => expect(result.current.search.searchPage).toBeNull())
  })

  it('disables persisted transcript search for private historySource slices or inactive surfaces', () => {
    const searchRuntimeTranscript = vi.fn()
    const loadRuntimeTranscript = vi.fn()

    const { result, rerender } = renderHook(
      ({ active, hasHistorySource }) =>
        useTemporaryChatSearch({
          active,
          address,
          hideProcessing: true,
          hasHistorySource,
          searchRuntimeTranscript,
          loadRuntimeTranscript,
        }),
      { initialProps: { active: true, hasHistorySource: true } }
    )

    expect(result.current.onSearchTranscript).toBeUndefined()
    expect(result.current.onEnsureSearchMatch).toBeUndefined()

    rerender({ active: false, hasHistorySource: false })
    expect(result.current.onSearchTranscript).toBeUndefined()

    rerender({ active: true, hasHistorySource: false })
    expect(result.current.onSearchTranscript).toBeDefined()
    expect(result.current.onEnsureSearchMatch).toBeDefined()
  })
})
