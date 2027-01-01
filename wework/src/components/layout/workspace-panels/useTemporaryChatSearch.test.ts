import { act, fireEvent, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import type { RuntimeTaskAddress } from '@/types/api'
import type {
  RuntimeConversationTurn,
  RuntimePaneTranscript,
  RuntimeTranscriptLoader,
  WorkbenchMessage,
} from '@/types/workbench'
import { useConversationFind } from '@/components/chat/useConversationFind'
import { getConversationSearchProjection } from '@/components/chat/conversationSearch'
import { encodeMessageQuote } from '@wegent/collaboration/conversation'
import { RUNTIME_RETRY_CONTINUATION_PROMPT } from '@wegent/collaboration/execution/retryRuntimeConversation'
import i18n from '@/i18n'
import {
  approvalQueueView,
  attachExternalApproval,
  readApprovalAttachment,
} from '@/features/todo/standInExternalApproval'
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

function openSearch(
  searchRuntimeTranscript: Parameters<typeof useTemporaryChatSearch>[0]['searchRuntimeTranscript'],
  loadRuntimeTranscript: RuntimeTranscriptLoader,
  messages: WorkbenchMessage[] = []
) {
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
        messages,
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

  return result
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps retry search projections reusable until the conversation language changes', async () => {
  const retry: WorkbenchMessage = {
    id: 'runtime-retry-continuation-test',
    role: 'user',
    status: 'done',
    content: RUNTIME_RETRY_CONTINUATION_PROMPT,
    createdAt: '',
  }
  const messages = [retry]
  const projection = getConversationSearchProjection(retry)
  const { result } = renderHook(() =>
    useConversationFind({ conversationKey: 'retry', messages, loading: false }, true)
  )
  act(() => {
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
  })
  act(() => result.current.changeQuery('继续'))
  act(() => result.current.submit(1))
  expect(result.current.result.matches).toBe(1)
  expect(getConversationSearchProjection(retry)).toBe(projection)
  try {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
    expect(result.current.result.matches).toBe(0)
    expect(getConversationSearchProjection(retry)[0].text).toBe('Continue')
  } finally {
    await act(async () => {
      await i18n.changeLanguage('zh-CN')
    })
  }
  expect(result.current.result.matches).toBe(1)
})

it('keeps an approved recipient visible but excludes the grant from guidance, draft edits and copied text', () => {
  const project = { id: '9223372036854775807', name: 'Release' }
  const service = { id: 'window', name: 'Release Window' }
  const text = 'Review build A-17\n{"kind":"external"}'
  const draft = 'Check availability'
  const approve = (body: string) =>
    attachExternalApproval(body, { project, service, text }, 'External authorization')
  const plain = { id: 'plain', content: draft, status: 'queued' as const, createdAt: '' }
  const approved = { ...plain, id: 'approved', content: approve(draft) }
  const quotedDraft = encodeMessageQuote('assistant', 'Old **approval**') + '\n\n' + draft
  const quoted = { ...plain, id: 'quoted', content: approve(quotedDraft) }
  const queue = approvalQueueView([approved, plain, quoted])
  expect(queue.canExpedite('approved')).toBe(false)
  expect(queue.guidance('approved')).toBeUndefined()
  expect(queue.guidance('plain')).toBe(plain)
  expect(queue.messages[0].content).toContain(text)
  expect(queue.messages[2].content).toBe(queue.messages[0].content)
  expect(queue.messages[2].content).toContain(service.name)
  expect(queue.messages[2].content).toContain(draft)
  expect(readApprovalAttachment(quoted.content)?.draft).toBe(quotedDraft)
  expect(readApprovalAttachment(approved.content)?.draft).toBe(draft)
  const raw = { ...approved, role: 'user' as const, status: 'done' as const }
  const turn = makeTurn('turn', [{ id: 'approved', type: 'user_message', message: raw }])
  const view = conversationOutcomePresentation([], [turn]).messages[0].content
  expect(view).toContain(service.name)
  expect(view).not.toContain(project.id)
  expect(
    raw.content
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line))
  ).toEqual([{ kind: 'external', projectId: project.id, agentId: service.id, approvedText: text }])
})

