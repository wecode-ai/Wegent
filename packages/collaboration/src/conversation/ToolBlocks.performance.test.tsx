// @vitest-environment jsdom
import {
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import type { RuntimeConversationTurn } from '@wegent/chat-core/runtime-conversation'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createSubagentCollector } from './blocks/subagentTurns'
import { SubagentAvatar } from './avatars/SubagentAvatar'
import { getDisplayProcessingBlocks } from './assistantMessagePresentation'
import { SubagentOverviewProvider } from './blocks/SubagentSummary'
import { SubagentTurnGraph } from './blocks/SubagentBlockItem'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import { ToolInteractionServicesProvider } from './ToolInteractionServices'
import { ConversationTranslationProvider } from './ConversationTranslation'
import { AssistantMessage, BatchedAssistantMessageContext } from './AssistantMessage'
import { browserMarkdownServices } from '../markdown/MarkdownServices'
import { MainComposerActionContext } from './mainComposerAction'
import * as presentation from './assistantMessagePresentation'
import * as diagnostics from './conversationDiagnostics'
import * as references from './codexReferences'
import { ToolBlocksDisplay } from './blocks/ToolBlocksDisplay'
import { getMessageLayoutSignature } from './messagePretextLayout'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import * as activity from './blocks/ProcessingActivity'
import * as labels from './blocks/toolBlockLabels'
import * as details from './blocks/ToolBlockDetails'
import * as duration from './blocks/processingDuration'
import * as summary from './blocks/useProcessingSummaryDuration'
import type { ToolBlock } from './blocks/types'

let container: HTMLDivElement
let root: Root
const translate = createCollaborationTranslator('en')

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-04T15:41:00Z'))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function render(children: ReactNode) {
  act(() =>
    root.render(
      <ConversationTranslationProvider translate={translate}>
        {children}
      </ConversationTranslationProvider>
    )
  )
}

function advance(ms: number) {
  // Separate ticks reproduce browser tasks instead of batching an entire second into one render.
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    act(() => vi.advanceTimersByTime(100))
  }
}

function tool(status: ToolBlock['status'] = 'done'): ToolBlock {
  return {
    id: 'command',
    subtaskId: 1,
    type: 'tool',
    toolName: 'bash',
    toolInput: { command: 'sh -lc "printf result"' },
    toolOutput: 'result',
    status,
    createdAt: Date.now() - 5000,
    ...(status === 'done' ? { completedAt: Date.now() } : {}),
  }
}

it('invalidates replaced blocks without walking hidden tool results to measure a row', () => {
  const output = {
    get contents() {
      throw new Error('read hidden payload')
    },
  }
  const block = { ...tool(), toolOutput: output }
  const message: WorkbenchMessage = {
    id: 'reply',
    role: 'assistant',
    status: 'done',
    content: '',
    createdAt: new Date().toISOString(),
    blocks: [block],
  }
  const signature = getMessageLayoutSignature(message)
  expect(getMessageLayoutSignature({ ...message, blocks: [block] })).toBe(signature)
  const ordinary = { ...message, blocks: [tool()] }
  expect(getMessageLayoutSignature(structuredClone(ordinary))).toBe(
    getMessageLayoutSignature(ordinary)
  )
  const withText = (text: string) =>
    getMessageLayoutSignature({ ...message, blocks: [{ ...block, toolOutput: text }] })
  expect(withText('line')).not.toBe(withText('a\nbc'))
  const long = 'x'.repeat(4096)
  expect(withText(long + 'line')).not.toBe(withText(long + 'a\nbc'))
})

it('keeps a parallel assignment focused and selectable as the runtime assigns its thread', () => {
  const images = { identity: () => '', load: vi.fn(), download: vi.fn() }
  const open = vi.fn()
  const spawn: ToolBlock = {
    id: 'spawn-1',
    subtaskId: 1,
    type: 'tool',
    toolName: 'spawnAgent',
    toolInput: { prompt: 'Review changes' },
    status: 'streaming',
    createdAt: Date.now(),
  }
  const update = (blocks: ToolBlock[]) => {
    const message: WorkbenchMessage = {
      id: 'reply',
      role: 'assistant',
      status: 'streaming',
      content: '',
      createdAt: new Date().toISOString(),
      blocks,
      runtimeDisplayItems: blocks.map(({ id }) => ({ id, type: 'block' })),
    }
    render(
      <AssistantMessage
        message={message}
        imageServices={images}
        devices={[]}
        onOpenSubagent={open}
      />
    )
  }

  update([spawn])
  const first = container.querySelector<HTMLButtonElement>(
    '[data-testid="subagent-activity-chip"]'
  )!
  first.focus()
  act(() => first.click())
  update([
    { ...spawn, status: 'done', toolOutput: { agentId: 'thread-1' } },
    { ...spawn, id: 'spawn-2' },
  ])
  expect(document.activeElement).toBe(first)
  act(() => first.click())
  expect(open.mock.calls).toEqual([['spawn-1'], ['spawn-1']])
})

