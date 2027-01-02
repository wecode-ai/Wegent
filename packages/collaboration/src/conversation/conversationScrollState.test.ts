// @vitest-environment jsdom
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeConversationTurn } from '@wegent/chat-core/runtime-conversation'
import { createRuntimeConversationSession } from '@wegent/chat-core/runtime-conversation-session'
import {
  appendAcceptedRuntimeConversationUser,
  appendRuntimeConversationGuidance,
  hydrateRuntimeConversationTurns,
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import { setupTestRoot } from '../test/setupTestRoot'
import { useConversationScrollController } from './useConversationScrollController'
import {
  CONVERSATION_SCROLL_WRITE_SOURCE,
  observeConversationScrollIntentReset,
  observeConversationScrollWrites,
} from './conversationScrollWrite'
import {
  createConversationScrollState,
  type ConversationScrollInput,
} from './conversationScrollState'
import {
  cacheConversationScrollSnapshot,
  evictConversationViewport,
  getConversationScrollSnapshot,
} from './conversationViewportCache'
import { createMarkdownWindowingScope } from '../markdown/MarkdownWindowingScope'
import { createMessageListViewportPort } from './messageListViewportPort'
import { restoreConversationAnchor } from './conversationScrollGeometry'
import type { ConversationVirtualizer } from './useConversationVirtualizer'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the opened message readable as a short transcript fills in, then follows a local send', () => {
  const viewport = document.createElement('div')
  let height = 431
  Object.defineProperties(viewport, {
    clientHeight: { value: height },
    scrollHeight: { get: () => height },
  })
  const prompt = {
    id: 'prompt',
    role: 'user',
    content: 'Review',
    status: 'done',
    createdAt: '',
  } as const
  const context = { ...prompt, id: 'context', role: 'assistant' } as const
  const input: ConversationScrollInput = {
    messages: [prompt, context],
    scrollRef: { current: viewport },
    initialScrollPosition: 'latest',
    messageTarget: { messageId: context.id, requestKey: 'open' },
  }
  const ports = {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: null },
    owner: { lease: null },
  }
  const state = createConversationScrollState(null, input)
  const dispose = state.subscribe(() => {})
  try {
    state.update({ ...input, messages: [], messageTarget: undefined }, ports)
    // The child starts navigation before the controller commits the first page.
    state.handleTurnNavigationScrollTargetChange(context.id)
    state.update(input, ports)
    state.handleTurnNavigationScrollTargetChange(null)
    height = 581
    state.handleContentLayoutChange()
    expect(viewport.scrollTop).toBe(0)
    const messages = [...input.messages, { ...prompt, id: 'answer' }, { ...context, id: 'result' }]
    state.update({ ...input, messages }, ports)
    expect(viewport.scrollTop).toBe(0)
    expect(state.getSnapshot().showScrollButton).toBe(true)
    // A local send can precede the next message while earlier pages are loading.
    const latest = { ...input, messageTarget: 'latest', loading: true, messages } as const
    state.update(latest, ports)
    expect(viewport.scrollTop).toBe(150)
    height += 40
    state.update({ ...latest, messages: [...messages, { ...prompt, id: 'followup' }] }, ports)
    expect(viewport.scrollTop).toBe(190)
  } finally {
    dispose()
  }
})

