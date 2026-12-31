// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  getConversationDiagnosticContext,
  getConversationDiagnosticScroller,
  getConversationDiagnosticWheelInput,
  getConversationDiagnosticsSnapshot,
  isConversationDiagnosticsEnabled,
  recordConversationDiagnostic,
  recordConversationScrollDiagnostic,
  recordComponentRenderDiagnostic,
  resetConversationDiagnosticsForTest,
  setComponentRenderDiagnosticPhase,
  startComponentRenderDiagnosticCapture,
  startConversationDiagnosticCapture,
  stopComponentRenderDiagnosticCapture,
} from './conversationDiagnostics'

describe('conversation diagnostics', () => {
  beforeEach(() => resetConversationDiagnosticsForTest())
  afterEach(() => vi.restoreAllMocks())

  test('counts component bodies only inside explicit capture phases without enabling reader probes', () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    recordComponentRenderDiagnostic('tool-blocks-display')
    setComponentRenderDiagnosticPhase('idle-start')
    expect(stopComponentRenderDiagnosticCapture()).toBeNull()

    startComponentRenderDiagnosticCapture()
    expect(isConversationDiagnosticsEnabled()).toBe(false)
    recordComponentRenderDiagnostic('tool-blocks-display')
    setComponentRenderDiagnosticPhase('concurrent-pending-start')
    recordComponentRenderDiagnostic('desktop-workbench-pane-model', false)
    recordComponentRenderDiagnostic('desktop-workbench-pane-model', true)
    recordComponentRenderDiagnostic('buffered-chat-input')
    recordComponentRenderDiagnostic('chat-input')
    recordComponentRenderDiagnostic('model-selector')
    recordComponentRenderDiagnostic('assistant-message')
    now += 17_000
    recordComponentRenderDiagnostic('assistant-message')
    setComponentRenderDiagnosticPhase('concurrent-pending-end')
    recordComponentRenderDiagnostic('assistant-message')

    const snapshot = stopComponentRenderDiagnosticCapture()!
    expect(snapshot.complete).toBe(false)
    expect(snapshot.phases).toHaveLength(1)
    expect(snapshot.phases[0]).toMatchObject({
      phase: 'concurrent-pending',
      startedAtMs: 100,
      endedAtMs: 17_100,
      components: {
        'desktop-workbench-pane-model': {
          renderCount: 2,
          presentationActiveRenderCount: 1,
          presentationInactiveRenderCount: 1,
        },
        'buffered-chat-input': { renderCount: 1 },
        'chat-input': { renderCount: 1 },
        'model-selector': { renderCount: 1 },
        'assistant-message': { renderCount: 2 },
        'tool-blocks-display': { renderCount: 0 },
      },
    })
    expect(getConversationDiagnosticsSnapshot()).toBeNull()
    expect(isConversationDiagnosticsEnabled()).toBe(false)
    recordComponentRenderDiagnostic('assistant-message')
    expect(stopComponentRenderDiagnosticCapture()).toBeNull()
  })

  test('bounds capture to fixed phases and labels and preserves incomplete phase evidence', () => {
    startComponentRenderDiagnosticCapture()
    for (let index = 0; index < 1000; index++) {
      setComponentRenderDiagnosticPhase('private-message-id-start')
      recordComponentRenderDiagnostic('private transcript' as never)
    }
    for (const phase of ['idle', 'single-task', 'concurrent-conversation', 'concurrent-pending']) {
      setComponentRenderDiagnosticPhase(`${phase}-start`)
      for (let index = 0; index < 500; index++) {
        setComponentRenderDiagnosticPhase(`${phase}-start`)
        recordComponentRenderDiagnostic('message-list')
        recordComponentRenderDiagnostic('__proto__' as never)
      }
      setComponentRenderDiagnosticPhase(`${phase}-end`)
    }
    const snapshot = stopComponentRenderDiagnosticCapture()!
    expect(snapshot.complete).toBe(true)
    expect(snapshot.phases).toHaveLength(4)
    for (const phase of snapshot.phases) {
      expect(Object.keys(phase.components)).toHaveLength(19)
      expect(phase.components['message-list']).toEqual({
        renderCount: 500,
        presentationActiveRenderCount: 0,
        presentationInactiveRenderCount: 0,
      })
    }
    const single = snapshot.phases.find(phase => phase.phase === 'single-task')!
    expect(single.renderOffsetsMs?.['message-list']).toHaveLength(64)
    expect(snapshot.phases[0].renderOffsetsMs).toBeUndefined()
    expect(JSON.stringify(snapshot)).not.toMatch(/private|transcript|__proto__/)

    startComponentRenderDiagnosticCapture()
    setComponentRenderDiagnosticPhase('single-task-start')
    recordComponentRenderDiagnostic('message-list')
    expect(stopComponentRenderDiagnosticCapture()).toMatchObject({
      complete: false,
      phases: [{ phase: 'single-task', endedAtMs: null }],
    })
  })

  test('records only around reader interaction and extends capture on new input', () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    recordConversationDiagnostic('scroll-position', { scrollTop: 10 })
    expect(getConversationDiagnosticsSnapshot()).toBeNull()

    startConversationDiagnosticCapture()
    now += 9_000
    recordConversationDiagnostic('scroll-position', { scrollTop: 20 })
    startConversationDiagnosticCapture()
    now += 9_000
    expect(isConversationDiagnosticsEnabled()).toBe(true)
    recordConversationDiagnostic('scroll-position', { scrollTop: 30 })
    now += 1_001
    expect(isConversationDiagnosticsEnabled()).toBe(false)
    recordConversationDiagnostic('scroll-position', { scrollTop: 40 })
    expect(
      getConversationDiagnosticsSnapshot()?.events.map(event => event.details.scrollTop)
    ).toEqual([20, 30])
  })

  test('retains bounded chronological events and returns independent snapshots', () => {
    startConversationDiagnosticCapture()
    for (let index = 0; index < 425; index++) {
      recordConversationDiagnostic('virtual-measurement', { rowIndex: index })
    }
    const snapshot = getConversationDiagnosticsSnapshot()!
    expect(snapshot.events).toHaveLength(400)
    expect(snapshot.droppedEventCount).toBe(25)
    expect(snapshot.events[0].sequence).toBe(26)
    expect(snapshot.events[399].details.rowIndex).toBe(424)
    snapshot.events[0].details.rowIndex = -99
    expect(getConversationDiagnosticsSnapshot()?.events[0].details.rowIndex).toBe(25)
  })

  test('keeps latest wheel direction per viewport without accumulating duplicate input', () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const first = document.createElement('div')
    const second = document.createElement('div')
    expect(getConversationDiagnosticWheelInput(first)).toEqual({
      lastWheelDeltaY: null,
      lastWheelAgeMs: null,
    })
    startConversationDiagnosticCapture()
    recordConversationScrollDiagnostic('scroll-input', first, { deltaY: -82 })
    recordConversationScrollDiagnostic('scroll-input', first, { deltaY: -82 })
    recordConversationScrollDiagnostic('scroll-input', second, { deltaY: 56 })
    now += 16
    recordConversationScrollDiagnostic('scroll-position', first, {
      deltaY: 900,
    })
    recordConversationScrollDiagnostic('scroll-input', first, { deltaY: NaN })
    expect(getConversationDiagnosticWheelInput(first)).toEqual({
      lastWheelDeltaY: -82,
      lastWheelAgeMs: 16,
    })
    expect(getConversationDiagnosticWheelInput(second).lastWheelDeltaY).toBe(56)
    resetConversationDiagnosticsForTest()
    expect(getConversationDiagnosticWheelInput(first).lastWheelDeltaY).toBeNull()
  })

  test('never retains message content, paths, identifiers, or non-finite values', () => {
    startConversationDiagnosticCapture()
    recordConversationDiagnostic('markdown-layout', {
      content: 'private transcript',
      path: '/private/workspace',
      messageId: 'private-message-id',
      scrollerId: 1,
      height: 123.456,
      rendered: true,
      retainedHeight: null,
      width: Infinity,
      contentLength: 'private transcript',
      rowIndex: NaN,
    })
    expect(getConversationDiagnosticsSnapshot()?.events[0].details).toEqual({
      scrollerId: 1,
      height: 123.46,
      rendered: true,
      retainedHeight: null,
    })
  })

  test('retains bounded script attribution without raw URLs, DOM labels or message text', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
    startConversationDiagnosticCapture()
    recordConversationDiagnostic('search-slow-script', {
      sourceAsset: 'tooltip-abc12345.js',
      sourceFunctionName: 'captureUserViewportAnchor',
      invokerType: 'event-listener',
      sourceCharPosition: 123,
      sourceURL: 'https://example.test/assets/tooltip-abc12345.js?token=private',
      invoker: 'INPUT#private.onkeydown',
      content: 'private transcript',
    })
    recordConversationDiagnostic('search-slow-script', {
      sourceAsset: '/private/workspace/bundle.js',
      sourceFunctionName: '<input private>',
      invokerType: 'private DOM label',
    })
    recordConversationDiagnostic('markdown-layout', {
      sourceAsset: 'tooltip-abc12345.js',
      sourceFunctionName: 'captureUserViewportAnchor',
    })
    const snapshot = getConversationDiagnosticsSnapshot()!
    expect(snapshot.events.map(event => event.details)).toEqual([
      {
        sourceAsset: 'tooltip-abc12345.js',
        sourceFunctionName: 'captureUserViewportAnchor',
        invokerType: 'event-listener',
        sourceCharPosition: 123,
      },
      {},
      {},
    ])
    expect(JSON.stringify(snapshot)).not.toMatch(/private|https:|onkeydown/)
  })

  test('correlates externally scrolled rows, Markdown, and anchors with their visible viewport', () => {
    const viewport = document.createElement('div')
    viewport.dataset.scrollOrigin = 'top'
    viewport.className = 'overflow-y-auto'
    viewport.innerHTML =
      '<div data-scroll-origin="bottom" class="overflow-visible"><article data-index="7"><div data-markdown-window-chunk><p data-scroll-anchor>Private text</p></div></article></div>'
    const inner = viewport.firstElementChild!
    const row = inner.firstElementChild!
    const chunk = row.firstElementChild!
    const anchor = chunk.firstElementChild!
    const viewportContext = getConversationDiagnosticContext(viewport)

    expect(getConversationDiagnosticScroller(chunk)).toBe(viewport)
    expect(getConversationDiagnosticContext(inner).scrollerId).toBe(viewportContext.scrollerId)
    for (const element of [row, chunk, anchor]) {
      expect(getConversationDiagnosticContext(element)).toEqual({
        scrollerId: viewportContext.scrollerId,
        rowIndex: 7,
      })
    }
    const otherViewport = document.createElement('div')
    otherViewport.dataset.scrollOrigin = 'top'
    expect(getConversationDiagnosticContext(otherViewport).scrollerId).not.toBe(
      viewportContext.scrollerId
    )
  })

  test('keeps an independent nested scrolling viewport distinct from its outer viewport', () => {
    const outer = document.createElement('div')
    outer.dataset.scrollOrigin = 'top'
    outer.innerHTML =
      '<div data-scroll-origin="top" class="overflow-y-auto"><article data-index="3"><p>Text</p></article></div>'
    const inner = outer.firstElementChild!
    const paragraph = inner.querySelector('p')!

    expect(getConversationDiagnosticScroller(paragraph)).toBe(inner)
    expect(getConversationDiagnosticContext(paragraph)).toEqual({
      scrollerId: getConversationDiagnosticContext(inner).scrollerId,
      rowIndex: 3,
    })
    expect(getConversationDiagnosticContext(inner).scrollerId).not.toBe(
      getConversationDiagnosticContext(outer).scrollerId
    )
  })

  test('recognizes inline visible overflow and respects an independent inline scroll override', () => {
    const outer = document.createElement('div')
    outer.dataset.scrollOrigin = 'top'
    outer.innerHTML =
      '<div data-scroll-origin="bottom" style="overflow-y: visible"><p>Text</p></div>'
    const inner = outer.firstElementChild as HTMLElement
    const paragraph = inner.firstElementChild!

    expect(getConversationDiagnosticScroller(paragraph)).toBe(outer)
    inner.className = 'overflow-visible'
    inner.style.overflowY = 'auto'
    expect(getConversationDiagnosticScroller(paragraph)).toBe(inner)
  })

  test('resolves diagnostic ownership without computed styles or layout reads', () => {
    const viewport = document.createElement('div')
    viewport.dataset.scrollOrigin = 'top'
    viewport.innerHTML =
      '<div data-scroll-origin="bottom" class="overflow-y-visible"><p>Text</p></div>'
    const paragraph = viewport.querySelector('p')!
    const computedStyle = vi.spyOn(window, 'getComputedStyle')
    const layoutRead = vi.spyOn(viewport, 'getBoundingClientRect')

    expect(getConversationDiagnosticScroller(paragraph)).toBe(viewport)
    expect(getConversationDiagnosticContext(paragraph).scrollerId).toBeGreaterThan(0)
    expect(computedStyle).not.toHaveBeenCalled()
    expect(layoutRead).not.toHaveBeenCalled()
    expect(getConversationDiagnosticScroller(null)).toBeNull()
    expect(getConversationDiagnosticContext(null)).toEqual({
      scrollerId: 0,
      rowIndex: -1,
    })
  })
})
