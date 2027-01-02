import { attachmentViewport, messageImageStackCases, swipeStack } from './messageImageStackCases'
import { submittedAttachment } from '@/domain/mobileUploadPreview'
import * as Clipboard from 'expo-clipboard'
import { chatReducer } from '@/domain/chatReducer'
import { buildMessageDisplaySegments, projectAssistantTimeline } from '@/domain/messagePresentation'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { hydrateRuntimeTranscript } from '@/domain/runtimeTranscriptHydration'
import { createPreviewOverlay } from '@/domain/transcriptRows'
import type { LegendListRef } from '@legendapp/list/react-native'
import React, { type ComponentProps, type RefObject } from 'react'
import { AppState, Keyboard, View } from 'react-native'
import { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi, type Mock } from 'vitest'
import type { ChatMessage } from '@/types/runtime'
import type { MessageList } from './MessageList'
import type { MobileFilePreviewActions } from './files/FilePreviewContext'

export interface HistoryFixture {
  user: ChatMessage
  assistant: ChatMessage
  preview: { current: MobileFilePreviewActions | null }
  boundary: { list: Mock; timeline: Mock; scrollMessageToEnd: Mock }
  button: (id: string) => ReactTestInstance
  render: (
    messages: ChatMessage[],
    options?: Partial<ComponentProps<typeof MessageList>>
  ) => Promise<void>
  readonly renderer: ReactTestRenderer
  readonly listRef: RefObject<LegendListRef | null>
}