describe('reading during streaming', () => {
  const view = setupTestRoot('sync')

  function setupReader() {
    const viewport = view.container
    const externalScrollRef = { current: viewport }
    let height = 3600
    Object.defineProperties(viewport, {
      clientHeight: { value: 800 },
      scrollHeight: { get: () => height },
    })
    type Messages = ConversationScrollInput['messages']
    type Delivery = Pick<ConversationScrollInput, 'loading' | 'followSentMessageId'>
    function Pane(props: Delivery & { messages: Messages }) {
      const { bindContentRef } = useConversationScrollController({ ...props, externalScrollRef })
      return createElement('div', { ref: bindContentRef })
    }
    const render = (messages: Messages, delivery?: Delivery) =>
      view.renderSync(createElement(Pane, { messages, ...delivery }))
    function scrollUp() {
      expect(viewport.scrollTop).toBe(height - 800)
      const reading = viewport.scrollTop - 640
      act(() => {
        viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -640 }))
        viewport.scrollTop = reading
        viewport.dispatchEvent(new Event('scroll'))
      })
      return reading
    }
    function grow(amount: number) {
      height += amount
    }
    return { viewport, render, scrollUp, grow }
  }

  const prompt = {
    id: 'prompt',
    role: 'user',
    content: 'Start',
    status: 'done',
    createdAt: '',
  } as const
  const source = { source: 'connection_event' }
  const opening = { ...prompt, source, turnId: 'live' }

  it.each([
    { page: false, accepted: false },
    { page: true, accepted: false },
    { page: false, accepted: true },
    { page: true, accepted: true },
  ])('keeps reading on send rollback after a notice %j', async ({ page, accepted }) => {
    const { viewport, render, scrollUp } = setupReader()
    let deliverReply!: (subtaskId: string, clientUserMessageId: string) => void
    const session = createRuntimeConversationSession(
      {
        async getTranscript({ beforeCursor }) {
          const id = beforeCursor ? 'older' : 'first'
          const messageIndex = beforeCursor ? 0 : 1
          const message = { ...prompt, id, messageIndex, source: accepted ? source : undefined }
          const item = { type: 'user_message' as const, id, message }
          return {
            workspacePath: '/workspace',
            runtime: 'codex',
            messages: [],
            turns: [{ id, status: 'done', messageIndex, items: [item] }],
            beforeCursor: beforeCursor ? null : 'offset:1',
            hasMoreBefore: !beforeCursor,
            rangeStart: messageIndex,
            rangeEnd: messageIndex + 1,
          }
        },
        async subscribe(_, handlers) {
          deliverReply = (subtaskId, clientUserMessageId) => {
            handlers.onMessageAction?.({ type: 'assistant_started', subtaskId, clientUserMessageId })
            handlers.onMessageAction?.({
              type: 'assistant_chunk',
              subtaskId,
              itemId: 'text',
              content: 'Reply',
            })
          }
          return () => {}
        },
        cancel: vi.fn(),
        dispose: vi.fn(),
      },
      { deviceId: 'device', taskId: 'task' }
    )
    session.start()
    await session.reload()
    if (accepted) {
      deliverReply('reply', prompt.id)
      session.acceptUserMessage(prompt, new Set(['first']), 'reply')
    }
    session.addUserMessage({ ...prompt, id: 'pending' })
    session.addUserMessage({ ...prompt, id: 'notice', source })
    const initial = session.getSnapshot().messages
    if (accepted) expect(initial[2]).toMatchObject({ role: 'assistant', content: 'Reply' })
    const history = accepted ? ['first', prompt.id, initial[2].id] : ['first']
    expect(initial.map(m => m.id)).toEqual([...history, 'pending', 'notice'])
    render(initial)
    const bottom = viewport.scrollTop
    const reading = scrollUp()
    if (page) await session.loadMoreBefore()
    session.removeUserMessage('pending')
    const messages = session.getSnapshot().messages
    expect(messages.map(m => m.id)).toEqual([...(page ? ['older'] : []), ...history, 'notice'])
    render(messages)
    expect(viewport.scrollTop).toBe(reading)

    const beforeSend = new Set(session.getSnapshot().turns.flatMap(turn => turn.id ?? []))
    deliverReply('retry', 'retry-prompt')
    render(session.getSnapshot().messages)
    expect(viewport.scrollTop).toBe(reading)
    session.acceptUserMessage({ ...prompt, id: 'retry-prompt' }, beforeSend, 'retry')
    const retry = session.getSnapshot().messages
    expect(retry.at(-2)?.id).toBe('retry-prompt')
    render(retry)
    expect(viewport.scrollTop).toBe(bottom)
    session.stop()
  })

  it('follows a restored prompt only on a fresh matching local receipt', () => {
    const { viewport, render, scrollUp } = setupReader()
    const reply: RuntimeConversationTurn = {
      id: 'reply',
      clientUserMessageId: prompt.id,
      status: 'done',
      position: 0,
      items: [{ type: 'assistant_text', id: 'text', position: 2, content: 'Reply', createdAt: '' }],
    }
    const turns = hydrateRuntimeConversationTurns([], [reply], [])
    render(projectRuntimeConversationTurns(turns))
    const bottom = viewport.scrollTop
    const reading = scrollUp()
    const user = { type: 'user_message' as const, id: prompt.id, position: 1, message: prompt }
    const older = { ...reply, items: [user, ...reply.items] }
    const page = hydrateRuntimeConversationTurns(turns, [older], [])
    const messages = projectRuntimeConversationTurns(page)
    expect(messages[0].id).toBe(prompt.id)
    render(messages)
    expect(viewport.scrollTop).toBe(reading)
    render(messages, { followSentMessageId: 'older' })
    expect(viewport.scrollTop).toBe(reading)
    const accepted = appendAcceptedRuntimeConversationUser(page, prompt, 'reply', new Set())
    expect(accepted).toBe(page)
    render(messages, { followSentMessageId: prompt.id, loading: true })
    expect(viewport.scrollTop).toBe(bottom)
    scrollUp()
    render(messages, { followSentMessageId: prompt.id })
    expect(viewport.scrollTop).toBe(reading)
    const next = [...messages, { ...prompt, id: 'next' }]
    render(next, { followSentMessageId: prompt.id, loading: true })
    expect(viewport.scrollTop).toBe(reading)
    render(next, { followSentMessageId: 'next' })
    expect(viewport.scrollTop).toBe(bottom)
  })

  it.each([0, 32, 2048])('follows a late send receipt without scanning %i older prompts', size => {
    const { viewport, render, scrollUp } = setupReader()
    const turnsBeforeSend = Array.from({ length: size }, (_, i): RuntimeConversationTurn => {
      const id = String(i)
      const message = { ...prompt, id }
      return { id, status: 'done', items: [{ type: 'user_message', id, message }] }
    })
    const item = { type: 'user_message' as const, id: opening.id, message: opening }
    turnsBeforeSend.push({ id: 'live', status: 'done', items: [item] })
    const initial = hydrateRuntimeConversationTurns([], turnsBeforeSend, [])
    const history = projectRuntimeConversationTurns(initial)
    render(history)
    let reads = 0
    // Count row accesses even when a membership check never reads a message field.
    for (let i = 1; i < size - 1; i++) {
      const row = history[i]
      Object.defineProperty(history, i, {
        get() {
          reads++
          return row
        },
      })
    }
    const bottom = viewport.scrollTop
    const reading = scrollUp()
    const started = reduceRuntimeConversationTurns(initial, {
      type: 'assistant_started',
      subtaskId: 'reply',
    })
    const turns = reduceRuntimeConversationTurns(started, {
      type: 'assistant_chunk',
      subtaskId: 'reply',
      itemId: 'text',
      content: 'First words',
    })
    const streaming = projectRuntimeConversationTurns(turns)
    expect(streaming.at(-1)?.content).toBe('First words')
    render(streaming)
    expect(viewport.scrollTop).toBe(reading)
    expect(reads).toBe(0)
    const accepted = appendAcceptedRuntimeConversationUser(
      turns,
      { ...prompt, id: 'manual' },
      'reply',
      new Set(turnsBeforeSend.flatMap(turn => turn.id ?? []))
    )
    render(projectRuntimeConversationTurns(accepted))
    expect(viewport.scrollTop).toBe(bottom)
    expect(reads).toBe(0)
  })

  it.each([
    { size: 32 },
    { size: 2048 },
    { size: 2048, update: 'guidance' },
    { size: 2048, update: 'completion' },
    { size: 2048, send: true },
    { size: 2048, send: true, notice: true },
    { size: 2048, promptless: true, update: 'completion' },
    { size: 2048, promptless: true, update: 'completion', send: true },
    { size: 2048, promptless: true, update: 'guidance', send: true },
  ])(
    'pages through automated turns without scanning history %j',
    ({ size, update, promptless, send, notice }) => {
      const { viewport, render, scrollUp } = setupReader()
      const livePosition = size + 2
      function turn(position: number): RuntimeConversationTurn {
        const id = String(position)
        const message = {
          ...prompt,
          id,
          source: position === 0 ? undefined : source,
        }
        return {
          id,
          position,
          status: position === livePosition ? 'streaming' : 'done',
          items:
            position === livePosition && promptless ? [] : [{ type: 'user_message', id, message }],
        }
      }
      const initial = Array.from({ length: size }, (_, i) => turn(i + 3))
      const turns = hydrateRuntimeConversationTurns([], initial, [])
      const messages = projectRuntimeConversationTurns(turns)
      render(messages)
      const bottom = viewport.scrollTop
      const reading = scrollUp()
      let reads = 0
      // Allow the page boundary and live tail to be reconciled.
      for (const row of messages.slice(1, -3)) {
        for (const key of ['id', 'role', 'status', 'runtimeGuidance'] as const) {
          const value = row[key]
          Object.defineProperty(row, key, {
            get() {
              reads++
              return value
            },
          })
        }
      }
      const older = hydrateRuntimeConversationTurns(turns, [turn(2)], [])
      render(projectRuntimeConversationTurns(older))
      expect(viewport.scrollTop).toBe(reading)
      expect(reads).toBe(0)

      let next = hydrateRuntimeConversationTurns(older, [turn(0), turn(1)], [])
      if (update === 'completion') {
        next = reduceRuntimeConversationTurns(next, {
          type: 'assistant_done',
          subtaskId: String(livePosition),
          content: '',
        })
      }
      if (update === 'guidance') {
        next = appendRuntimeConversationGuidance(
          next,
          String(livePosition),
          { ...prompt, id: 'guidance', source, runtimeGuidance: true },
          'steer'
        )
      }
      if (send)
        next = reduceRuntimeConversationTurns(next, {
          type: 'user_added',
          message: prompt,
        })
      if (notice) {
        next = reduceRuntimeConversationTurns(next, {
          type: 'user_added',
          message: { ...prompt, id: 'notice', source },
        })
      }
      const projected = projectRuntimeConversationTurns(next)
      expect(projected[0].id).toBe('0')
      render(projected)
      expect(viewport.scrollTop).toBe(send ? bottom : reading)
      expect(reads).toBe(0)
    }
  )

  it.each(['append', 'prepend'] as const)(
    'distinguishes a first manual %s when automated guidance replaces the empty reply',
    placement => {
      const { viewport, render, scrollUp } = setupReader()
      const start = { type: 'user_message', id: opening.id, message: opening } as const
      const live = { id: 'live', status: 'streaming' as const, items: [start] }
      render(projectRuntimeConversationTurns([live]))
      const bottom = viewport.scrollTop
      const reading = scrollUp()
      const notice = { ...opening, id: 'notice', runtimeGuidance: true }
      const updated = {
        ...live,
        items: [start, { type: 'user_message' as const, id: notice.id, message: notice }],
      }
      const manual = { ...prompt, id: 'manual' }
      const human = {
        id: 'human',
        status: 'done' as const,
        items: [{ type: 'user_message' as const, id: manual.id, message: manual }],
      }
      const turns = placement === 'append' ? [updated, human] : [human, updated]
      render(projectRuntimeConversationTurns(turns))
      expect(viewport.scrollTop).toBe(placement === 'append' ? bottom : reading)
    }
  )

  it('keeps the reader in place across automated prompts and guidance until a human sends', () => {
    const { viewport, render, scrollUp, grow } = setupReader()
    const reply = { ...prompt, id: 'reply', role: 'assistant', status: 'streaming' } as const
    let messages: ConversationScrollInput['messages'] = [
      opening,
      { ...reply, id: 'empty', turnId: 'live', content: '' },
    ]
    render(messages)
    // Paging shifts the prompt as the first guidance replaces the empty reply.
    scrollUp()
    messages = [
      { ...reply, id: 'older', status: 'done' },
      opening,
      { ...prompt, id: 'first', turnId: 'live', runtimeGuidance: true },
      reply,
    ]
    render(messages)
    for (const runtimeGuidance of [false, true]) {
      const reading = scrollUp()
      const id = runtimeGuidance ? 'guidance' : 'send'
      const event = {
        ...prompt,
        id: 'notice-' + id,
        source,
        runtimeGuidance,
      }
      grow(120)
      render([...messages, event])
      expect(viewport.scrollTop).toBe(reading)
      act(() => {
        viewport.dispatchEvent(new Event('scrollend'))
      })
      grow(300)
      const continued = { ...reply, id: 'continued-' + id, content: 'More output' }
      render([...messages, { ...event, id: 'replayed-' + id }, continued])
      expect(viewport.scrollTop).toBe(reading)
      // The next transcript can omit the temporary notice while output continues.
      messages = [...messages, { ...continued, content: 'More output arrived' }]
      render(messages)
      expect(viewport.scrollTop).toBe(reading)
      const manual = { ...prompt, id, runtimeGuidance }
      messages = runtimeGuidance
        ? [...messages, manual, { ...event, id: 'batched' }]
        : [...messages, manual]
      render(messages)
      expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight)
    }
  })
})

