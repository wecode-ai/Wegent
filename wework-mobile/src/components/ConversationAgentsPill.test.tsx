import { ErrorNotice } from './errors/ErrorNotice'
import React from 'react'
import { Platform } from 'react-native'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TurnFileChangesSummary } from '../../../packages/chat-core/src/runtime'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { chatReducer } from '@/domain/chatReducer'
import { collectMobileSubagents, mobileSubagentSummary } from '@/domain/mobileSubagents'
import type { ChatMessage, ChatToolBlock, RuntimeTaskAddress } from '@/types/runtime'
import type { RuntimeApi } from '@/services/runtimeApi'
import { FilePreviewProvider } from './files/FilePreviewProvider'
import { ConversationAgentsPill } from './ConversationAgentsPill'
import { ProcessingTimeline } from './ProcessingTimeline'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  useWindowDimensions: () => ({ width: 360, fontScale: 1 }),
  FlatList: ({
    data,
    renderItem,
    initialNumToRender,
  }: {
    data: ChatToolBlock[]
    renderItem: (args: { item: ChatToolBlock }) => React.ReactElement
    initialNumToRender: number
  }) => (
    <>
      {data.slice(0, initialNumToRender).map(item => (
        <React.Fragment key={item.id}>{renderItem({ item })}</React.Fragment>
      ))}
    </>
  ),
  Modal: 'Modal',
  Keyboard: { dismiss: vi.fn() },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  Platform: { OS: 'android' },
  StyleSheet: { create: (value: unknown) => value },
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  useTheme: () => ({ dark: false, colors: {} }),
}))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: 'SafeAreaProvider',
  SafeAreaView: 'SafeAreaView',
}))
vi.mock('./LiquidGlass', () => ({ LiquidGlassButton: 'GlassButton' }))
vi.mock('./AssistantMarkdown', () => ({ AssistantMarkdown: 'Markdown' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('react-native-keyboard-controller', () => ({ KeyboardAwareScrollView: 'ScrollView' }))

vi.mock('./files/FileBrowserModal', () => ({ FileBrowserModal: 'FileBrowserModal' }))
vi.mock('@/services/mobileFileStore', () => ({
  MobileFileStore: class {
    dispose = vi.fn()
  },
}))

const agent = (id: string, status = 'streaming') => ({
  id: `block-${id}`,
  type: 'subagent',
  agentThreadId: id,
  status,
  createdAt: 1,
  agentType: 'Explorer',
  description: `Inspect ${id}`,
  children: [
    {
      id: `text-${id}`,
      parentToolUseId: `block-${id}`,
      type: 'text',
      content: 'Live child output',
      status: 'streaming',
      createdAt: 2,
    },
  ],
})
const messages = (...blocks: Record<string, unknown>[]) =>
  chatReducer([], {
    type: 'replace',
    messages: [
      { id: 'parent-message', subtaskId: 'parent-turn', role: 'assistant', content: '', blocks },
    ],
  })
const response = {
  taskId: 'parent',
  runtime: 'codex',
  workspacePath: '/repo',
  threadId: 'child',
  messages: [
    { id: 'history', role: 'assistant', content: 'Complete child history', status: 'completed' },
  ],
}

describe('conversation subagent entry and isolated child view', () => {
  let renderer: ReactTestRenderer
  let address: RuntimeTaskAddress | null
  let currentMessages: ChatMessage[]
  const api = { getSubagentTranscript: vi.fn() }
  const tree = () => (
    <ConversationAgentsPill messages={currentMessages} address={address} api={api} />
  )
  const find = (testID: string) => renderer.root.findByProps({ testID })
  const press = async (testID: string) => {
    await act(() => find(testID).props.onPress())
  }
  const render = async () => {
    await act(() => {
      renderer = create(tree())
    })
  }
  const renderedText = () =>
    renderer.root.findAllByType('Markdown' as never).map(node => node.props.children)
  const updateBlock = (blockId: string, updates: Record<string, unknown>) => {
    currentMessages = chatReducer(currentMessages, {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: { subtaskId: 'parent-turn', data: { blockId, updates } },
      },
    })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    api.getSubagentTranscript.mockResolvedValue(response)
    address = {
      deviceId: 'cloud',
      taskId: 'parent',
      threadId: 'parent-thread',
      runtime: 'codex',
      workspacePath: '/repo',
      runtimeHandle: { threadId: 'parent-thread' },
    }
    currentMessages = messages(agent('child'))
  })
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    Platform.OS = 'android'
  })

  it('hides the entry until real child activity and an owning conversation are present', async () => {
    currentMessages = []
    await render()
    expect(renderer.root.findAllByType('GlassButton' as never)).toHaveLength(0)
    currentMessages = messages(agent('child'))
    address = null
    await act(() => renderer.update(tree()))
    expect(renderer.root.findAllByType('GlassButton' as never)).toHaveLength(0)
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
  })

  it('lists real active/completed agents and protects the full-screen Android sheet top edge', async () => {
    currentMessages = messages(agent('active'), agent('done', 'done'))
    await render()
    expect(find('conversation-agents').props.accessibilityLabel).toBe('查看 2 个智能体，1 个进行中')
    expect(renderer.root.findAllByProps({ testID: 'subagent-overview' })).toHaveLength(0)
    await press('conversation-agents')
    expect(renderer.root.findByType('Modal' as never).props.visible).toBe(true)
    expect(renderer.root.findByType('SafeAreaView' as never).props.edges).toContain('top')
    expect(find('subagent-main-group')).toBeTruthy()
    expect(find('subagent-children-group')).toBeTruthy()
    expect(find('subagent-open-active')).toBeTruthy()
    expect(find('subagent-open-done')).toBeTruthy()
    await press('subagent-panel-back')
    currentMessages = chatReducer(currentMessages, {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'parent-turn',
          data: { blockId: 'block-active', updates: { status: 'done' } },
        },
      },
    })
    await act(() => renderer.update(tree()))
    expect(find('conversation-agents').props.accessibilityLabel).toBe('查看 2 个智能体，0 个进行中')
    expect(renderer.root.findAllByProps({ testID: 'subagent-overview' })).toHaveLength(0)
    await press('conversation-agents')
    expect(find('subagent-open-active')).toBeTruthy()
    await press('subagent-panel-back')
    expect(renderer.root.findAllByProps({ testID: 'subagent-overview' })).toHaveLength(0)
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
  })

  it.each([8, 128, 512])('updates one preview in an open overview of %i agents', async count => {
    const agents = Array.from({ length: count }, (_, i) =>
      agent(String(i), i === count - 1 ? 'done' : 'streaming')
    )
    const tools = Array.from({ length: count }, (_, i) => ({
      id: `tool-${i}`,
      type: 'tool',
      toolName: 'bash',
      status: 'done',
      createdAt: 1,
    }))
    const earlier = { ...agents[0]!.children[0]!, id: 'earlier', content: 'Previous' }
    currentMessages = messages(
      { ...agents[0]!, children: [earlier, ...tools, ...agents[0]!.children] },
      ...agents.slice(1)
    )
    await render()
    await press('conversation-agents')
    const initial = collectMobileSubagents(currentMessages)
    const children = initial[0]!.children!
    let oldTools = 0
    children.forEach((block, index) => {
      if (block.type === 'tool')
        Object.defineProperty(children, index, {
          get() {
            oldTools++
            return block
          },
        })
    })
    const reads = new Set<string>()
    for (const other of initial.slice(1)) {
      const id = other.agentThreadId!
      Object.defineProperty(other, 'agentThreadId', {
        get() {
          reads.add(id)
          return id
        },
      })
    }
    for (const [change, expected] of [
      [{ content_delta: '!' }, 'Live child output!'],
      [{ content: ' ' }, 'Previous'],
      [{ content_delta: 'New' }, 'New'],
      [{ content: '' }, 'Previous'],
    ] as const) {
      updateBlock('text-0', change)
      await act(() => renderer.update(tree()))
      expect(find('subagent-open-0').findByProps({ children: expected })).toBeTruthy()
      expect(reads.size).toBe(0)
      expect(oldTools).toBe(0)
    }
    updateBlock('block-0', { status: 'done', output: 'Ready' })
    await act(() => renderer.update(tree()))
    expect(find('subagent-open-0').findByProps({ children: 'Ready' })).toBeTruthy()
    expect(reads.size).toBe(0)
    expect(oldTools).toBe(0)
    expect(find('conversation-agents').props.accessibilityLabel).toBe(
      `查看 ${count} 个智能体，${count - 2} 个进行中`
    )
    const rows = find('subagent-children-group').findAll(node =>
      node.props.testID?.startsWith('subagent-open-')
    )
    expect(rows.map(row => row.props.testID)).toEqual(
      [...agents.slice(1, -1), agents[0]!, agents.at(-1)!].map(
        item => 'subagent-open-' + item.agentThreadId
      )
    )
    expect(initial[0]?.status).toBe('streaming')
    expect(children).toHaveLength(count + 2)
    expect(children.at(-1)).toMatchObject({ content: 'Live child output' })
    await press('subagent-open-0')
    expect(api.getSubagentTranscript).toHaveBeenCalledExactlyOnceWith(
      address,
      '0',
      expect.any(AbortSignal)
    )
  })

  it('keeps the iOS detail mounted during dismissal but stops loading its history immediately', async () => {
    Platform.OS = 'ios'
    await render()
    const modal = () => renderer.root.findByType('Modal' as never)
    for (const cycle of [0, 1]) {
      await press('conversation-agents')
      await act(() => modal().props.onShow())
      await press('subagent-open-child')
      await press('subagent-panel-close')
      expect(modal().props.visible).toBe(false)
      expect(find('subagent-conversation')).toBeTruthy()
      if (cycle === 0) {
        currentMessages = messages(agent('child', 'done'))
        await act(() => renderer.update(tree()))
        expect(api.getSubagentTranscript).not.toHaveBeenCalled()
      } else {
        expect(api.getSubagentTranscript).toHaveBeenCalledOnce()
        expect(api.getSubagentTranscript.mock.calls[0]![2]?.aborted).toBe(true)
        expect(renderer.root.findByType(ProcessingTimeline).props.message.content).toBe(
          'Complete child history'
        )
      }
      await act(() => modal().props.onDismiss())
      expect(renderer.root.findAllByProps({ testID: 'subagent-conversation' })).toHaveLength(0)
    }
  })

  it.each([
    [8, 'nested'],
    [64, 'flat'],
    [256, 'nested'],
  ] as const)('updates only the changed child among %i %s blocks', async (count, layout) => {
    const child = agent('child')
    const tools = Array.from({ length: count - 2 }, (_, index) => ({
      id: `tool-${index}`,
      parentToolUseId: child.id,
      type: 'tool',
      toolName: 'bash',
      status: 'done',
    }))
    const reason = { ...child.children[0]!, id: 'reason', type: 'thinking', content: 'Plan' }
    const children = [...tools, reason, ...child.children]
    currentMessages =
      layout === 'nested'
        ? messages({ ...child, children })
        : messages({ ...child, children: [] }, ...children)
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    await press('processing-segment-toggle')
    const firstDetails = () =>
      renderer.root
        .findAllByProps({ testID: 'processing-tool-segment' })[0]!
        .findByProps({ testID: 'processing-segment-details' })
    const details = firstDetails()
    expect(details.findByProps({ testID: 'processing-segment-scroll' }).props.data).toHaveLength(
      tools.length
    )
    const blocks = () =>
      (renderer.root.findByType(ProcessingTimeline).props.message as ChatMessage).blocks!
    const initial = blocks()
    const source = mobileSubagentSummary(currentMessages).owners.latest('child')!.children!
    let reads = 0
    for (const block of [...source, ...initial]) {
      if (block.type !== 'tool') continue
      const type = block.type
      Object.defineProperty(block, 'type', {
        get() {
          reads++
          return type
        },
      })
    }
    for (const [blockId, content_delta, expected] of [
      ['text-child', '!', 'Live child output!'],
      ['reason', 'A', 'PlanA'],
      ['text-child', '?', 'Live child output!?'],
      ['reason', 'B', 'PlanAB'],
    ] as const) {
      const before = blocks()
      updateBlock(blockId, { content_delta })
      await act(() => renderer.update(tree()))
      expect(renderedText()).toContain(expected)
      const changed = blocks().filter((item, index) => item !== before[index])
      expect(changed.map(block => block.id)).toEqual([blockId])
      expect(reads).toBe(0)
      expect(firstDetails() === details).toBe(true)
    }
    expect(initial.at(-1)).toMatchObject({ content: 'Live child output' })
    expect(initial.at(-2)).toMatchObject({ content: 'Plan' })
    const command = {
      id: 'late-command',
      type: 'tool',
      tool_name: 'bash',
      parent_tool_use_id: child.id,
      status: 'pending',
    }
    currentMessages = chatReducer(currentMessages, {
      type: 'stream',
      event: {
        name: 'response.block.created',
        payload: { subtaskId: 'parent-turn', data: { block: command } },
      },
    })
    await act(() => renderer.update(tree()))
    const pending = blocks()
    expect(pending.at(-1)).toMatchObject({ id: command.id, status: 'pending' })
    for (const status of ['streaming', 'done']) {
      updateBlock(
        command.id,
        status === 'streaming' ? { status, tool_output_delta: 'OK' } : { status }
      )
      await act(() => renderer.update(tree()))
      expect(blocks().at(-1)).toMatchObject({ id: command.id, status, toolOutput: 'OK' })
      expect(firstDetails() === details).toBe(true)
      expect(reads).toBe(0)
    }
    expect(pending.at(-1)?.status).toBe('pending')
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
  })

  it('keeps nested previews separate and deduplicates the completed output without history', async () => {
    address = { ...address!, projectSession: { projectId: 'project', issueId: 'issue' } }
    const child = agent('child')
    const nested = agent('nested')
    currentMessages = messages({
      ...child,
      children: [
        ...child.children,
        {
          ...nested,
          parentToolUseId: child.id,
          children: [{ ...nested.children[0]!, content: 'Nested' }],
        },
      ],
    })
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    updateBlock('text-nested', { content_delta: ' reply' })
    await act(() => renderer.update(tree()))
    expect(find('subagent-open-nested').findByProps({ children: 'Nested reply' })).toBeTruthy()
    expect(renderedText()).toEqual(['Inspect child', 'Live child output'])
    await press('subagent-open-nested')
    expect(renderedText()).toEqual(['Inspect nested', 'Nested reply'])
    updateBlock('text-nested', { content_delta: '!' })
    updateBlock('block-nested', { status: 'done', output: 'Nested reply!' })
    await act(() => renderer.update(tree()))
    expect(renderedText()).toEqual(['Inspect nested', 'Nested reply!'])
    expect(renderer.root.findByType(ProcessingTimeline).props.message.status).toBe('completed')
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
  })

  it('shows live child output while running and reads canonical history once it completes', async () => {
    const child = agent('child')
    const summary = {
      id: 'summary',
      type: 'thinking' as const,
      content: 'Checking files',
      status: 'streaming',
      createdAt: 1,
    }
    currentMessages = messages({ ...child, children: [summary, ...child.children] })
    api.getSubagentTranscript.mockResolvedValueOnce(
      projectMobileRuntimeTranscript({
        ...response,
        messages: [],
        runtimeTurns: [],
        turns: [
          {
            id: 'child-turn',
            status: 'completed',
            items: [
              {
                id: summary.id,
                type: 'block',
                block: { ...summary, content: 'Checked files', status: 'done' },
              },
              { id: 'reply', type: 'assistant_text', content: 'Complete child history' },
            ],
          },
        ],
      })
    )
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
    expect(renderer.root.findByType(ProcessingTimeline).props.message.blocks).toMatchObject([
      { type: 'thinking', content: 'Checking files' },
      { content: 'Live child output' },
    ])
    expect(renderedText()).toEqual(['Inspect child', 'Checking files', 'Live child output'])
    currentMessages = messages(agent('child', 'done'))
    await act(() => renderer.update(tree()))
    expect(api.getSubagentTranscript).toHaveBeenCalledExactlyOnceWith(
      address,
      'child',
      expect.any(AbortSignal)
    )
    const history = renderer.root.findByType(ProcessingTimeline).props.message
    expect(history.content).toBe('Complete child history')
    expect(renderedText()).toEqual(['Inspect child', 'Checked files', 'Complete child history'])
    expect(renderer.root.findAllByProps({ accessibilityElementsHidden: true })).toHaveLength(0)
    expect(address?.threadId).toBe('parent-thread')
    await act(() => renderer.update(<ProcessingTimeline message={history} />))
    expect(renderedText()).toEqual(['Complete child history'])
  })

  it('presents child changes in the agent sheet with or without a final reply', async () => {
    currentMessages = messages(agent('child', 'done'))
    const source: TurnFileChangesSummary = {
      version: 1,
      status: 'active',
      artifact_id: 'artifact',
      device_id: 'storage',
      workspace_path: '/original',
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [{ path: 'a.ts', change_type: 'created', additions: 1, deletions: 0, binary: false }],
      diff: 'diff --git a/a.ts b/a.ts\n+hello',
    }
    await act(() => {
      renderer = create(
        <FilePreviewProvider
          api={api as unknown as RuntimeApi}
          apiBaseUrl="https://example.com/api"
          target={{ deviceId: 'cloud', taskId: 'parent', path: '/repo' }}
        >
          {tree()}
        </FilePreviewProvider>
      )
    })
    await press('conversation-agents')
    for (const [status, withReply] of [
      ['completed', false],
      ['completed', true],
      ['failed', false],
    ] as const) {
      api.getSubagentTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...response,
          messages: [],
          runtimeTurns: [],
          turns: [
            {
              id: 'turn',
              status,
              fileChanges: source,
              items: withReply
                ? [
                    {
                      id: 'change',
                      type: 'block',
                      block: {
                        id: 'change',
                        type: 'file_changes',
                        file_changes: source,
                        status: 'done',
                      },
                    },
                    { id: 'reply', type: 'assistant_text', content: 'Done' },
                  ]
                : [],
            },
          ],
        })
      )
      await press('subagent-open-child')
      const text = renderer.root.findAllByType('Markdown' as never).map(node => node.props.children)
      expect(text.filter(value => value === 'Live child output')).toHaveLength(withReply ? 0 : 1)
      if (withReply)
        expect(renderer.root.findByType(ProcessingTimeline).props.message.content).toBe('Done')
      await press('file-changes-toggle')
      await press('message-file-preview-a.ts')
      const preview = renderer.root
        .findByType('Modal' as never)
        .findByType('FileBrowserModal' as never)
      expect(preview.props.location.request).toMatchObject({
        kind: 'diff',
        summary: source,
        path: 'a.ts',
        taskId: 'parent',
      })
      if (!withReply) {
        await act(() => preview.props.onClose())
        expect(find('subagent-conversation')).toBeTruthy()
      }
      await press('subagent-panel-back')
      expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    }
  })

  it('keeps a failed spawn local but loads a failed child with a real thread', async () => {
    currentMessages = messages(
      {
        id: 'spawn',
        type: 'tool',
        toolName: 'spawn_agent',
        toolInput: { message: 'Inspect changes' },
        status: 'error',
      },
      {
        id: 'spawn-child',
        type: 'tool',
        toolName: 'spawn_agent',
        toolOutput: { agent_id: 'child' },
        status: 'done',
      },
      {
        id: 'wait',
        type: 'tool',
        toolName: 'wait_agent',
        toolInput: { targets: ['child'] },
        status: 'error',
      }
    )
    await render()
    await press('conversation-agents')
    expect(find('subagent-open-subagent-spawn').findByProps({ children: '失败' })).toBeTruthy()
    await press('subagent-open-subagent-spawn')
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
    expect(renderer.root.findByType('Markdown' as never).props.children).toBe('Inspect changes')
    await press('subagent-panel-back')
    await press('subagent-open-child')
    expect(api.getSubagentTranscript).toHaveBeenCalledExactlyOnceWith(
      address,
      'child',
      expect.any(AbortSignal)
    )
  })

  it('retains child output without requesting parent-only project history', async () => {
    const issue = { projectId: 'project', issueId: 'issue' }
    address = { ...address!, projectSession: issue, issueExecution: issue }
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    currentMessages = messages(agent('child', 'done'))
    await act(() => renderer.update(tree()))
    expect(api.getSubagentTranscript).not.toHaveBeenCalled()
    expect(renderer.root.findByType(ProcessingTimeline).props.message.blocks).toMatchObject([
      { content: 'Live child output' },
    ])
    expect(JSON.stringify(renderer.toJSON())).toContain('项目会话仅显示主对话中已有的子智能体记录')
    address = { ...address, projectSession: undefined }
    await act(() => renderer.update(tree()))
    await press('conversation-agents')
    await press('subagent-open-child')
    expect(renderer.root.findByType(ProcessingTimeline).props.message.content).toBe(
      'Complete child history'
    )
  })

  it('keeps failed history visible and supports an explicit retry without modifying parent routing', async () => {
    currentMessages = messages(agent('child', 'done'))
    api.getSubagentTranscript.mockRejectedValueOnce(new Error('Permission denied'))
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    expect(renderer.root.findByType(ErrorNotice).props.error).toBe('Permission denied')
    await press('subagent-history-retry')
    expect(api.getSubagentTranscript).toHaveBeenCalledTimes(2)
    expect(renderer.root.findByType(ProcessingTimeline).props.message.content).toBe(
      'Complete child history'
    )
  })

  it('leaves child details closed after the parent history is cleared and read again', async () => {
    currentMessages = messages(agent('child', 'done'))
    await render()
    for (let cycle = 1; cycle <= 2; cycle++) {
      await press('conversation-agents')
      await press('subagent-open-child')
      expect(api.getSubagentTranscript).toHaveBeenCalledTimes(cycle)
      currentMessages = []
      await act(() => renderer.update(tree()))
      currentMessages = messages(agent('child', 'done'))
      await act(() => renderer.update(tree()))
      expect(renderer.root.findByType('Modal' as never).props.visible).toBe(false)
      expect(api.getSubagentTranscript).toHaveBeenCalledTimes(cycle)
    }
  })

  it('keeps the child read across turn updates and cancels it when the parent scope changes', async () => {
    currentMessages = messages(agent('child', 'done'))
    let historyReads = 0
    const handle = (turn: string) => ({
      threadId: 'parent-thread',
      get turnIdsBySubtask() {
        historyReads++
        return { task: turn }
      },
    })
    address = { ...address!, runtimeHandle: handle('one') }
    let finish!: (value: unknown) => void
    api.getSubagentTranscript.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    await render()
    await press('conversation-agents')
    await press('subagent-open-child')
    const signal = api.getSubagentTranscript.mock.calls[0]![2] as AbortSignal
    for (const turn of ['two', 'three']) {
      address = { ...address!, runtimeHandle: handle(turn) }
      await act(() => renderer.update(tree()))
      expect(signal.aborted).toBe(false)
      expect(renderer.root.findByType('Modal' as never).props.visible).toBe(true)
    }
    expect(historyReads).toBe(0)
    expect(api.getSubagentTranscript).toHaveBeenCalledTimes(1)
    address = { ...address!, runtimeHandle: { threadId: 'new-parent-thread' } }
    await act(() => renderer.update(tree()))
    expect(signal.aborted).toBe(true)
    expect(renderer.root.findByType('Modal' as never).props.visible).toBe(false)
    await act(() =>
      finish({
        ...response,
        messages: [{ id: 'stale', role: 'assistant', content: 'Stale history' }],
      })
    )
    await press('conversation-agents')
    await press('subagent-open-child')
    expect(api.getSubagentTranscript).toHaveBeenLastCalledWith(
      address,
      'child',
      expect.any(AbortSignal)
    )
    expect(renderer.root.findByType(ProcessingTimeline).props.message.content).toBe(
      'Complete child history'
    )
    await press('subagent-panel-back')
    expect(find('subagent-overview')).toBeTruthy()
  })

  it('derives main-agent status from the owning conversation turn instead of subagent activity', async () => {
    currentMessages = messages(agent('done', 'done'))
    await act(() => {
      renderer = create(
        <ConversationAgentsPill messages={currentMessages} address={address} api={api} running />
      )
    })
    await press('conversation-agents')
    expect(find('subagent-main-status').props.children).toBe('进行中')

    const failedMessages = chatReducer([], {
      type: 'replace',
      messages: [
        {
          id: 'parent-message',
          subtaskId: 'parent-turn',
          role: 'assistant',
          content: '',
          status: 'failed',
          blocks: [agent('done', 'done')],
        },
      ],
    })
    await act(() =>
      renderer.update(
        <ConversationAgentsPill
          messages={failedMessages}
          address={address}
          api={api}
          running={false}
        />
      )
    )
    expect(find('subagent-main-status').props.children).toBe('失败')
  })
})