describe('processing clock render isolation', () => {
  it('updates batched Markdown in place and uses the settled reply for actions and references', async () => {
    const copy = vi.spyOn(browserMarkdownServices, 'copyText').mockResolvedValue(undefined)
    const append = vi.fn()
    const command = tool()
    let toolReads = 0
    const row: WorkbenchMessage = {
      id: 'reply',
      role: 'assistant',
      status: 'streaming',
      createdAt: new Date().toISOString(),
      content: 'Preparing',
      blocks: [
        {
          ...command,
          get type() {
            toolReads++
            return command.type
          },
        },
      ],
    }
    const reply = (message: WorkbenchMessage) => (
      <AssistantMessage
        message={message}
        isActiveTurn={message.status === 'streaming'}
        imageServices={{ identity: () => '', load: vi.fn(), download: vi.fn() }}
        devices={[]}
        onOpenWorkspaceFile={vi.fn()}
      />
    )
    const active = reply(row)
    const update = (message: WorkbenchMessage) => {
      const snapshot = { messages: [message], turns: [] }
      const batch =
        message.status === 'streaming'
          ? { getSnapshot: () => snapshot, subscribe: subscribeIdleResource }
          : null
      render(
        <MainComposerActionContext.Provider value={{ label: 'Forward', append }}>
          <BatchedAssistantMessageContext.Provider value={batch}>
            {batch ? active : reply(message)}
          </BatchedAssistantMessageContext.Provider>
        </MainComposerActionContext.Provider>
      )
    }
    const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
    update(row)
    const body = element('assistant-message-content')
    const renders = vi.spyOn(diagnostics, 'recordComponentRenderDiagnostic')
    toolReads = 0
    update({ ...row, content: 'Preparing **report**' })
    expect(body.querySelector('strong')?.textContent).toBe('report')
    expect(toolReads).toBe(0)
    expect(renders).toHaveBeenCalledWith('assistant-message')
    expect(renders).not.toHaveBeenCalledWith('assistant-message-content')
    const content = 'Prepared [report](/workspace/report.md)'
    update({ ...row, status: 'done', content })
    expect(renders).toHaveBeenCalledWith('assistant-message-content')
    expect(element('assistant-message-content')).toBe(body)
    expect(element('codex-reference-list').textContent).toContain('report')
    await act(async () => element('copy-message-button').click())
    act(() => element('forward-to-main-composer-button').click())
    expect(copy).toHaveBeenCalledWith(content)
    expect(append).toHaveBeenCalledWith(content)
  })

  it('keeps tool presentation stable while separate reasoning updates remain visible', () => {
    const summaryTiming = vi.spyOn(summary, 'useProcessingSummaryDuration')
    const countTools = vi.spyOn(activity, 'countProcessingToolCalls')
    const project = vi.spyOn(presentation, 'getAssistantRenderProjection')
    const showThinking = vi.spyOn(presentation, 'shouldShowAssistantThinkingIndicator')
    const images = { identity: () => '', load: vi.fn(), download: vi.fn() }
    const command = tool()
    const thinking = {
      id: 'reasoning',
      subtaskId: 1,
      type: 'thinking' as const,
      content: 'Checking the workspace',
      status: 'streaming' as const,
      createdAt: Date.now(),
    }
    const update = (content: string, block = command) => {
      const message: WorkbenchMessage = {
        id: 'reply',
        role: 'assistant',
        status: 'streaming',
        content: '',
        createdAt: new Date().toISOString(),
        blocks: [block, { ...thinking, content }],
        runtimeDisplayItems: [
          { id: block.id, type: 'block' },
          { id: thinking.id, type: 'block' },
        ],
        streamingThinkingContent: content,
      }
      render(<AssistantMessage message={message} imageServices={images} devices={[]} />)
    }
    update(thinking.content)
    expect(countTools).toHaveBeenCalled()
    expect(summaryTiming).toHaveBeenCalled()
    summaryTiming.mockClear()
    countTools.mockClear()
    project.mockClear()
    showThinking.mockClear()

    update('Checking the workspace and tests')
    expect(summaryTiming).not.toHaveBeenCalled()
    expect(countTools).not.toHaveBeenCalled()
    expect(project).not.toHaveBeenCalled()
    expect(showThinking).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Checking the workspace and tests')
    expect(container.textContent).not.toContain('Searched code')

    update('Checking the workspace and tests', { ...command, toolInput: { command: 'ls' } })
    expect(summaryTiming).toHaveBeenCalled()
    expect(project).toHaveBeenCalledTimes(1)
    expect(showThinking).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Searched code')
  })

  it('keeps completed tool history stable while answer text streams', () => {
    const classify = vi.spyOn(activity, 'countProcessingActivityKinds')
    const collectReferences = vi.spyOn(references, 'getAssistantReferences')
    const recordRender = vi.spyOn(diagnostics, 'recordComponentRenderDiagnostic')
    const images = { identity: () => '', load: vi.fn(), download: vi.fn() }
    const command = tool()
    const history = Array.from({ length: 179 }, (_, index) => ({
      ...command,
      id: `history-${index}`,
    }))
    const followup = [0, 1].map(index => ({ ...command, id: `followup-${index}` }))
    const update = (
      content: string,
      interleaved: boolean,
      block = command,
      includeFollowup = interleaved
    ) => {
      const blocks = [block, ...history]
      const message: WorkbenchMessage = {
        id: 'reply',
        role: 'assistant',
        status: 'streaming',
        content: interleaved ? `Earlier response\n\n${content}` : content,
        createdAt: new Date().toISOString(),
        blocks: [...blocks, ...(includeFollowup ? followup : [])],
        runtimeDisplayItems: [
          ...blocks.map(({ id }) => ({ id, type: 'block' as const })),
          ...(interleaved
            ? [
                { id: 'earlier', type: 'assistant_text' as const, content: 'Earlier response' },
                ...followup.map(({ id }) => ({ id, type: 'block' as const })),
              ]
            : includeFollowup
              ? followup.map(({ id }) => ({ id, type: 'block' as const }))
              : []),
          { id: 'answer', type: 'assistant_text', content },
        ],
      }
      render(<AssistantMessage message={message} imageServices={images} devices={[]} />)
    }
    for (const interleaved of [false, true]) {
      update('The workspace is ready', interleaved)
      const summary = container.querySelector<HTMLButtonElement>(
        '[data-testid="processing-summary-toggle"]'
      )!
      if (summary.getAttribute('aria-expanded') !== 'true') act(() => summary.click())
      const detail = container.querySelector<HTMLButtonElement>('[data-tool-detail-toggle]')!
      if (detail.getAttribute('aria-expanded') !== 'true') act(() => detail.click())
      expect(container.textContent).toContain('result')
      classify.mockClear()
      collectReferences.mockClear()
      recordRender.mockClear()

      update('The workspace is ready for review', interleaved)

      expect(container.textContent).toContain('The workspace is ready for review')
      expect(recordRender.mock.calls.filter(([name]) => name === 'assistant-message')).toHaveLength(
        1
      )
      if (interleaved) expect(container.textContent).toContain('Earlier response')
      expect(collectReferences).not.toHaveBeenCalled()
      expect(classify).not.toHaveBeenCalled()
      expect(container.querySelector('[data-tool-detail-toggle]')).toBe(detail)

      update('The workspace is ready for review', interleaved, {
        ...command,
        toolInput: { command: 'printf updated' },
        toolOutput: 'updated output',
      })
      expect(classify).toHaveBeenCalledTimes(1)
      expect(classify.mock.calls[0][0]).toHaveLength(180)
      expect(container.textContent).toContain('printf updated')
      expect(container.querySelector('[data-testid="shell-tool-output"]')?.textContent).toContain(
        'updated output'
      )
    }

    update('The workspace is ready', true)
    update('The earlier text was discarded', false, command, true)
    expect(container.textContent).not.toContain('Earlier response')
    expect(container.querySelector('[data-testid="processing-summary-toggle"]')).not.toBeNull()
  })

  it('follows a burst of tool rows once in the next frame without reading its height', () => {
    const first = tool()
    const second = { ...first, id: 'second' }
    const third = { ...first, id: 'third' }
    render(<ToolBlocksDisplay blocks={[first]} isStreaming />)
    const viewport = container.querySelector<HTMLElement>(
      '[data-testid="processing-live-preview-scroll"]'
    )!
    const readHeight = vi.fn(() => 400)
    const writeOffset = vi.fn((offset: number) => {
      scrollTop = Math.min(offset, 400)
    })
    let scrollTop = 0
    Object.defineProperty(viewport, 'scrollHeight', { get: readHeight })
    Object.defineProperty(viewport, 'scrollTop', { get: () => scrollTop, set: writeOffset })

    render(<ToolBlocksDisplay blocks={[first, second]} isStreaming />)
    render(<ToolBlocksDisplay blocks={[first, second, third]} isStreaming />)
    expect(writeOffset).not.toHaveBeenCalled()

    act(() => vi.advanceTimersToNextFrame())
    expect(readHeight).not.toHaveBeenCalled()
    expect(writeOffset).toHaveBeenCalledTimes(1)
    expect(viewport.scrollTop).toBe(400)

    const toggle = (id: string) =>
      viewport.querySelector<HTMLButtonElement>(
        `[data-processing-block-id="${id}"] [data-tool-detail-toggle]`
      )!
    act(() => toggle(first.id).click())
    act(() => toggle(third.id).click())
    act(() => toggle(first.id).click())
    expect(viewport.style.maxHeight).toBe('none')
    render(<ToolBlocksDisplay blocks={[first]} isStreaming />)
    expect(viewport.style.maxHeight).toBe('7rem')
    act(() => vi.advanceTimersToNextFrame())
    expect(writeOffset).toHaveBeenCalledTimes(2)

    writeOffset.mockClear()
    render(<ToolBlocksDisplay blocks={[first, second]} isStreaming />)
    render(null)
    act(() => vi.advanceTimersToNextFrame())
    expect(writeOffset).not.toHaveBeenCalled()
  })

  it('keeps completed tool rows stable while reasoning streams into the live preview', () => {
    const label = vi.spyOn(labels, 'getBlockLabel')
    const command = tool()
    const reasoning = {
      id: 'reasoning',
      subtaskId: 1,
      type: 'thinking' as const,
      content: 'Checking the workspace',
      status: 'streaming' as const,
      createdAt: Date.now(),
    }
    function update(thinking: typeof reasoning) {
      render(
        <ToolInteractionServicesProvider value={{ onOutputAction: vi.fn() }}>
          <ToolBlocksDisplay
            blocks={[command, thinking]}
            isStreaming
            showInterToolThinking
            thinkingContent={thinking.content}
          />
        </ToolInteractionServicesProvider>
      )
    }
    update(reasoning)
    const preview = container.querySelector('[data-testid="processing-live-preview"]')
    const toggle = preview?.querySelector<HTMLButtonElement>('[data-tool-detail-toggle]')
    expect(toggle).toBeTruthy()
    act(() => toggle!.click())
    expect(preview?.textContent).toContain('result')
    label.mockClear()

    const nextReasoning = { ...reasoning, content: 'Checking the workspace and tests' }
    update(nextReasoning)

    expect(label.mock.calls.filter(([block]) => block === command)).toHaveLength(0)
    expect(preview?.querySelector('[data-tool-detail-toggle]')).toBe(toggle)
    expect(preview?.textContent).toContain('result')
    expect(
      preview?.querySelector('[data-testid="tool-thinking-indicator"]')?.textContent
    ).toContain(nextReasoning.content)
  })

  it('does no clock work for the hidden summary duration while waiting after a tool', () => {
    const classify = vi.spyOn(activity, 'countProcessingActivityKinds')
    const format = vi.spyOn(duration, 'getDurationText')
    render(<ToolBlocksDisplay blocks={[tool()]} isStreaming />)
    classify.mockClear()
    format.mockClear()

    advance(1000)

    expect({
      classifications: classify.mock.calls.length,
      durations: format.mock.calls.length,
    }).toEqual({ classifications: 0, durations: 0 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('updates tenths on a running tool without rebuilding its label, stats or expanded output', () => {
    const label = vi.spyOn(labels, 'getBlockLabel')
    const classify = vi.spyOn(activity, 'countProcessingActivityKinds')
    const detail = vi.spyOn(details, 'renderBlockDetail')
    const block = tool('streaming')
    render(<ToolBlocksDisplay blocks={[block]} isStreaming forceExpanded />)
    const toggle = container.querySelector<HTMLButtonElement>('[data-tool-detail-toggle]')!
    act(() => toggle.click())
    expect(container.textContent).toContain('result')
    const initial = container.querySelector('[data-testid="tool-block-duration"]')!.textContent
    label.mockClear()
    classify.mockClear()
    detail.mockClear()

    advance(100)
    expect(container.querySelector('[data-testid="tool-block-duration"]')!.textContent).not.toBe(
      initial
    )
    advance(900)

    expect({
      labels: label.mock.calls.length,
      classifications: classify.mock.calls.length,
      details: detail.mock.calls.length,
    }).toEqual({ labels: 0, classifications: 0, details: 0 })

    render(
      <ToolBlocksDisplay
        blocks={[{ ...block, status: 'done' }]}
        isStreaming={false}
        forceExpanded
      />
    )
    const completed = container.querySelector('[data-testid="tool-block-duration"]')!.textContent
    advance(1000)
    expect(container.querySelector('[data-testid="tool-block-duration"]')!.textContent).toBe(
      completed
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still renders new tool input and output after isolating the clock', () => {
    const block = tool('streaming')
    render(<ToolBlocksDisplay blocks={[block]} isStreaming forceExpanded />)
    act(() => container.querySelector<HTMLButtonElement>('[data-tool-detail-toggle]')!.click())
    advance(1000)

    render(
      <ToolBlocksDisplay
        blocks={[
          {
            ...block,
            toolInput: { command: 'printf updated' },
            toolOutput: 'updated output',
          },
        ]}
        isStreaming
        forceExpanded
      />
    )

    expect(container.textContent).toContain('printf updated')
    expect(container.querySelector('[data-testid="shell-tool-output"]')?.textContent).toContain(
      'updated output'
    )
  })

  it('does not create a timer for an invisible thinking block', () => {
    render(
      <ToolBlocksDisplay
        blocks={[
          {
            id: 'thinking',
            subtaskId: 1,
            type: 'thinking',
            content: 'hidden reasoning',
            status: 'streaming',
            createdAt: Date.now(),
          },
        ]}
        isStreaming
        forceExpanded
        showSummary={false}
      />
    )

    expect(container.textContent).not.toContain('hidden reasoning')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a visible thinking summary clock live, freezes on completion and cleans up', () => {
    const format = vi.spyOn(duration, 'getDurationText')
    const block = {
      id: 'thinking',
      subtaskId: 1,
      type: 'thinking' as const,
      content: 'reasoning',
      status: 'streaming' as const,
      createdAt: Date.now() - 5000,
    }
    render(<ToolBlocksDisplay blocks={[block]} startedAt={block.createdAt} isStreaming />)
    const summary = () =>
      container.querySelector('[data-testid="processing-summary-header"]')!.textContent
    const initial = summary()
    format.mockClear()
    advance(1000)
    expect(summary()).not.toBe(initial)
    expect(format).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    render(
      <ToolBlocksDisplay
        blocks={[{ ...block, status: 'done' }]}
        startedAt={block.createdAt}
        isStreaming={false}
      />
    )
    const completed = summary()
    advance(2000)
    expect(summary()).toBe(completed)
    expect(vi.getTimerCount()).toBe(0)

    render(<ToolBlocksDisplay blocks={[block]} startedAt={block.createdAt} isStreaming />)
    const resumed = summary()
    advance(1000)
    expect(summary()).not.toBe(resumed)
    render(null)
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('keeps parallel agents compact and settles independently of the streaming parent', () => {
  const open = vi.fn()
  const collect = createSubagentCollector()
  const update = (count: number, finished: number, visible = false, failed = false) => {
    const blocks = Array.from({ length: count }, (_, index) => ({
      type: 'subagent' as const,
      id: 'agent-' + index,
      title: 'Agent ' + index,
      subtaskId: 1,
      createdAt: Date.now(),
      status:
        index === 1 && failed
          ? ('error' as const)
          : index < finished
            ? ('done' as const)
            : ('streaming' as const),
    }))
    const message: WorkbenchMessage = {
      id: 'reply',
      role: 'assistant',
      status: 'streaming',
      content: '',
      createdAt: new Date().toISOString(),
      blocks,
      runtimeDisplayItems: blocks.map(({ id }) => ({ id, type: 'block' })),
    }
    render(
      <SubagentOverviewProvider visible={visible} open={open}>
        <AssistantMessage
          message={message}
          imageServices={{ identity: () => '', load: vi.fn(), download: vi.fn() }}
          devices={[]}
          onOpenSubagent={vi.fn()}
        />
        {visible && (
          <SubagentTurnGraph turn={collect([message], true).turns[0]} onOpenSubagent={open} />
        )}
      </SubagentOverviewProvider>
    )
  }
  const summary = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="subagent-summary"]')
  const chips = () => container.querySelectorAll('[data-testid="subagent-activity-chip"]')
  const overview = () =>
    container.querySelectorAll<HTMLButtonElement>('[data-testid="subagent-overview-item"]')
  const labels = (items: NodeListOf<Element>) =>
    Array.from(items, row => row.getAttribute('aria-label'))
  const [first, second, third] = [0, 1, 2].map(index => `Open Agent ${index} subagent`)
  update(3, 1)
  expect(chips()).toHaveLength(3)
  expect(labels(chips())).toEqual([first, second, third])
  update(3, 1, true)
  expect(chips()).toHaveLength(0)
  expect(summary()?.textContent).toContain('1/3')
  expect(labels(overview())).toEqual([second, third, first])
  const working = overview()[1]
  working.focus()
  update(3, 2, true)
  expect(labels(overview())).toEqual([third, first, second])
  expect(document.activeElement).toBe(working)
  act(() => working.click())
  expect(open).toHaveBeenCalledWith('agent-2')
  update(3, 3)
  expect(summary()?.textContent).toContain('3 subagents completed')
  update(4, 2, false, true)
  expect(summary()?.textContent).toContain('1/4')
  expect(chips()).toHaveLength(0)
  expect(summary()?.textContent).toContain('1 failed')
  act(() => summary()?.click())
  expect(open).toHaveBeenCalledWith('agent-1')
  update(40, 28)
  expect(summary()?.textContent).toContain('28/40')
  expect(summary()?.querySelectorAll('[data-avatar-seed]')).toHaveLength(3)
  update(22, 20)
  expect(summary()?.textContent).toContain('2 running')
  expect(summary()?.querySelectorAll('[data-avatar-seed]')).toHaveLength(2)
  expect(chips()).toHaveLength(0)
  update(40, 40)
  expect(summary()?.textContent).toContain('40 subagents completed')
  expect(summary()?.querySelector('[data-avatar-seed]')).toBeNull()
})

it('keeps a resumed child in its original turn and focuses the latest row from an earlier summary', () => {
  const reply = (id: string, turnId: string, agentThreadId: string): WorkbenchMessage => ({
    id,
    turnId,
    role: 'assistant',
    status: 'done',
    content: '',
    createdAt: '',
    blocks: [
      {
        type: 'subagent',
        id,
        agentThreadId,
        subtaskId: 1,
        createdAt: 1,
        status: id === 'settled' ? 'done' : 'streaming',
      },
    ],
  })
  const messages = [
    reply('spawn', 'first', 'child'),
    reply('other', 'second', 'sibling'),
    reply('settled', 'second', 'child'),
  ]
  const collect = createSubagentCollector()
  const { turns, focusTarget, counts, resumed } = collect(messages, true)
  expect(turns.map(turn => turn.blocks.map(block => block.id))).toEqual([['other'], ['settled']])
  expect(counts).toMatchObject({ working: 1, done: 1 })
  expect(turns[1].counts).toMatchObject({ working: 0, done: 1 })
  expect(turns[1].blocks[0]).toMatchObject({ assignmentGroup: 'spawn', assignmentIndex: 0 })
  expect(focusTarget('spawn')).toEqual({ turnId: 'first', activityId: 'settled' })
  const hidden = collect([...messages], false)
  expect(hidden.resumed).toBe(resumed)
  expect(hidden.byActivity.get('settled')).toBe(turns[1].blocks[0])
  const inline = getDisplayProcessingBlocks(messages[2].blocks)[0]
  if (inline.type !== 'subagent') throw new Error('Expected a resumed child')
  render(
    <>
      <SubagentOverviewProvider visible={false} open={vi.fn()} resumed={hidden.resumed}>
        <SubagentAvatar block={inline} />
      </SubagentOverviewProvider>
      <SubagentAvatar block={turns[1].blocks[0]} />
    </>
  )
  const rows = Array.from(container.querySelectorAll<HTMLElement>('.subagent-sprite'), element =>
    element.style.getPropertyValue('--sprite-row')
  )
  expect(rows).toHaveLength(2)
  expect(rows[0]).toBe(rows[1])
  expect(hidden.byActivity.get('settled')).toMatchObject({
    assignmentGroup: 'spawn',
    assignmentIndex: 0,
  })
  expect(hidden.turns).toHaveLength(0)
  expect(hidden.counts).toEqual(counts)

  const open = vi.fn()
  const showTurns = (target?: ReturnType<typeof focusTarget>) =>
    render(
      <>
        {turns.map((turn, i) => (
          <SubagentTurnGraph
            key={turn.id}
            turn={turn}
            latest={i === 0}
            focusRequest={target?.turnId === turn.id ? { ...target, request: {} } : undefined}
            onOpenSubagent={open}
          />
        ))}
      </>
    )
  showTurns()
  const groups = container.querySelectorAll('[data-testid="subagent-overview-group"]')
  const member = '[data-testid="subagent-overview-item"]'
  expect(groups[0].querySelector(member)).not.toBeNull()
  expect(groups[1].querySelector(member)).toBeNull()
  showTurns(focusTarget('spawn'))
  const restored = groups[1].querySelector<HTMLButtonElement>(member)!
  expect(document.activeElement).toBe(restored)
  act(() => restored.click())
  expect(open).toHaveBeenCalledWith('settled')
})

it('shows all branches in one graph and returns to a resumed member', () => {
  const collect = createSubagentCollector()
  const blocks = Array.from({ length: 18 }, (_, i) => ({
    type: 'subagent' as const,
    id: 'agent-' + i,
    agentThreadId: 'thread-' + i,
    title: 'Worker ' + i,
    subtaskId: 1,
    createdAt: 1,
    status: 'streaming' as const,
    parentToolUseId: i === 1 ? 'agent-0' : undefined,
  }))
  const start: WorkbenchMessage = {
    role: 'assistant',
    id: 'start',
    status: 'done',
    turnId: 'first',
    createdAt: '',
    content: '',
    blocks,
  }
  const update: WorkbenchMessage = {
    ...start,
    id: 'update',
    turnId: 'second',
    blocks: [{ ...blocks[1], id: 'resumed', parentToolUseId: undefined, status: 'done' }],
  }
  const messages = [start, update]
  expect(collect(messages, false).turns).toHaveLength(0)
  const { turns, focusTarget } = collect(messages, true)
  const turn = turns[0]
  const open = vi.fn()
  expect(collect([...messages], true).turns[0].graphRevision).toBe(turn.graphRevision)
  const original = collect([start], true).turns[0]
  expect(original.blocks[1].status).toBe('streaming')
  expect(original.parents).toBe(turn.parents)
  const focus = focusTarget('agent-1')!
  render(
    <SubagentTurnGraph turn={turn} onOpenSubagent={open} focusRequest={{ ...focus, request: {} }} />
  )
  const members = container.querySelectorAll<HTMLButtonElement>(
    '[data-testid="subagent-overview-item"]'
  )
  expect(members).toHaveLength(18)
  const edges = container.querySelectorAll<SVGPathElement>('.subagent-map-edge')
  expect(edges).toHaveLength(18)
  const coordinates = (node: HTMLElement) =>
    `${parseFloat(node.style.left)} ${parseFloat(node.style.top)}`
  const hub = coordinates(container.querySelector<HTMLElement>('.subagent-map-hub')!)
  const parent = coordinates(members[0])
  expect(edges[0].getAttribute('d')).toMatch(/^M .+ Q /)
  expect(edges[0].getAttribute('d')?.endsWith(' ' + parent)).toBe(true)
  expect(edges[1].getAttribute('d')?.startsWith('M ' + parent + ' Q ')).toBe(true)
  expect(edges[17].getAttribute('d')?.startsWith('M ' + hub + ' Q ')).toBe(true)
  const deliveries = container.querySelectorAll<HTMLElement>('.subagent-map-delivery')
  const active = Array.from(edges).filter(edge => edge.dataset.state === 'working')
  expect(deliveries).toHaveLength(17)
  expect(Array.from(deliveries, delivery => delivery.style.offsetPath)).toEqual(
    active.map(edge => `path("${edge.getAttribute('d')}")`)
  )
  const member = Array.from(members).find(
    item => item.getAttribute('aria-label') === 'Open Worker 1 subagent'
  )!
  expect(document.activeElement).toBe(member)
  expect(member.getAttribute('aria-description')).toContain('Assigned by Worker 0')
  act(() => member.click())
  expect(open).toHaveBeenCalledWith('resumed')
})

it('projects nested spawns once and keeps the graph stable during child text deltas', () => {
  const collect = createSubagentCollector()
  const runtime: RuntimeConversationTurn[] = [
    {
      id: 'turn',
      status: 'streaming',
      items: [
        {
          id: 'parent',
          type: 'block',
          block: {
            id: 'parent',
            type: 'subagent',
            agentThreadId: 'parent-thread',
            createdAt: 1,
            status: 'streaming',
          },
        },
        {
          id: 'spawn',
          type: 'block',
          block: {
            id: 'spawn',
            type: 'tool',
            toolName: 'spawn_agent',
            parentToolUseId: 'parent',
            toolOutput: { agent_id: 'child' },
            createdAt: 2,
            status: 'done',
          },
        },
        {
          id: 'text',
          type: 'block',
          block: {
            id: 'text',
            type: 'text',
            content: 'partial',
            parentToolUseId: 'parent',
            createdAt: 3,
            status: 'streaming',
          },
        },
      ],
    },
  ]
  const read = (turns: RuntimeConversationTurn[]) =>
    collect(projectRuntimeConversationTurns(turns), true)
  const first = read(runtime)
  expect(first.total).toBe(2)
  expect(first.turns[0].parents?.get(1)).toBe(0)
  const stream = reduceRuntimeConversationTurns(runtime, {
    type: 'block_updated',
    subtaskId: 'turn',
    blockId: 'text',
    updates: { contentDelta: ' output' },
  })
  const next = read(stream)
  expect(next.byActivity.get('parent')?.children).toContainEqual(
    expect.objectContaining({ content: 'partial output' })
  )
  expect(next.turns[0].graphRevision).toBe(first.turns[0].graphRevision)
  const settled = read(
    reduceRuntimeConversationTurns(stream, {
      type: 'block_created',
      subtaskId: 'turn',
      block: {
        type: 'subagent',
        id: 'subagent-child',
        agentThreadId: 'child',
        status: 'done',
        createdAt: 4,
        parentToolUseId: 'parent',
      },
    })
  )
  expect(settled.total).toBe(2)
  expect(settled.byActivity.get('spawn')?.status).toBe('done')
  expect(settled.turns[0].graphRevision).not.toBe(next.turns[0].graphRevision)
})

it('keeps sibling avatars through late arrivals, inline guidance and paged history', () => {
  const collect = createSubagentCollector()
  const worker = (
    id: string,
    createdAt: number,
    links?: { agentThreadId?: string; parentToolUseId?: string }
  ) => ({
    id,
    type: 'block' as const,
    block: { id, type: 'subagent' as const, createdAt, status: 'streaming' as const, ...links },
  })
  const turn: RuntimeConversationTurn = {
    id: 'turn-20',
    status: 'streaming',
    items: [worker('b', 2), worker('c', 3), worker('d', 4)],
  }
  const navigation = Array.from({ length: 20 }, (_, turnIndex) => ({
    id: 'user-' + turnIndex,
    turnId: 'turn-' + (turnIndex + 1),
    turnIndex,
    messageIndex: turnIndex * 2,
    promptPreview: '',
  }))
  const before = collect(projectRuntimeConversationTurns([turn]), false)
  const extended: RuntimeConversationTurn = {
    ...turn,
    items: [
      worker('a', 1),
      ...turn.items,
      {
        id: 'guidance',
        type: 'user_message',
        message: {
          id: 'guide',
          role: 'user',
          content: 'Continue',
          status: 'pending',
          runtimeGuidance: true,
        },
      },
      worker('e', 5),
      worker('f', 6),
      worker('g', 7),
      worker('h', 8),
    ],
  }
  const messages = projectRuntimeConversationTurns([extended])
  const after = collect(messages, true, navigation)
  const avatars = (overview: typeof after) =>
    Array.from(overview.byActivity.values(), block => [
      block.assignmentGroup,
      block.assignmentIndex,
    ])
  expect(avatars(after).slice(1, 4)).toEqual(avatars(before))
  expect(new Set(avatars(after).map(([group]) => group)).size).toBe(1)
  expect(new Set(avatars(after).map(([, slot]) => slot)).size).toBe(8)
  expect(after.turns[0].number).toBe(20)
  expect(collect(messages, false).resumed).toBe(after.resumed)
  expect(collect(messages, true, navigation).turns[0].number).toBe(20)
  expect(collect(messages, true, navigation, 'other').byActivity.get('a')).toMatchObject({
    assignmentGroup: 'a',
    assignmentIndex: 0,
  })

  const nested = (ids: string[], agentThreadId?: string) =>
    projectRuntimeConversationTurns([
      {
        ...turn,
        items: [
          worker('parent', 0, { agentThreadId }),
          ...ids.map((id, i) => worker(id, i + 1, { parentToolUseId: 'parent' })),
        ],
      },
    ])
  const initial = collect(nested(['x', 'y']), false)
  const allocated = collect(nested(['late', 'x', 'y'], 'parent-thread'), true)
  expect(avatars(allocated).slice(2)).toEqual(avatars(initial).slice(1))
  expect(allocated.resumed?.get('x')).toMatchObject({ assignmentGroup: 'x', assignmentIndex: 0 })
})

it('keeps an early child clickable without a false leader, edge or delivery until its parent arrives', () => {
  const collect = createSubagentCollector()
  const open = vi.fn()
  const worker = {
    type: 'subagent' as const,
    id: 'worker',
    title: 'Worker',
    createdAt: 1,
    status: 'streaming' as const,
  }
  const root: WorkbenchMessage = {
    id: 'start',
    role: 'assistant',
    content: '',
    createdAt: '',
    status: 'streaming',
    blocks: [{ ...worker, agentPath: '/root/worker' }],
  }
  const child = { ...root, blocks: [{ ...worker, agentPath: '/root/team/worker' }] }
  const parent = {
    ...root,
    id: 'late',
    blocks: [
      { ...worker, id: 'team', title: 'Team', agentPath: '/root/team', status: 'done' as const },
    ],
  }
  const show = (messages: WorkbenchMessage[]) => {
    const [turn] = collect(messages, true).turns
    render(<SubagentTurnGraph turn={turn} onOpenSubagent={open} />)
    return container.querySelector<HTMLButtonElement>('[aria-label="Open Worker subagent"]')!
  }
  expect(show([root]).getAttribute('aria-description')).toContain('Assigned by')
  for (const cycle of [1, 2]) {
    const early = show([child])
    expect(early.getAttribute('aria-description')).toContain('Working')
    expect(early.getAttribute('aria-description')).not.toContain('Assigned by')
    expect(container.querySelectorAll('.subagent-map-edge, .subagent-map-delivery')).toHaveLength(0)
    act(() => early.click())
    expect(open).toHaveBeenCalledTimes(cycle)
    expect(open).toHaveBeenCalledWith('worker')
    expect(show([child, parent]).getAttribute('aria-description')).toContain('Assigned by Team')
    expect(container.querySelectorAll('.subagent-map-edge')).toHaveLength(2)
    expect(container.querySelectorAll('.subagent-map-delivery')).toHaveLength(1)
  }
})