it('offers a jump after restoring a reader and follows a growing bottom during the jump', () => {
  const key = 'restore-reading'
  cacheConversationScrollSnapshot(key, { pinnedToBottom: false, distanceFromBottomPx: 600 })
  const requestFrame = vi.fn((_callback: FrameRequestCallback) => 1)
  vi.stubGlobal('requestAnimationFrame', requestFrame)
  vi.stubGlobal('performance', { now: () => 0 })
  const viewport = document.createElement('div')
  let height = 1600
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => height },
    scrollTo: {
      value: ({ top, behavior }: ScrollToOptions) => {
        if (behavior !== 'smooth') viewport.scrollTop = top ?? 0
      },
    },
  })
  const input: ConversationScrollInput = {
    messages: [{ id: 'reply', role: 'assistant', content: 'Done', status: 'done', createdAt: '' }],
    scrollRef: { current: viewport },
  }
  const state = createConversationScrollState(key, input)
  const dispose = state.subscribe(() => {})
  state.update(input, {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: null },
    owner: { lease: null },
  })
  expect(viewport.scrollTop).toBe(600)
  expect(state.getSnapshot().showScrollButton).toBe(true)

  state.handleScrollToBottom()
  expect(state.getSnapshot().showScrollButton).toBe(false)
  requestFrame.mock.lastCall?.[0](100)
  expect(viewport.scrollTop).toBeGreaterThan(600)
  expect(viewport.scrollTop).toBeLessThan(1200)
  const beforeGrowth = viewport.scrollTop
  state.endInput()
  height += 300
  state.handleContentLayoutChange()
  requestFrame.mock.lastCall?.[0](116)
  expect(viewport.scrollTop).toBeGreaterThan(beforeGrowth)
  expect(viewport.scrollTop - beforeGrowth).toBeLessThan(300)
  requestFrame.mock.lastCall?.[0](260)
  expect(viewport.scrollTop).toBe(1500)
  expect(getConversationScrollSnapshot(key)?.pinnedToBottom).toBe(true)
  dispose()
  evictConversationViewport(key)
})