it('keeps prior bubbles stable while the next reply streams', () => {
  const turn = makeTurn(
    'turn',
    ['first', 'second'].map(id => ({
      id,
      type: 'block',
      block: {
        id,
        subtaskId: 'turn',
        type: 'text',
        content: id,
        status: 'streaming',
        createdAt: 1,
      },
    }))
  )
  turn.status = 'streaming'
  let turns = [turn]
  const first = conversationOutcomePresentation([], turns).messages[0]
  let expected = 'second'
  for (const contentDelta of [' update', '!']) {
    expected += contentDelta
    turns = reduceRuntimeConversationTurns(turns, {
      type: 'block_updated',
      subtaskId: 'turn',
      blockId: 'second',
      updates: { contentDelta },
    })
    const { messages } = conversationOutcomePresentation([], turns)
    expect(messages[0]).toBe(first)
    expect(messages[1].content).toBe(expected)
  }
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
            content: 'hidden activity needle',
            source: { source: 'stand_in_activity' },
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
            content: 'Update needle',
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

    const result = openSearch(searchRuntimeTranscript, loadRuntimeTranscript, liveOutcome.messages)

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

    expect(result.current.find.result.matches).toBe(1)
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
      'runtime-outcome:turn-old:commentary-old',
      'runtime-outcome:turn-old:reply-old-1',
      'runtime-outcome:turn-old:reply-old-2',
    ])

    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(result.current.find.open).toBe(false)
    await waitFor(() => expect(result.current.search.searchPage).toBeNull())
  })

  it('keeps one history read in flight and locates only the latest selection during rapid navigation', async () => {
    const matches = Array.from({ length: 250 }, (_, index) => ({
      turnId: 'turn-' + index,
      itemId: 'reply-' + index,
      regionId: 'reply-' + index,
      range: { start: 0, end: 6 },
      occurrence: 0,
      cursor: 'cursor-' + index,
    }))
    const searchTranscript = async () => ({ matches, totalMatches: matches.length, isCapped: true })
    const first = Promise.withResolvers<RuntimePaneTranscript>()
    const last = Promise.withResolvers<RuntimePaneTranscript>()
    const load = vi.fn<RuntimeTranscriptLoader>(async (_, options) => {
      if (options?.beforeCursor === 'cursor-0') return first.promise
      if (options?.beforeCursor !== 'cursor-15') return last.promise
      const turns = [
        makeTurn('turn-15', [
          {
            id: 'reply-15',
            type: 'assistant_text',
            content: 'needle found',
            createdAt: '2026-12-16T00:00:05.000Z',
          },
        ]),
      ]
      return {
        turns,
        messages: projectRuntimeConversationTurns(turns),
        hasMoreBefore: false,
        hasMoreAfter: false,
        beforeCursor: null,
        afterCursor: null,
      }
    })
    const result = openSearch(searchTranscript, load)
    try {
      await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
      for (let i = 1; i < 16; i++) {
        await act(async () => result.current.find.step(1))
        expect(result.current.find.result.active).toBe(i + 1)
      }
      expect(load.mock.calls.map(([, options]) => options?.beforeCursor)).toEqual(['cursor-0'])
      expect(load.mock.calls[0][1]?.signal?.aborted).toBe(false)
      await act(async () => first.reject(new Error('Obsolete read failed')))
      await waitFor(() => expect(result.current.find.searchTarget?.regionId).toBe('reply-15'))
      expect(result.current.find.historyFailed).toBe(false)
      expect(load.mock.calls.map(([, options]) => options?.beforeCursor)).toEqual([
        'cursor-0',
        'cursor-15',
      ])

      await act(async () => result.current.find.step(-1))
      expect(load.mock.calls[2][1]?.beforeCursor).toBe('cursor-14')
      act(() => result.current.find.close())
      expect(load.mock.calls[2][1]?.signal?.aborted).toBe(true)
      expect(result.current.search.searchPage).toBeNull()
    } finally {
      first.resolve({ turns: [], messages: [] })
      last.resolve({ turns: [], messages: [] })
    }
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