export function messageListHistoryCases(fixture: HistoryFixture) {
  const { user, assistant, preview, boundary, button, render } = fixture
  const list = () => boundary.list.mock.lastCall![0]
  messageImageStackCases(fixture)

  it('refreshes historical dates on resume across zones with the same winter offset', async () => {
    vi.useFakeTimers({ now: Date.parse('2027-01-02T09:00:00Z') })
    vi.stubEnv('TZ', 'UTC')
    const completedAt = Date.parse('2026-07-01T23:30:00Z')
    await render([{ ...assistant, content: 'Reply', status: 'completed', completedAt }])
    const time = () => fixture.renderer.root.findByProps({ testID: 'message-completion-time' })
    expect(time().props.children).toBe('7月1日 23:30')
    const change = vi.mocked(AppState.addEventListener).mock.lastCall![1]
    for (const zone of ['Europe/London', 'UTC', 'Europe/London', 'UTC']) {
      await act(() => change('background'))
      vi.stubEnv('TZ', zone)
      await act(() => change('active'))
      expect(time().props.children).toBe(zone === 'UTC' ? '7月1日 23:30' : '7月2日 00:30')
    }
  })

  it('keeps unchanged historical messages out of streaming rerenders', async () => {
    const history: ChatMessage = {
      ...assistant,
      id: 'history',
      content: 'Previous reply',
      status: 'completed',
    }
    const currentUser = { ...user, id: 'current-user', createdAt: 3 }
    await render([user, history, currentUser, assistant])
    boundary.timeline.mockClear()

    for (const content of ['A', 'An answer', 'An answer with more text']) {
      await render([user, history, currentUser, { ...assistant, content }])
    }

    expect(boundary.timeline.mock.calls.map(([props]) => props.message.id)).toEqual([
      'assistant',
      'assistant',
      'assistant',
    ])
  })

  it.each([8, 128, 512])(
    'updates only changed reply segments with a preview and %i tools',
    async count => {
      const overlay = createPreviewOverlay([user])
      const tools = Array.from({ length: count }, (_, index) => {
        const block = {
          id: 'tool-' + index,
          type: 'tool',
          tool_name: 'bash',
          status: 'done',
        } as const
        return [
          { id: 'text-' + index, type: 'assistant_text' as const, content: 'part' + index },
          { id: block.id, type: 'block' as const, block },
        ]
      }).flat()
      const page = projectMobileRuntimeTranscript({
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        messages: [],
        running: true,
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [
              ...tools,
              {
                id: 'progress',
                type: 'block',
                block: { id: 'progress', type: 'text', status: 'streaming', content: 'Checking' },
              },
              { id: 'final', type: 'assistant_text', content: 'Reply' },
            ],
          },
        ],
      })
      let live = hydrateRuntimeTranscript([], page, [], false).messages
      const paint = () => render(overlay.rows(live), { historyLoaded: false })
      await paint()
      const { segments } = projectAssistantTimeline(live[0]!)
      expect(segments).toHaveLength(count * 2 + 1)
      let reads = 0
      for (const segment of segments.slice(0, -2)) {
        const kind = segment.kind
        Object.defineProperty(segment, 'kind', {
          get() {
            reads++
            return kind
          },
        })
      }
      for (const delta of ['!', '?']) {
        for (const [name, data] of [
          ['response.block.updated', { block_id: 'progress', updates: { content_delta: delta } }],
          ['response.output_text.delta', { itemId: 'final', delta }],
        ] as const) {
          live = chatReducer(live, {
            type: 'stream',
            event: { name, payload: { subtaskId: 'turn', data } },
          })
          await paint()
          expect(reads).toBe(0)
        }
        const tail = fixture.renderer.root.findAllByType('AssistantMarkdown' as never).slice(-2)
        const suffix = delta === '!' ? '!' : '!?'
        expect(tail.map(row => row.props.children)).toEqual(['Checking' + suffix, 'Reply' + suffix])
      }
    }
  )

  it.each([8, 128, 512])(
    'keeps completed reply copying independent of child edits and %i tools',
    async count => {
      const overlay = createPreviewOverlay([user])
      let live: ChatMessage[] = []
      const dispatch = (name: string, data: Record<string, unknown>) => {
        live = chatReducer(live, {
          type: 'stream',
          event: { name, payload: { subtaskId: 'turn', data } },
        })
      }
      const update = (block_id: string, updates: Record<string, unknown>) =>
        dispatch('response.block.updated', { block_id, updates })
      dispatch('response.completed', {
        blocks: [
          ...Array.from({ length: count }, (_, i) => ({
            id: 'tool-' + i,
            type: 'tool',
            tool_name: 'bash',
            status: 'done',
          })),
          { id: 'first', type: 'text', content: '  First ', status: 'done' },
          { id: 'last', type: 'text', content: ' Last ', status: 'done' },
          { id: 'agent', type: 'subagent', agent_thread_id: 'child', status: 'streaming' },
          {
            id: 'note',
            type: 'text',
            parent_tool_use_id: 'agent',
            content: 'Private',
            status: 'streaming',
          },
        ],
      })
      const initial = overlay.rows(live)
      const paint = () => render(overlay.rows(live), { historyLoaded: false })
      await paint()
      expect(initial.map(row => row.content)).toEqual(['Hello', ''])
      const copyId = 'message-assistant-copy-' + live[0]!.id
      const copy = async (text: string) => {
        vi.mocked(Clipboard.setStringAsync).mockClear().mockResolvedValueOnce(true)
        await act(async () => button(copyId).props.onPress())
        expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith(text)
      }
      let reads = 0
      for (const block of live[0]!.blocks!) {
        if (block.type !== 'tool') continue
        Object.defineProperty(block, 'type', {
          get() {
            reads++
            return 'tool'
          },
        })
      }
      for (const suffix of ['!', '!!']) {
        update('note', { content_delta: '!' })
        await paint()
        expect(live[0]!.blocks!.at(-1)).toMatchObject({ content: 'Private' + suffix })
        await copy('First\n\nLast')
        expect(reads).toBe(0)
      }
      update('last', { content: ' Revised ' })
      await paint()
      await copy('First\n\nRevised')
      update('first', { content: ' ' })
      update('last', { content: '' })
      await paint()
      expect(fixture.renderer.root.findAllByProps({ testID: copyId })).toHaveLength(0)
      for (const text of [' Answer ', 'Updated']) {
        dispatch('response.output_text.done', { item_id: 'reply', text })
        await paint()
        await copy(text.trim())
      }
      await render(initial, { historyLoaded: false })
      await copy('First\n\nLast')
    }
  )

  it.each([8, 128, 512])(
    'retains %i completed parent rows while a child keeps streaming',
    async count => {
      const overlay = createPreviewOverlay([user])
      let live: ChatMessage[] = []
      const dispatch = (name: string, data: Record<string, unknown>) => {
        live = chatReducer(live, {
          type: 'stream',
          event: { name, payload: { subtaskId: 'turn', data } },
        })
        return render(overlay.rows(live), { historyLoaded: false })
      }
      await dispatch('response.completed', {
        blocks: [
          ...Array.from({ length: count }, (_, i) => ({
            id: 'row-' + i,
            type: 'text',
            content: 'Step ' + i,
            status: 'done',
          })),
          { id: 'agent', type: 'subagent', agent_thread_id: 'child', status: 'streaming' },
          {
            id: 'note',
            type: 'text',
            parent_tool_use_id: 'agent',
            content: 'A',
            status: 'streaming',
          },
        ],
      })
      const initial = live[0]!
      const { blocks, interleaved } = projectAssistantTimeline(initial)
      expect(interleaved).toBe(false)
      const rows = buildMessageDisplaySegments(blocks, '')[0]!.rows
      expect(rows).toHaveLength(count)
      let reads = 0
      rows.forEach((row, index) => {
        Object.defineProperty(rows, index, {
          get() {
            reads++
            return row
          },
        })
      })
      for (const expected of ['A!', 'A!!']) {
        await dispatch('response.block.updated', {
          block_id: 'note',
          updates: { status: 'streaming', content_delta: '!' },
        })
        expect(boundary.timeline.mock.lastCall![0].message).toBe(live[0])
        expect(live[0]!.blocks!.at(-1)).toMatchObject({ content: expected })
        expect(live[0]!.status).toBe('completed')
        expect(reads).toBe(0)
      }
      const toggle = 'completed-processing-toggle-' + initial.id
      await dispatch('response.output_text.done', { item_id: 'answer', text: 'Done' })
      await dispatch('response.block.updated', { block_id: 'note', updates: { status: 'done' } })
      expect(fixture.renderer.root.findAllByProps({ testID: toggle })).toHaveLength(0)
      await dispatch('response.block.updated', { block_id: 'agent', updates: { status: 'done' } })
      expect(button(toggle).props.accessibilityState.expanded).toBe(false)
      await act(() => button(toggle).props.onPress())
      expect(reads).toBe(0)
      await dispatch('response.block.updated', {
        block_id: 'row-0',
        updates: { content: 'Revised' },
      })
      expect(button(toggle).props.accessibilityState.expanded).toBe(true)
      expect(
        fixture.renderer.root.findAllByType('AssistantMarkdown' as never)[0]!.props.children
      ).toBe('Revised')
      expect(rows[0]).toMatchObject({ block: { content: 'Step 0' } })
      expect(initial.blocks!.at(-1)).toMatchObject({ content: 'A' })
    }
  )

  it('keeps preview row keys stable while painting live edits and retiring recycled cells', async () => {
    const overlay = createPreviewOverlay([user, { ...assistant, id: 'cached', content: 'Cached' }])
    const delta = (messages: ChatMessage[], turn: string, text: string) =>
      chatReducer(messages, {
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: turn, data: { itemId: 'text', delta: text } },
        },
      })
    let live = delta(delta([], 'first', 'A'), 'second', 'B')
    const initial = overlay.rows(live)
    await render(initial, { historyLoaded: false })
    const order = list().data
    boundary.timeline.mockClear()
    for (const [turn, text] of [
      ['first', '1'],
      ['second', '2'],
      ['first', '3'],
      ['second', '4'],
    ]) {
      live = delta(live, turn, text)
      await render(overlay.rows(live), { historyLoaded: false })
      expect(list().data).toBe(order)
    }
    expect(boundary.timeline.mock.calls.map(([props]) => props.message.content)).toEqual([
      'A1',
      'B2',
      'A13',
      'B24',
    ])
    expect(initial.map(message => message.content)).toEqual(['Hello', 'Cached', 'A', 'B'])
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    await render([user])
    expect(list().renderItem({ item: order[3], data: order, index: 3 })).toBeNull()
  })

  it('leaves assistant long presses to native selection while retaining tap dismissal', async () => {
    await render([{ ...assistant, content: 'Select part of this response' }])
    const body = button('message-assistant')
    expect(body.props.onLongPress).toBeUndefined()
    await act(() => body.props.onPress())
    expect(Keyboard.dismiss).toHaveBeenCalledOnce()
  })

  it('loads only nearby generated files in a long reply and releases them on scroll', async () => {
    const release = vi.fn()
    const acquireImage = vi.fn(async () => ({ document: { uri: 'file:///image.png' }, release }))
    preview.current = { target: null, acquireImage } as unknown as MobileFilePreviewActions
    const layout = {
      scroll: 0,
      scrollLength: 580,
      positionByKey: () => 0,
      listen: () => () => {},
      listenToPosition: () => () => {},
    }
    fixture.listRef.current = { getState: () => layout } as unknown as LegendListRef
    const blocks = Array.from({ length: 40 }, (_, i) => ({
      type: 'tool' as const,
      toolName: 'image_generation',
      id: String(i),
      subtaskId: 'turn',
      createdAt: i,
      status: 'done' as const,
      renderPayload: {
        source: {
          type: 'workspace_file',
          deviceId: 'pc',
          workspacePath: '/repo',
          path: i + '.png',
        },
      },
    }))
    await render([{ ...assistant, blocks }])
    const gallery = fixture.renderer.root.findByProps({ testID: 'generated-image-gallery' })
    await act(() => gallery.props.onLayout({ nativeEvent: { layout: { y: 0 } } }))
    expect(acquireImage).toHaveBeenCalledTimes(3)
    layout.scroll = 290 * 38
    await act(() => list().onScroll({}))
    expect(release).toHaveBeenCalledTimes(3)
    expect(acquireImage).toHaveBeenCalledTimes(6)
    expect(button('generated-image-preview-39')).toBeDefined()
  })

  it('refreshes the latest page from the top without paginating or scrolling to a remote send', async () => {
    const onRefresh = vi.fn(async () => {})
    const onLoadMoreBefore = vi.fn(async () => {})
    fixture.listRef.current = {
      getState: () => ({ scroll: 0, isAtStart: true, listen: () => () => {} }),
    } as unknown as LegendListRef
    const options = { onRefresh, onLoadMoreBefore, beforeCursor: 'older', topInset: 116 }
    await render([user, assistant], options)
    await act(() => list().onUserScroll())
    await act(() => list().onStartReached())
    await act(() => list().refreshControl.props.onRefresh())
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onLoadMoreBefore).not.toHaveBeenCalled()
    await render([user, assistant], { ...options, refreshing: true })
    expect(list().refreshControl.props.refreshing).toBe(true)
    expect(list().refreshControl.props.progressViewOffset).toBe(116)
    await render([user, assistant, { ...user, id: 'remote' }], { onRefresh })
    expect(list().refreshControl.props.refreshing).toBe(false)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    await act(() => list().refreshControl.props.onRefresh())
    expect(onRefresh).toHaveBeenCalledTimes(2)
    const sent = chatReducer([user, assistant], {
      type: 'optimistic-user',
      id: 'local',
      content: 'Follow up',
      createdAt: 3,
    })
    await render(sent, { onRefresh, refreshing: true })
    await render(sent, { onRefresh })
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledOnce()
    const overlay = createPreviewOverlay([{ ...user, id: 'preview' }])
    const next = chatReducer(sent, {
      type: 'optimistic-user',
      id: 'second-local',
      content: 'Another follow up',
      createdAt: 4,
    })
    await render(overlay.rows(sent), { onRefresh, refreshing: true })
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledOnce()
    await render(overlay.rows(next), { onRefresh, refreshing: true })
    await render(overlay.rows(next), { onRefresh })
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledTimes(2)
    await render([], { onRefresh, configuration: <View /> })
    expect(list().refreshControl).toBeUndefined()
  })

  it('waits for a user scroll when the latest page already fills the screen', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    const layout = {
      dataKey: 'device:task:1',
      isAtStart: true,
      contentLength: 180,
      scrollLength: 600,
      listen: () => () => {},
    }
    fixture.listRef.current = { getState: () => layout } as unknown as LegendListRef
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onContentSizeChange(320, 180))
    expect(onLoadMoreBefore).not.toHaveBeenCalled()
    layout.contentLength = 1200
    await act(() => list().onReady())
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    await act(() => list().onUserScroll())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], {
      dataKey: 'device:other-task:1',
      beforeCursor: 'older',
      onLoadMoreBefore,
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
  })

  it('fills a short page once per cursor and pruning version, even without new rows', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    const layout = {
      dataKey: 'device:task:1',
      contentLength: 180,
      scrollLength: 0,
      listen: () => () => {},
    }
    fixture.listRef.current = { getState: () => layout } as unknown as LegendListRef
    const tail = [{ ...assistant, content: 'Short reply' }]
    await render(tail, { beforeCursor: 'older-1', onLoadMoreBefore })
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    layout.scrollLength = 600
    await act(() => list().onReady())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    await act(() => list().onContentSizeChange(320, 180))
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render(tail, { beforeCursor: 'older-2', onLoadMoreBefore })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    layout.contentLength = 620
    await render([user, ...tail], { beforeCursor: 'older-3', onLoadMoreBefore })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    // Pruning can rewind to a cursor that already filled this same viewport.
    layout.contentLength = 180
    const options = { beforeCursor: 'older-2', onLoadMoreBefore }
    await render(tail, { ...options, historyPrunedThrough: null })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)
    let finish!: () => void
    const retired = new Promise<void>(resolve => {
      finish = resolve
    })
    onLoadMoreBefore.mockReturnValueOnce(retired)
    try {
      await render(tail, { ...options, historyPrunedThrough: 10 })
      expect(onLoadMoreBefore).toHaveBeenCalledTimes(3)
      const current = { ...options, historyPrunedThrough: 20 }
      await render(tail, { ...current, refreshing: true })
      expect(onLoadMoreBefore).toHaveBeenCalledTimes(3)
      await render(tail, current)
      expect(onLoadMoreBefore).toHaveBeenCalledTimes(4)
    } finally {
      finish()
      await retired
    }
    await act(() => list().onContentSizeChange(320, 180))
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(4)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
  })

  it('waits until the user reaches the start before loading previous pages', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    fixture.listRef.current = {
      getState: () => ({ isAtStart: false, listen: () => () => {} }),
    } as unknown as LegendListRef
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onUserScroll())
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
  })

  it('does not let an old conversation page request release the new conversation loading lock', async () => {
    let finishOldRequest!: () => void
    let finishNewRequest!: () => void
    const oldRequest = new Promise<void>(resolve => {
      finishOldRequest = resolve
    })
    const newRequest = new Promise<void>(resolve => {
      finishNewRequest = resolve
    })
    const onLoadMoreBefore = vi
      .fn()
      .mockImplementationOnce(() => oldRequest)
      .mockImplementationOnce(() => newRequest)
      .mockResolvedValue(undefined)
    const options = { beforeCursor: 'older', onLoadMoreBefore }
    await render([user, assistant], options)
    await act(() => list().onUserScroll())
    let oldLoad!: Promise<void>
    await act(() => {
      oldLoad = list().onStartReached()
    })
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], { ...options, dataKey: 'device:other-task:1' })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    await act(() => list().onUserScroll())
    let newLoad!: Promise<void>
    await act(() => {
      newLoad = list().onStartReached()
    })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    await act(async () => {
      finishOldRequest()
      await oldLoad
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    await act(async () => {
      finishNewRequest()
      await newLoad
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(3)
  })

  it('loads previous pages only while more history is available and no load is active', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onUserScroll())
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], {
      beforeCursor: 'older',
      loadingMoreBefore: true,
      onLoadMoreBefore,
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    expect(fixture.renderer.root.findAllByProps({ testID: 'older-messages-loader' })).toHaveLength(
      1
    )

    await render([user, assistant], { beforeCursor: null, onLoadMoreBefore })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
  })

  it('aligns attachments by message role and does not infer cache status from local_preview_url', async () => {
    const image = {
      id: 99,
      filename: 'shot.png',
      file_size: 42,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:00Z',
      local_preview_url: '/remote/pc/shot.png',
    }
    await render([
      { ...user, attachments: [image] },
      { ...assistant, attachments: [image] },
    ])
    const userWrap = fixture.renderer.root.findByProps({ testID: 'message-attachments-user' })
    const assistantWrap = fixture.renderer.root.findByProps({
      testID: 'message-attachments-assistant',
    })
    expect(userWrap.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ alignItems: 'flex-end' })])
    )
    expect(assistantWrap.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ alignItems: 'flex-start' })])
    )
    expect(JSON.stringify(fixture.renderer.toJSON())).not.toMatch(/已缓存|待加载|未加载/)
  })

  function cacheStatus(id: string) {
    const tile = button('message-attachment-' + id)
    expect(tile.findByProps({ testID: 'message-image-cache-state-' + id })).toBeDefined()
    return tile.props.accessibilityValue.text
  }

  it('loads only visible history tiles and releases reads interrupted by scrolling', async () => {
    const viewport = attachmentViewport(fixture)
    const attachments = Array.from({ length: 10 }, (_, id) => ({
      id: id + 1,
      filename: id + '.png',
      file_size: 42,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '',
    }))
    const pending = Promise.withResolvers<void>()
    const release = vi.fn()
    const acquireAttachmentImage = vi.fn(async (image: { id: number }, signal: AbortSignal) => {
      await pending.promise
      return { release: () => release(image.id, signal.aborted) }
    })
    preview.current = {
      target: null,
      cachedAttachmentUri: () => null,
      isAttachmentPreviewable: () => true,
      acquireAttachmentImage,
    } as unknown as MobileFilePreviewActions
    await render([{ ...user, attachments }])
    try {
      await viewport.place(user.id, 900)
      expect(acquireAttachmentImage).not.toHaveBeenCalled()
      await viewport.scroll(900)
      expect(cacheStatus('user-1')).toBe('加载中')
      expect(acquireAttachmentImage.mock.calls.map(([image]) => image.id)).toEqual([1, 2])
      await swipeStack(fixture.renderer, -80)
      expect(acquireAttachmentImage.mock.calls[0]![1].aborted).toBe(true)
      expect(cacheStatus('user-2')).toBe('加载中')
      await viewport.scroll(0)
      expect(acquireAttachmentImage.mock.calls.every(([, signal]) => signal.aborted)).toBe(true)
      await viewport.scroll(900)
      await swipeStack(fixture.renderer, 80)
      expect(cacheStatus('user-1')).toBe('加载中')
      expect(acquireAttachmentImage.mock.calls.map(([image]) => image.id)).toEqual([
        1, 2, 3, 2, 3, 1,
      ])
      expect(
        acquireAttachmentImage.mock.calls
          .filter(([, signal]) => !signal.aborted)
          .map(([image]) => image.id)
      ).toEqual([2, 1])
    } finally {
      await act(() => pending.resolve())
    }
    expect(release.mock.calls).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [3, true],
    ])
    await viewport.scroll(0)
    expect(release).toHaveBeenCalledTimes(6)
    expect(release.mock.calls.every(([, aborted]) => aborted)).toBe(true)
  })

  it('swipes through image attachments and reflects leased MobileFileStore cache state', async () => {
    const viewport = attachmentViewport(fixture)
    const first = {
      id: 101,
      filename: 'first.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:00Z',
    }
    const second = {
      id: 102,
      filename: 'second.png',
      file_size: 50,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:01Z',
    }
    const cache = new Map<number, string>([[101, 'file:///cache/first.png']])
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    const releases = new Map<number, ReturnType<typeof vi.fn>>()
    const openAttachment = vi.fn()
    const invalidateAttachmentCache = vi.fn()
    const cachedAttachmentUri = vi.fn(
      (attachment: { id: number }) => cache.get(attachment.id) ?? null
    )
    const subscribeAttachmentCache = vi.fn((attachment: { id: number }, listener: () => void) => {
      const set = listeners.get(attachment.id) ?? new Set<() => void>()
      set.add(listener)
      listeners.set(attachment.id, set)
      return () => {
        set.delete(listener)
      }
    })
    const acquireCachedAttachment = vi.fn((attachment: { id: number; filename: string }) => {
      const uri = cache.get(attachment.id)
      if (!uri) return null
      const release = vi.fn()
      releases.set(attachment.id, release)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/png',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release,
        invalidate: vi.fn(),
      }
    })
    preview.current = {
      target: null,
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment,
      isCurrentFileDevice: () => false,
      acquireImage: vi.fn(),
      cachedAttachmentUri,
      subscribeAttachmentCache,
      acquireCachedAttachment,
      invalidateAttachmentCache,
      openChanges: vi.fn(),
    }
    await render([{ ...user, attachments: [first, second] }])
    expect(acquireCachedAttachment).not.toHaveBeenCalled()
    await viewport.place(user.id, 68)
    expect(acquireCachedAttachment).toHaveBeenCalledTimes(1)
    expect(cacheStatus('user-101')).toBe('已缓存')
    expect(
      fixture.renderer.root.findByProps({ testID: 'message-image-cached-user-101' }).props.source
    ).toEqual({ uri: 'file:///cache/first.png' })

    // Re-rendering with cloned attachment objects must not release or re-acquire the active lease.
    await render([{ ...user, attachments: [{ ...first }, { ...second }] }])
    expect(acquireCachedAttachment).toHaveBeenCalledTimes(1)
    expect(releases.get(101)).not.toHaveBeenCalled()

    // Both cards are still visible in a two-image stack.
    await swipeStack(fixture.renderer, -80)
    expect(releases.get(101)).not.toHaveBeenCalled()
    expect(cacheStatus('user-102')).toBe('未加载')
    expect(
      fixture.renderer.root.findAllByProps({ testID: 'message-image-cached-user-102' })
    ).toHaveLength(0)

    // Reactive cache population updates the visible image and acquires a disk lease.
    await act(() => {
      cache.set(102, 'file:///cache/second.png')
      notify(102)
    })
    expect(cacheStatus('user-102')).toBe('已缓存')
    expect(
      fixture.renderer.root.findByProps({ testID: 'message-image-cached-user-102' }).props.source
    ).toEqual({ uri: 'file:///cache/second.png' })

    // Image decode failure releases the lease, invalidates the broken cached file, and falls back to placeholder.
    await act(() =>
      fixture.renderer.root.findByProps({ testID: 'message-image-cached-user-102' }).props.onError()
    )
    expect(releases.get(102)).toHaveBeenCalledOnce()
    expect(invalidateAttachmentCache).toHaveBeenCalledWith(second, 'file:///cache/second.png')
    expect(cacheStatus('user-102')).toBe('未加载')

    await act(() => button('message-attachment-user-102').props.onPress())
    expect(openAttachment).toHaveBeenCalledWith(
      second,
      expect.objectContaining({ index: 1, images: [first, second] })
    )
    await viewport.scroll(600)
    expect(releases.get(101)).toHaveBeenCalledOnce()
  })

  it('omits the empty user text bubble for image-only messages and auto-loads previewable images', async () => {
    const image = {
      id: 201,
      filename: 'shot.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
    }
    const desktopOnly = {
      id: -1,
      filename: 'local.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
      local_path: '/Users/me/.wework/local.png',
    }
    const cache = new Map<number, string>()
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    const acquireAttachmentImage = vi.fn(async (attachment: { id: number; filename: string }) => {
      const uri = `file:///cache/${attachment.filename}`
      cache.set(attachment.id, uri)
      notify(attachment.id)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/png',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release: vi.fn(),
        invalidate: vi.fn(),
      }
    })
    preview.current = {
      target: null,
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment: vi.fn(),
      isCurrentFileDevice: () => false,
      acquireImage: vi.fn(),
      isAttachmentPreviewable: attachment => attachment.id > 0,
      cachedAttachmentUri: attachment => cache.get(attachment.id) ?? null,
      subscribeAttachmentCache: (attachment, listener) => {
        const set = listeners.get(attachment.id) ?? new Set<() => void>()
        set.add(listener)
        listeners.set(attachment.id, set)
        return () => set.delete(listener)
      },
      acquireAttachmentImage,
      openChanges: vi.fn(),
    }

    const viewport = attachmentViewport(fixture)
    const submitted = submittedAttachment({ ...image, previewUri: 'file:///photo.png' })
    await render([{ ...user, id: 'img-only', content: '   ', attachments: [submitted] }])
    await viewport.place('img-only', 0)
    const picked = fixture.renderer.root.findByProps({
      testID: 'message-image-cached-img-only-201',
    })
    expect(picked.props.source).toEqual({ uri: 'file:///photo.png' })
    expect(acquireAttachmentImage).not.toHaveBeenCalled()
    await act(() => picked.props.onError())
    expect(acquireAttachmentImage).not.toHaveBeenCalled()
    await render([{ ...user, id: 'img-only', content: '   ', attachments: [image] }])
    // Outer user container keeps message-img-only without rendering an empty Pressable bubble.
    expect(fixture.renderer.root.findByProps({ testID: 'message-img-only' }).type).toBe('View')
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      fixture.renderer.root.findByProps({ testID: 'message-image-cached-img-only-201' }).props
        .source
    ).toEqual({ uri: 'file:///cache/shot.png' })

    // Unpreviewable desktop-local attachment does not trigger remote fetch and labels clearly.
    await render([{ ...user, id: 'desktop-img', content: '', attachments: [desktopOnly] }])
    await viewport.place('desktop-img', 0)
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(cacheStatus('desktop-img--1')).toBe('仅桌面端可见')
  })

  it('halts automatic re-downloads when a freshly fetched image fails to decode and invalidates cache', async () => {
    const corruptImage = {
      id: 301,
      filename: 'broken.svg',
      file_size: 40,
      mime_type: 'image/svg+xml',
      status: 'ready' as const,
      file_extension: '.svg',
      created_at: '2026-12-23T00:00:00Z',
    }
    const cache = new Map<number, string>()
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    let attempt = 0
    const acquireAttachmentImage = vi.fn(async (attachment: { id: number; filename: string }) => {
      attempt += 1
      const uri = `file:///cache/run-${attempt}/${attachment.filename}`
      cache.set(attachment.id, uri)
      notify(attachment.id)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/svg+xml',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release: vi.fn(),
        invalidate: vi.fn(),
      }
    })
    const invalidateAttachmentCache = vi.fn((attachment: { id: number }, uri: string) => {
      if (cache.get(attachment.id) !== uri) return
      cache.delete(attachment.id)
      notify(attachment.id)
    })
    preview.current = {
      target: { deviceId: 'pc-1', path: '/repo', taskId: 'task-1' },
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment: vi.fn(),
      isCurrentFileDevice: device => device === 'pc-1',
      acquireImage: vi.fn(),
      isAttachmentPreviewable: () => true,
      cachedAttachmentUri: attachment => cache.get(attachment.id) ?? null,
      subscribeAttachmentCache: (attachment, listener) => {
        const set = listeners.get(attachment.id) ?? new Set<() => void>()
        set.add(listener)
        listeners.set(attachment.id, set)
        return () => set.delete(listener)
      },
      acquireAttachmentImage,
      invalidateAttachmentCache,
      openChanges: vi.fn(),
    }

    const viewport = attachmentViewport(fixture)
    await render([{ ...user, id: 'broken-img', content: '', attachments: [corruptImage] }])
    await viewport.place('broken-img', 0)
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      fixture.renderer.root.findByProps({ testID: 'message-image-cached-broken-img-301' }).props
        .source
    ).toEqual({ uri: 'file:///cache/run-1/broken.svg' })

    // Decode failure evicts the broken cache file AND must not trigger a re-download loop.
    await act(() =>
      fixture.renderer.root
        .findByProps({ testID: 'message-image-cached-broken-img-301' })
        .props.onError()
    )
    expect(invalidateAttachmentCache).toHaveBeenCalledWith(
      corruptImage,
      'file:///cache/run-1/broken.svg'
    )
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(cacheStatus('broken-img-301')).toBe('未加载')
  })
}