it.each(['message-item', null] as const)('restores same-height anchor for %s', itemId => {
  const key = 'restore-windowed-reader'
  const snapshot = {
    pinnedToBottom: false,
    distanceFromBottomPx: 600,
    anchor: {
      messageId: 'reply',
      itemId,
      chunkIndex: '3',
      anchorIndex: 0,
      text: 'Saved paragraph',
      textOffset: null,
      offsetFromScrollerTop: 12,
    },
  }
  cacheConversationScrollSnapshot(key, snapshot)
  const viewport = document.createElement('div')
  viewport.innerHTML = `
    <div data-message-row data-index="0">
      <div data-message-id="reply">
        <div data-runtime-item-id="message-item">
          <div data-markdown-chunk-index="2"><p data-scroll-anchor>Other paragraph</p></div>
          <div data-markdown-chunk-index="3" data-markdown-window-placeholder>Saved paragraph</div>
        </div>
        <div data-runtime-item-id="other-item">
          <div data-markdown-chunk-index="3"><p data-scroll-anchor>Other item</p></div>
        </div>
      </div>
    </div>`
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 3200 },
  })
  const readViewport = vi.fn(() => new DOMRect(0, 50, 600, 400))
  viewport.getBoundingClientRect = readViewport
  const chunk = viewport.querySelector<HTMLElement>(
    '[data-runtime-item-id="message-item"] [data-markdown-chunk-index="3"]'
  )!
  const precedingChunk = viewport.querySelector<HTMLElement>('[data-markdown-chunk-index="2"]')!
  const otherItemChunk = viewport.querySelector<HTMLElement>(
    '[data-runtime-item-id="other-item"] [data-markdown-chunk-index="3"]'
  )!
  chunk.getBoundingClientRect = () => new DOMRect(0, 50 + 1800 - viewport.scrollTop, 600, 800)
  const input: ConversationScrollInput = {
    messages: [
      {
        id: 'reply',
        role: 'assistant',
        content: snapshot.anchor.text,
        status: 'done',
        createdAt: '',
      },
    ],
    scrollRef: { current: viewport },
  }
  const state = createConversationScrollState(key, input)
  const dispose = state.subscribe(() => {})
  state.update(input, {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: null },
    owner: { lease: null },
  })
  expect(viewport.scrollTop).toBe(1800)

  const port = createMessageListViewportPort()
  const scope = createMarkdownWindowingScope(input.scrollRef, (element, materialized) =>
    port.chunkLayout(scope, element, materialized)
  )
  const onLayoutChange = vi.fn(state.handleVirtualLayoutChange)
  const release = port.attach(viewport)
  try {
    port.update({
      scope,
      virtual: true,
      ready: true,
      layoutKey: 'layout',
      layoutWidth: 600,
      layoutPropertiesKey: 'properties',
      measurementKey: null,
      measurementLayout: { key: 'layout', messages: new Map() },
      virtualizer: { options: { enabled: true } } as ConversationVirtualizer,
      rows: [{ key: 'reply', index: 0, start: 0, end: 3200, size: 3200, lane: 0 }],
      totalSize: 3200,
      scrollElementRef: input.scrollRef,
      measureRow: vi.fn(),
      measureRows: vi.fn(),
      onLayoutChange,
    })
    // An earlier Markdown commit already reconciled this native scroll height.
    scope.onChunkLayout(precedingChunk)
    expect(viewport.scrollTop).toBe(1800)
    // The placeholder cannot provide a semantic anchor yet. Native scrollend
    // must not replace the saved one with an unrelated visible position.
    state.endInput()
    expect(getConversationScrollSnapshot(key)).toEqual(snapshot)

    // A queued materialization that is no longer rendered must not be replayed.
    onLayoutChange.mockClear()
    scope.onChunkLayout(chunk, true)
    expect(onLayoutChange).not.toHaveBeenCalled()

    chunk.removeAttribute('data-markdown-window-placeholder')
    chunk.innerHTML = '<p data-scroll-anchor>Saved paragraph</p>'
    const paragraph = chunk.querySelector<HTMLElement>('[data-scroll-anchor]')!
    paragraph.getBoundingClientRect = () => new DOMRect(0, 50 + 1880 - viewport.scrollTop, 600, 24)
    // Materialization of a different chunk cannot own this reading anchor.
    readViewport.mockClear()
    scope.onChunkLayout(precedingChunk, true)
    scope.onChunkLayout(otherItemChunk, true)
    expect(viewport.scrollTop).toBe(1800)
    expect(readViewport).not.toHaveBeenCalled()
    scope.onChunkLayout(chunk, true)
    expect(viewport.scrollHeight).toBe(3200)
    expect(viewport.scrollTop).toBe(1868)
    expect(paragraph.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(12)
    state.endInput()
    expect(getConversationScrollSnapshot(key)).toEqual(snapshot)

    onLayoutChange.mockClear()
    // Ordinary same-height chunks still use the range deduplication.
    scope.onChunkLayout(chunk)
    expect(onLayoutChange).not.toHaveBeenCalled()
  } finally {
    release()
    dispose()
    evictConversationViewport(key)
  }
})

it.each([
  [0, 0],
  [24, 0],
  [24, 24],
])('persists rewritten Markdown with %ipx growth and %ipx movement', async (delta, shift) => {
  const key = 'streaming-math-reader'
  let height = 1600
  let top = 614
  const viewport = document.body.appendChild(document.createElement('div'))
  viewport.innerHTML = '<div data-message-id="reply"><p data-scroll-anchor>Read $x</p></div>'
  const paragraph = viewport.querySelector('p')!
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => height },
  })
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400)
  paragraph.getBoundingClientRect = () => new DOMRect(0, top - viewport.scrollTop, 600, 24)
  const input: ConversationScrollInput = {
    messages: [
      { id: 'reply', role: 'assistant', content: 'Read $x', status: 'streaming', createdAt: '' },
    ],
    scrollRef: { current: viewport },
  }
  const state = createConversationScrollState(key, input)
  const dispose = state.subscribe(() => {})
  try {
    state.update(input, {
      scrollRef: input.scrollRef,
      externalScrollInteractionRef: undefined,
      contentRef: { current: viewport },
      virtualizerRef: { current: null },
      owner: { lease: null },
    })
    viewport.scrollTop = 600
    state.markInput(new WheelEvent('wheel', { deltaY: -600 }))
    state.scroll()
    state.endInput()
    expect(getConversationScrollSnapshot(key)?.anchor?.text).toBe('Read $x')

    // Closing the math delimiter can coincide with reflow above the same paragraph.
    height += delta
    top += shift
    paragraph.innerHTML = 'Read <span>x</span>'
    state.handleContentLayoutChange()
    // Leave before any further scrollend. The deferred cleanup persists the last snapshot.
    dispose()
    await Promise.resolve()
    const saved = getConversationScrollSnapshot(key)!
    expect(saved.anchor?.text).toBe('Read x')
    viewport.scrollTop = 550
    expect(restoreConversationAnchor(viewport, saved)).toBe(true)
    expect(viewport.scrollTop).toBe(600 + shift)
  } finally {
    viewport.remove()
    evictConversationViewport(key)
  }
})

it.each(['done', 'streaming'] as const)('restores the visible %s tail in one commit', status => {
  const viewport = document.createElement('div')
  const content = viewport.appendChild(document.createElement('div'))
  const disconnect = vi.fn()
  let notifyResize: () => void = () => {
    throw new Error('The scroll owner did not observe layout')
  }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback
      }
      observe() {}
      disconnect = disconnect
    }
  )
  let scrollHeight = 1603
  let virtualSize = 1602
  const readScrollHeight = vi.fn(() => scrollHeight)
  Object.defineProperties(viewport, {
    clientHeight: { value: 643 },
    scrollHeight: { get: readScrollHeight },
  })
  viewport.scrollTop = 960
  const range = { endIndex: 0 }
  const virtualizer = {
    options: { count: 2, scrollMargin: 1 },
    range,
    getTotalSize: () => virtualSize,
    cancelScroll: vi.fn(),
  } as unknown as ConversationVirtualizer
  const input: ConversationScrollInput = {
    messages: [
      {
        id: 'reply',
        role: 'assistant',
        content: 'Done',
        status,
        createdAt: '',
      },
    ],
    scrollRef: { current: viewport },
  }
  const state = createConversationScrollState(null, input)
  const ports = {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: virtualizer },
    owner: { lease: null },
  }
  const dispose = state.subscribe(() => {})
  state.update(input, ports)
  const releaseContent = state.bindContent(content, ports)

  // An unmeasured overscan row temporarily contributes a tall Markdown placeholder.
  scrollHeight = 1691
  notifyResize()
  expect(viewport.scrollTop).toBe(960)

  // On reopen, the last row's Markdown expands before the cached size updates.
  range.endIndex = 1
  state.handleVirtualLayoutChange()
  expect(viewport.scrollTop).toBe(1048)
  virtualSize = 1690
  notifyResize()
  expect(viewport.scrollTop).toBe(1048)
  readScrollHeight.mockClear()
  state.handleVirtualLayoutChange({ materializedChunk: content })
  expect(readScrollHeight).not.toHaveBeenCalled()
  releaseContent()
  expect(disconnect).toHaveBeenCalledOnce()
  dispose()
})

it('skips intermediate virtual rows when jumping more than two viewports to the end', () => {
  const viewport = document.createElement('div')
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 20000 },
    scrollTo: {
      value: ({ top, behavior }: ScrollToOptions) => {
        if (behavior !== 'smooth') viewport.scrollTop = top ?? 0
      },
    },
  })
  const input: ConversationScrollInput = {
    messages: [{ id: 'tail', role: 'assistant', content: 'Done', status: 'done', createdAt: '' }],
    scrollRef: { current: viewport },
  }
  const engine = {
    options: { count: 100, scrollMargin: 0, overscan: 2 },
    range: { endIndex: 4 },
    getTotalSize: () => viewport.scrollHeight,
    setOptions: vi.fn(),
    cancelScroll: vi.fn(),
  } as unknown as ConversationVirtualizer
  const state = createConversationScrollState(null, input)
  const dispose = state.subscribe(() => {})
  state.update(input, {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: engine },
    owner: { lease: null },
  })
  state.markInput(new WheelEvent('wheel', { deltaY: -18000 }))
  viewport.scrollTop = 1600
  state.scroll()
  state.endInput()
  expect(state.getSnapshot().showScrollButton).toBe(true)

  state.handleScrollToBottom()
  expect(viewport.scrollTop).toBe(19600)
  expect(state.getSnapshot()).toMatchObject({ showScrollButton: false, virtualAnchorToEnd: true })
  dispose()
})

it('retargets native follow on layout changes and ignores earlier scrollend events', () => {
  let nextFrameId = 0
  const requestFrame = vi.fn((_callback: FrameRequestCallback) => ++nextFrameId)
  const cancelFrame = vi.fn()
  vi.stubGlobal('requestAnimationFrame', requestFrame)
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  const viewport = document.createElement('div')
  let scrollHeight = 640
  const readScrollHeight = vi.fn(() => scrollHeight)
  const scrollTo = vi.fn(({ top, behavior }: ScrollToOptions) => {
    if (behavior !== 'smooth') viewport.scrollTop = top ?? 0
  })
  Object.defineProperties(viewport, {
    clientHeight: { value: 640 },
    scrollHeight: { get: readScrollHeight },
    scrollTo: { value: scrollTo },
  })
  const message = {
    id: 'reply',
    role: 'assistant',
    content: 'Start',
    status: 'done',
    createdAt: '',
  } as const
  const input = { messages: [message], scrollRef: { current: viewport } }
  const ports = {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: null },
    virtualizerRef: { current: null },
    owner: { lease: null },
  }
  const state = createConversationScrollState(null, input)
  const notify = () => {}
  const dispose = state.subscribe(notify)
  state.update(input, ports)
  scrollHeight = 2000
  state.update(
    { ...input, messages: [{ ...message, content: 'Start and continue', status: 'streaming' }] },
    ports
  )
  expect(requestFrame).toHaveBeenCalledOnce()
  readScrollHeight.mockClear()
  // Native scroll and row measurement can arrive before the queued stream layout.
  state.scroll()
  state.handleVirtualLayoutChange()
  expect(readScrollHeight).not.toHaveBeenCalled()
  expect(scrollTo).not.toHaveBeenCalled()
  expect(requestFrame).toHaveBeenCalledOnce()
  requestFrame.mock.lastCall?.[0](16)
  expect(readScrollHeight).toHaveBeenCalledOnce()
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 1360, behavior: 'smooth' })
  expect(state.getSnapshot().virtualAnchorToEnd).toBe(false)

  const readOffset = vi.spyOn(viewport, 'scrollTop', 'get')
  viewport.scrollTop = 900
  state.scroll()
  expect(readOffset).not.toHaveBeenCalled()
  readOffset.mockRestore()

  scrollHeight += 100
  state.handleVirtualLayoutChange()
  requestFrame.mock.lastCall?.[0](32)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 1460, behavior: 'smooth' })
  viewport.scrollTop = 1360
  state.endInput()
  expect(state.getSnapshot().showScrollButton).toBe(false)
  viewport.scrollTop = 1460
  state.endInput()
  expect(state.getSnapshot().showScrollButton).toBe(false)

  scrollHeight += 200
  // Without a queued layout, native scroll keeps following immediately.
  state.scroll()
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 1660, behavior: 'smooth' })
  state.handleVirtualLayoutChange()
  const pendingFrameId = nextFrameId
  state.markInput(new WheelEvent('wheel', { deltaY: -40 }))
  expect(cancelFrame).toHaveBeenCalledWith(pendingFrameId)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 1460, behavior: 'instant' })
  expect(state.getSnapshot().mode).toBe('read')
  dispose()
})

it('restores the bottom immediately after width changes even while streaming', () => {
  const motion = { matches: false }
  vi.stubGlobal('matchMedia', () => motion)
  let nextFrameId = 0
  const requestFrame = vi.fn((_callback: FrameRequestCallback) => ++nextFrameId)
  const cancelFrame = vi.fn()
  vi.stubGlobal('requestAnimationFrame', requestFrame)
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  let notifyResize: () => void = () => {
    throw new Error('The scroll owner did not observe layout')
  }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback
      }
      observe() {}
      disconnect() {}
    }
  )
  const viewport = document.createElement('div')
  const content = viewport.appendChild(document.createElement('div'))
  let width = 736
  let scrollHeight = 640
  const scrollTo = vi.fn(({ top, behavior }: ScrollToOptions) => {
    if (behavior !== 'smooth') viewport.scrollTop = top ?? 0
  })
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    clientHeight: { value: 640 },
    scrollHeight: { get: () => scrollHeight },
    scrollTo: { value: scrollTo },
  })
  const message = {
    id: 'reply',
    role: 'assistant',
    content: 'Start',
    status: 'streaming',
    createdAt: '',
  } as const
  const input = { messages: [message], scrollRef: { current: viewport } }
  const ports = {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: content },
    virtualizerRef: { current: null },
    owner: { lease: null },
  }
  const state = createConversationScrollState(null, input)
  const dispose = state.subscribe(() => {})
  state.update(input, ports)
  const releaseContent = state.bindContent(content, ports)

  scrollHeight = 2000
  state.update({ ...input, messages: [{ ...message, content: 'Start and continue' }] }, ports)
  state.handleVirtualLayoutChange()
  expect(requestFrame).not.toHaveBeenCalled()
  notifyResize()
  expect(requestFrame).not.toHaveBeenCalled()
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 1360, behavior: 'smooth' })

  // A native width observation can arrive before the virtual list finishes its
  // new row measurements. Cancel the old smooth target and its queued retarget.
  scrollHeight += 100
  notifyResize()
  expect(requestFrame).toHaveBeenCalledOnce()
  const pendingFrameId = nextFrameId
  width = 420
  scrollHeight = 3200
  notifyResize()
  expect(cancelFrame).toHaveBeenCalledWith(pendingFrameId)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 2560, behavior: 'instant' })
  expect(viewport.scrollTop).toBe(2560)

  // The completed geometry batch is authoritative even when its scroll viewport
  // width has already been observed.
  scrollHeight = 3400
  state.handleVirtualLayoutChange('resize')
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 2760, behavior: 'instant' })
  expect(viewport.scrollTop).toBe(2760)
  expect(state.getSnapshot().mode).toBe('follow')

  scrollHeight += 200
  const previousFrameCount = requestFrame.mock.calls.length
  state.update(
    {
      ...input,
      messages: [{ ...message, content: 'Start and continue again' }],
    },
    ports
  )
  expect(requestFrame).toHaveBeenCalledTimes(previousFrameCount)
  notifyResize()
  expect(requestFrame).toHaveBeenCalledTimes(previousFrameCount)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 2960, behavior: 'smooth' })
  // A preference change must apply to the next retarget without remounting.
  motion.matches = true
  scrollHeight += 100
  notifyResize()
  requestFrame.mock.lastCall?.[0](48)
  expect(viewport.scrollTop).toBe(3060)

  // The native scroll event establishes touch direction after the input event.
  motion.matches = false
  state.markInput(new Event('touchmove'))
  scrollTo.mockClear()
  scrollHeight += 60
  notifyResize()
  viewport.scrollTop -= 40
  state.scroll()
  expect(state.getSnapshot().mode).toBe('read')
  expect(scrollTo).not.toHaveBeenCalled()
  releaseContent()
  dispose()
})

it('notifies scroll intent reset on user input and jump-to-bottom and marks smooth follow writes non-instant', () => {
  let nextFrameId = 1
  const requestFrame = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation(() => nextFrameId++)
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  let notifyResize = () => {}
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback
      }
      observe() {}
      disconnect() {}
    }
  )
  const viewport = document.createElement('div')
  const content = viewport.appendChild(document.createElement('div'))
  let scrollHeight = 2000
  viewport.scrollTop = 1360
  Object.defineProperties(viewport, {
    clientWidth: { value: 736 },
    clientHeight: { value: 640 },
    scrollHeight: { get: () => scrollHeight },
    scrollTo: {
      value: vi.fn(({ top, behavior }: ScrollToOptions) => {
        if (behavior !== 'smooth') viewport.scrollTop = top ?? 0
      }),
    },
  })
  const intentResets = vi.fn()
  const writes: Array<{ source: number; instant: boolean }> = []
  const stopIntent = observeConversationScrollIntentReset(viewport, intentResets)
  const stopWrites = observeConversationScrollWrites(viewport, event => {
    writes.push({ source: event.source, instant: event.instant })
  })
  const message = {
    id: 'reply',
    role: 'assistant',
    content: 'Start',
    status: 'streaming',
    createdAt: '',
  } as const
  const input = { messages: [message], scrollRef: { current: viewport } }
  const ports = {
    scrollRef: input.scrollRef,
    externalScrollInteractionRef: undefined,
    contentRef: { current: content },
    virtualizerRef: { current: null },
    owner: { lease: null },
  }
  const state = createConversationScrollState(null, input)
  const dispose = state.subscribe(() => {})
  state.update(input, ports)
  const releaseContent = state.bindContent(content, ports)

  // Smooth follow records a non-instant controllerBottom write.
  scrollHeight = 2600
  state.update({ ...input, messages: [{ ...message, content: 'Start and continue' }] }, ports)
  notifyResize()
  requestFrame.mock.lastCall?.[0](16)
  expect(writes).toContainEqual({
    source: CONVERSATION_SCROLL_WRITE_SOURCE.controllerBottom,
    instant: false,
  })

  // User wheel input and jump-to-bottom both immediately notify intent reset,
  // even when the viewport is already at the bottom.
  state.markInput(new WheelEvent('wheel', { deltaY: -40 }))
  expect(intentResets).toHaveBeenCalledTimes(1)
  viewport.scrollTop = scrollHeight - 640
  state.handleScrollToBottom()
  expect(intentResets).toHaveBeenCalledTimes(2)

  stopIntent()
  stopWrites()
  releaseContent()
  dispose()
})
