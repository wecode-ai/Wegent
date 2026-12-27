import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, ChatProcessingBlock } from '@/types/runtime'
import { chatReducer } from '@/domain/chatReducer'
import { buildMessageDisplaySegments, projectAssistantTimeline } from '@/domain/messagePresentation'
import { requestUserInputPayloadKey } from '@/domain/requestUserInput'
import { createPreviewOverlay } from '@/domain/transcriptRows'
import { ProcessingTimeline } from './ProcessingTimeline'
import { FilePreviewContext, type MobileFilePreviewActions } from './files/FilePreviewContext'
import { ConversationFollowingContext } from './useConversationReading'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const clipboard = vi.hoisted(() => vi.fn(async (_text: string) => true))
const copyError = vi.hoisted(() => vi.fn())
vi.mock('expo-clipboard', () => ({ setStringAsync: clipboard }))
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(async () => undefined) }))
vi.mock('@/services/errorAlerts', () => ({ showErrorAlert: copyError }))
const dismissKeyboard = vi.hoisted(() => vi.fn())
const markdownRenders = vi.hoisted(() => vi.fn())
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  ActivityIndicator: 'ActivityIndicator',
  Image: 'Image',
  Keyboard: { dismiss: dismissKeyboard },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  StyleSheet: { create: (styles: unknown) => styles },
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  useTheme: () => ({ colors: { onSurfaceVariant: '#888' } }),
}))
vi.mock('./AssistantMarkdown', () => ({
  AssistantMarkdown: (props: { children: string }) => {
    markdownRenders(props.children)
    return React.createElement('Markdown', props)
  },
}))
vi.mock('./RequestUserInputCard', () => ({ RequestUserInputCard: 'Input' }))

describe('ProcessingTimeline file preview entry points', () => {
  let renderer: ReactTestRenderer
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })
  const button = (id: string) =>
    renderer.root.findAll(
      node => node.type === ('Pressable' as never) && node.props.testID === id
    )[0]!
  async function render(
    blocks: ChatProcessingBlock[],
    preview: Partial<MobileFilePreviewActions> | null
  ) {
    const message: ChatMessage = {
      id: 'message',
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: 1,
      blocks,
    }
    await act(() => {
      renderer = create(
        <FilePreviewContext.Provider value={preview as MobileFilePreviewActions | null}>
          <ProcessingTimeline message={message} />
        </FilePreviewContext.Provider>
      )
    })
  }
  const tool = (overrides: Record<string, unknown>): ChatProcessingBlock => ({
    id: 'read',
    type: 'tool',
    subtaskId: 'turn',
    toolName: 'read_file',
    status: 'done',
    createdAt: 1,
    ...overrides,
  })

  it.each([true, false])(
    'opens tool file paths only for a resolved workspace (%s)',
    async available => {
      const openWorkspaceFile = vi.fn()
      await render([tool({ toolInput: { file_path: 'src/main.ts' } })], {
        target: available ? { deviceId: 'device', path: '/work' } : null,
        openWorkspaceFile,
      })
      const group = renderer.root.findAll(
        node =>
          node.type === ('Pressable' as never) &&
          node.props.testID?.startsWith('tool-group-toggle-')
      )[0]!
      await act(() => group.props.onPress())
      const path = button('tool-file-preview-read-src/main.ts')
      expect(path.props.disabled).toBe(!available)
      if (available) await act(() => path.props.onPress())
      expect(openWorkspaceFile).toHaveBeenCalledTimes(available ? 1 : 0)
    }
  )

  it.each([true, false])(
    'opens artifact diffs and plain tool paths through separate data sources (%s)',
    async sourceAvailable => {
      const source = {
        version: 1 as const,
        status: 'active' as const,
        artifact_id: 'diff',
        device_id: 'storage',
        workspace_path: '/original',
        file_count: 1,
        additions: 1,
        deletions: 0,
        files: [
          {
            path: 'a.ts',
            change_type: 'modified' as const,
            additions: 1,
            deletions: 0,
            binary: false,
          },
        ],
      }
      const openChanges = vi.fn(),
        openWorkspaceFile = vi.fn()
      await render(
        [
          {
            id: 'changes',
            type: 'file_changes',
            subtaskId: 'turn',
            status: 'done',
            createdAt: 1,
            fileChanges: {
              fileCount: 1,
              additions: 1,
              deletions: 0,
              files: [
                { path: 'a.ts', changeType: 'modified', additions: 1, deletions: 0, binary: false },
              ],
              ...(sourceAvailable ? { source } : {}),
            },
          },
        ],
        { target: { deviceId: 'device', path: '/work' }, openChanges, openWorkspaceFile }
      )
      await act(() => button('file-changes-activity-toggle-changes').props.onPress())
      await act(() => button('process-file-preview-changes-a.ts').props.onPress())
      if (sourceAvailable) {
        expect(openChanges).toHaveBeenCalledWith(source, 'a.ts')
        expect(openWorkspaceFile).not.toHaveBeenCalled()
      } else {
        expect(openWorkspaceFile).toHaveBeenCalledWith('a.ts')
        expect(openChanges).not.toHaveBeenCalled()
      }
    }
  )

  it('opens inline image bytes without treating them as device file paths', async () => {
    const openFile = vi.fn()
    await render(
      [
        tool({
          toolName: 'image_generation',
          renderPayload: { imageBase64: 'aW1hZ2U=', mimeType: 'image/jpeg' },
        }),
      ],
      { target: null, openFile }
    )
    await act(() => button('generated-image-preview-read').props.onPress())
    expect(openFile).toHaveBeenCalledWith({
      kind: 'image',
      dataUri: 'data:image/jpeg;base64,aW1hZ2U=',
      name: 'generated-image-1.jpg',
    })
  })

  it('opens generated workspace images using their own device and workspace', async () => {
    const openAttachment = vi.fn()
    await render(
      [
        tool({
          toolName: 'image_generation',
          renderPayload: {
            source: {
              type: 'workspace_file',
              deviceId: 'original-device',
              workspacePath: '/original',
              path: 'image.webp',
            },
            mimeType: 'image/webp',
            size: 70,
            width: 20,
            height: 30,
          },
        }),
      ],
      { target: null, openAttachment }
    )
    await act(() => button('generated-image-preview-read').props.onPress())
    expect(openAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        mime_type: 'image/webp',
        file_size: 70,
        image_width: 20,
        image_height: 30,
        workspace_file: {
          device_id: 'original-device',
          workspace_path: '/original',
          path: 'image.webp',
        },
      })
    )
  })

  it('disables image preview without a provider and does not invent a preview for invalid artifacts', async () => {
    await render(
      [
        tool({ toolName: 'image_generation', renderPayload: { imageBase64: 'aW1hZ2U=' } }),
        tool({
          id: 'invalid',
          toolName: 'image_generation',
          renderPayload: { source: { type: 'workspace_file', path: 'missing-device.png' } },
        }),
      ],
      null
    )
    expect(button('generated-image-preview-read').props.disabled).toBe(true)
    expect(button('generated-image-preview-invalid')).toBeUndefined()
  })
})

describe('ProcessingTimeline streaming ownership', () => {
  let renderer: ReactTestRenderer | undefined
  afterEach(async () => {
    if (renderer) await act(() => renderer!.unmount())
    renderer = undefined
  })
  const tool = (id: string, status: 'streaming' | 'done' | 'error'): ChatProcessingBlock => ({
    id,
    type: 'tool',
    subtaskId: 'turn',
    toolName: 'exec_command',
    toolInput: { cmd: 'pwd' },
    status,
    createdAt: 1,
  })
  const message = (blocks: ChatProcessingBlock[], content = ''): ChatMessage => ({
    id: 'message',
    role: 'assistant',
    status: 'streaming',
    content,
    blocks,
    createdAt: 1,
  })
  const nodes = (testID: string) => renderer!.root.findAllByProps({ testID })
  const update = async (
    next: ChatMessage,
    following = true,
    props: Omit<React.ComponentProps<typeof ProcessingTimeline>, 'message'> = {}
  ) => {
    await act(() => {
      const element = (
        <ConversationFollowingContext.Provider value={following}>
          <ProcessingTimeline message={next} {...props} />
        </ConversationFollowingContext.Provider>
      )
      if (renderer) renderer.update(element)
      else renderer = create(element)
    })
  }

  function stream(state: ChatMessage[] = []) {
    const preview = createPreviewOverlay(
      chatReducer([], {
        type: 'replace',
        messages: [{ id: 'question', role: 'user', content: 'Run' }],
      })
    )
    const send = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    }
    return { send, current: () => preview.rows(state).at(-1)!, live: () => state[0]! }
  }

  const command = (id: string, status: string) => ({
    id,
    type: 'tool',
    tool_name: 'exec_command',
    tool_input: { cmd: 'pwd' },
    status,
  })

  function trackReads<T>(entries: T[], field: keyof T) {
    let count = 0
    for (const item of entries) {
      const value = item[field]
      Object.defineProperty(item, field, {
        get() {
          count++
          return value
        },
      })
    }
    return () => count
  }

  it.each([8, 128, 512])(
    'updates a live processing note without rereading %i tools',
    async count => {
      const blocks = [
        ...Array.from({ length: count }, (_, index) => ({
          id: `tool-${index}`,
          type: 'tool',
          tool_name: 'exec_command',
          status: 'done',
        })),
        { id: 'note', type: 'text', content: 'Inspect', status: 'streaming' },
      ]
      const state = chatReducer([], {
        type: 'replace',
        messages: [
          {
            id: 'reply',
            role: 'assistant',
            subtaskId: 'turn',
            content: 'Starting',
            blocks,
            runtimeItems: [
              { type: 'assistant_text', id: 'intro', content: 'Starting' },
              ...blocks.map(block => ({ type: 'block' as const, id: block.id })),
            ],
          },
        ],
      })
      const { send: dispatch, current } = stream(state)
      const markdown = () =>
        renderer!.root.findAllByType('Markdown' as never).map(node => node.props.children)
      dispatch('response.in_progress', {})
      const first = current()
      await update(first)
      await act(() => nodes('processing-segment-toggle')[0]!.props.onPress())
      const viewport = nodes('processing-segment-scroll')[0]
      expect(viewport).toBeDefined()
      const reads = trackReads(
        first.blocks!.filter(b => b.type === 'tool'),
        'type'
      )
      let intro = 'Starting'
      for (const [content_delta, text] of [
        [' files', 'Inspect files'],
        [' now', 'Inspect files now'],
      ]) {
        dispatch('response.block.updated', { block_id: 'note', updates: { content_delta } })
        await update(current())
        expect(markdown()).toEqual([intro, text])
        expect(reads()).toBe(0)
        dispatch('response.output_text.delta', { item_id: 'intro', delta: '!' })
        intro += '!'
        await update(current())
        expect(markdown()).toEqual([intro, text])
        expect(nodes('processing-segment-scroll')[0] === viewport).toBe(true)
        expect(reads()).toBe(0)
      }
      expect(first.blocks!.at(-1)).toHaveProperty('content', 'Inspect')
      await update(first)
      expect(markdown()).toEqual(['Starting', 'Inspect'])
      await update(current())
      expect(markdown()).toEqual(['Starting!!', 'Inspect files now'])
    }
  )

  it.each([16, 256])(
    'updates the visible command group without rescanning %i earlier tools',
    async count => {
      const { send, current } = stream()
      send('response.output_text.delta', { item_id: 'intro', delta: 'Working' })
      for (let i = 0; i < count; i++)
        send('response.block.created', { block: command('done-' + i, 'done') })
      const initial = current()
      await update(initial)
      const viewport = nodes('processing-segment-scroll')[0]
      expect(viewport).toBeDefined()
      const reads = trackReads(initial.blocks!, 'type')
      for (const id of ['a', 'b']) {
        send('response.block.created', { block: command(id, 'streaming') })
        await update(current())
        expect(nodes('tool-running-toggle-' + id)).toHaveLength(1)
        expect(reads()).toBe(0)
      }
      // Finishing b first leaves a between two completed groups.
      for (const id of ['b', 'a']) {
        send('response.block.updated', {
          block_id: id,
          block: command(id, 'done'),
          updates: { status: 'done', tool_output: 'ok' },
        })
        await update(current())
        expect(nodes('tool-running-toggle-' + id)).toHaveLength(0)
        expect(nodes('processing-segment-scroll')[0] === viewport).toBe(true)
        expect(reads()).toBe(0)
      }
      const labels = () =>
        renderer!.root.findAllByType('Text' as never).map(node => node.props.children)
      expect(labels()).toContain(`已运行 ${count + 2} 条命令`)
      expect(labels()).toContain(`调用 ${count + 2} 个工具`)
      await update(initial)
      expect(labels()).toContain(`已运行 ${count} 条命令`)
    }
  )

  it.each([false, true])(
    'keeps expanded commands mounted while earlier completions merge rows (question %s)',
    async withQuestion => {
      const { send, live } = stream()
      if (withQuestion) {
        send('response.block.created', {
          block: {
            id: 'question',
            type: 'tool',
            tool_name: 'request_user_input',
            status: 'pending',
            render_payload: {
              kind: 'request_user_input',
              requestId: 'question',
              itemId: 'question',
              delivery: 'async',
              questions: [],
            },
          },
        })
      }
      for (let i = 0; i <= 64; i++)
        send('response.block.created', { block: command('t' + i, 'streaming') })
      await update(live())
      expect(renderer!.root.findAllByType('Input' as never)).toHaveLength(withQuestion ? 1 : 0)
      const expanded = ['t8', 't64'].map(id => nodes('tool-running-toggle-' + id)[0]!)
      await act(() => expanded.forEach(button => button.props.onPress()))
      for (const block_id of ['t0', 't1', 't3', 't2']) {
        send('response.block.updated', { block_id, updates: { status: 'done' } })
        await update(live())
        for (const button of expanded) {
          expect(nodes(button.props.testID)[0] === button).toBe(true)
          expect(button.props.accessibilityState.expanded).toBe(true)
        }
      }
      expect(nodes('tool-running-toggle-t1')).toHaveLength(0)
    }
  )

  it.each([8, 64, 256])(
    'appends tools without revisiting %i earlier prose and command pairs',
    async count => {
      const blocks = Array.from({ length: count }, (_, i) => command('old-' + i, 'done'))
      // The first two text items share one visible region, leaving a gap in the slots.
      const prose = Array.from({ length: count + 2 }, (_, i) => ({
        id: 'part-' + i,
        type: 'assistant_text' as const,
        content: 'Note ' + i,
      }))
      const state = chatReducer([], {
        type: 'replace',
        messages: [
          {
            id: 'reply',
            role: 'assistant',
            subtaskId: 'turn',
            content: prose.map(item => item.content).join('\n\n'),
            blocks,
            runtimeItems: [
              prose[0]!,
              ...blocks.flatMap((block, i) => [
                prose[i + 1]!,
                { type: 'block' as const, id: block.id },
              ]),
              prose.at(-1)!,
            ],
          },
        ],
      })
      const { send, current } = stream(state)
      send('response.in_progress', {})
      const initial = current()
      await update(initial)
      const { interleaved, segments } = projectAssistantTimeline(initial)
      expect(interleaved).toBe(true)
      expect(segments).toHaveLength(count * 2 + 1)
      const reads = trackReads(segments.slice(0, -1), 'id')
      const blockReads = trackReads(initial.blocks!, 'type')
      for (const id of ['a', 'b']) {
        send('response.block.created', { block: command(id, 'streaming') })
        await update(current())
        expect(nodes('tool-running-toggle-' + id)).toHaveLength(1)
        expect(reads()).toBe(0)
      }
      const last = prose.at(-1)!
      send('response.output_text.delta', { item_id: last.id, delta: '!' })
      const lastNote = () =>
        renderer!.root.findAllByType('Markdown' as never).at(-1)!.props.children
      await update(current())
      expect(lastNote()).toBe(last.content + '!')
      await update(initial)
      expect(lastNote()).toBe(last.content)
      expect(nodes('tool-running-toggle-a')).toHaveLength(0)
      await update(current())
      expect(nodes('tool-running-toggle-b')).toHaveLength(1)
      send('response.block.created', {
        block: {
          id: 'progress',
          type: 'text',
          content: 'Check',
          process_kind: 'assistant_message',
          status: 'streaming',
        },
      })
      send('response.block.updated', {
        block_id: 'progress',
        updates: { content_delta: ' files', content_offset: 5 },
      })
      await update(current())
      expect(lastNote()).toBe('Check files')
      send('response.block.updated', { block_id: 'a', updates: { status: 'done' } })
      await update(current())
      expect(nodes('tool-running-toggle-a')).toHaveLength(0)
      expect(lastNote()).toBe('Check files')
      expect(blockReads()).toBe(0)
      expect(reads()).toBe(0)
    }
  )

  it.each(['groups', 'rows'])('updates only changed processing %s', async mode => {
    const count = 128
    const calls = Array.from({ length: count }, (_, index) => command(`call-${index}`, 'done'))
    const notes = calls.map((_, index) => ({
      id: `note-${index}`,
      type: 'text',
      content: `Note ${index}`,
      status: 'done',
    }))
    const progress = { id: 'progress', type: 'text', content: 'Checking', status: 'streaming' }
    const blocks = [
      ...(mode === 'groups' ? calls.flatMap((call, index) => [call, notes[index]!]) : notes),
      progress,
    ]
    const { send: dispatch, live } = stream(
      chatReducer([], {
        type: 'replace',
        messages: [{ id: 'message', role: 'assistant', subtaskId: 'turn', blocks, content: '' }],
      })
    )
    const send = async (name: string, data: Record<string, unknown>) => {
      dispatch(name, data)
      await update(live())
    }
    await send('response.in_progress', {})
    const first = live()
    const projected = projectAssistantTimeline(first)
    const groups = buildMessageDisplaySegments(projected.blocks, '')
    const entries = mode === 'groups' ? groups : groups[0]!.rows
    expect(entries).toHaveLength(mode === 'rows' ? count + 1 : count * 2)
    const reads = trackReads<{ id: string }>(entries.slice(0, -1), 'id')
    for (const suffix of ['!', '?']) {
      await send('response.block.updated', {
        block_id: 'progress',
        updates: { content_delta: suffix },
      })
      expect(reads()).toBe(0)
      const tail = renderer!.root.findAllByType('Markdown' as never).at(-1)!
      expect(tail.props.children).toBe(suffix === '!' ? 'Checking!' : 'Checking!?')
    }
    await update(first)
    expect(renderer!.root.findAllByType('Markdown' as never).at(-1)!.props.children).toBe(
      'Checking'
    )
    await update(live())
    expect(renderer!.root.findAllByType('Markdown' as never).at(-1)!.props.children).toBe(
      'Checking!?'
    )
    await send('response.block.created', { block: command('next', 'streaming') })
    expect(nodes('tool-running-toggle-next')).toHaveLength(1)
    expect(reads()).toBe(0)
  })

  it('retains a later tool viewport when an earlier thinking block appears and disappears', async () => {
    const blocks = Array.from({ length: 5 }, (_, index) => [
      tool(`tool-${index}`, 'done'),
      {
        id: `note-${index}`,
        type: index ? ('text' as const) : ('thinking' as const),
        status: 'done' as const,
        createdAt: 2,
        subtaskId: 'turn',
        content: `Note ${index}`,
      },
    ]).flat()
    const reply = message(blocks)
    await update(reply)
    await act(() => nodes('processing-segment-toggle').at(-1)!.props.onPress())
    const viewport = nodes('processing-segment-scroll')[0]
    expect(viewport).toBeDefined()
    for (const showThinkingBlocks of [true, false, true, false]) {
      await update(reply, true, { showThinkingBlocks })
      expect(nodes('processing-tool-segment')).toHaveLength(showThinkingBlocks ? 5 : 4)
      expect(nodes('processing-segment-scroll')[0] === viewport).toBe(true)
    }
  })

  it('refreshes input availability and callbacks even when every segment is retained', async () => {
    const payload = { kind: 'request_user_input' as const, requestId: 'question', questions: [] }
    const reply = message([
      {
        ...tool('question', 'streaming'),
        type: 'tool',
        toolName: 'request_user_input',
        renderPayload: payload,
      },
    ])
    for (const active of [true, false, true, false]) {
      const submit = vi.fn(async () => true)
      const skip = vi.fn(async () => true)
      await update(reply, true, {
        pendingInputKeys: new Set(active ? [requestUserInputPayloadKey(payload)!] : []),
        onRequestUserInputSubmit: submit,
        onRequestUserInputSkip: skip,
      })
      const input = renderer!.root.findByType('Input' as never)
      expect(input.props.active).toBe(active)
      expect(input.props.onRequestUserInputSubmit).toBe(submit)
      expect(input.props.onRequestUserInputSkip).toBe(skip)
      if (active) {
        await update({ ...reply, sessionOffset: -1 }, true, {
          pendingInputKeys: new Set([requestUserInputPayloadKey(payload)!]),
          onRequestUserInputSubmit: submit,
          onRequestUserInputSkip: skip,
        })
        expect(renderer!.root.findByType('Input' as never).props.active).toBe(false)
      }
    }
  })

  it('keeps final Markdown mounted when the runtime binds a different item ID', async () => {
    const reply = message([tool('first', 'done')], 'Answer')
    await update(reply)
    const markdown = renderer!.root.findByType('Markdown' as never)
    const onOutputCopied = vi.fn()
    await update(
      {
        ...reply,
        runtimeDisplayItems: [
          { type: 'block', id: 'first' },
          { type: 'assistant_text', id: 'bound', content: reply.content },
        ],
      },
      true,
      { onOutputCopied }
    )
    expect(renderer!.root.findByType('Markdown' as never) === markdown).toBe(true)
    expect(markdown.props.onOutputCopied).toBe(onOutputCopied)
  })

  it('does not mistake streaming commentary between tools for a completed turn', async () => {
    const first = tool('first', 'done')
    await update(message([first]))
    const segment = nodes('processing-tool-segment')[0]

    await update(message([first], '接下来检查目录。'))
    expect(nodes('completed-processing-message')).toHaveLength(0)
    expect(nodes('processing-tool-segment')[0] === segment).toBe(true)

    await update(
      message([
        first,
        {
          id: 'commentary',
          subtaskId: 'turn',
          type: 'text',
          content: '接下来检查目录。',
          status: 'done',
          createdAt: 2,
        },
        tool('next', 'streaming'),
      ])
    )
    expect(nodes('processing-tool-segment')[0] === segment).toBe(true)
    expect(nodes('processing-timeline-message')).toHaveLength(1)
  })

  it('renders the PC transcript order including tools between two prose items', async () => {
    const command = tool('command', 'done')
    await update({
      ...message([command], '检查进度。\n\n完成。'),
      status: 'completed',
      durationMs: 450_000,
      runtimeDisplayItems: [
        { id: 'progress', type: 'assistant_text', content: '检查进度。' },
        { id: 'command', type: 'block' },
        { id: 'reply', type: 'assistant_text', content: '完成。' },
      ],
    })
    const rendered = renderer!.root.findAll(
      node => node.type === ('Markdown' as never) || node.props.testID === 'processing-tool-segment'
    )
    expect(rendered.map(node => node.props.testID ?? node.props.children)).toEqual([
      '检查进度。',
      'processing-tool-segment',
      '完成。',
    ])
    expect(nodes('completed-processing-message')).toHaveLength(0)
    expect(renderer!.root.findAllByType('ActivityIndicator' as never)).toHaveLength(0)
  })

  it('keeps the active preview mounted between consecutive tool calls', async () => {
    await update(message([tool('first', 'streaming')]))
    const segment = nodes('processing-tool-segment')[0]
    const details = nodes('processing-segment-details')[0]

    await update(message([tool('first', 'done')]))
    expect(nodes('processing-tool-segment')[0] === segment).toBe(true)
    expect(nodes('processing-segment-details')[0] === details).toBe(true)

    await update(message([tool('first', 'done'), tool('second', 'streaming')]))
    expect(nodes('processing-tool-segment')[0] === segment).toBe(true)
    expect(nodes('processing-segment-details')[0] === details).toBe(true)

    await update(message([tool('first', 'done'), tool('second', 'done')]))
    expect(nodes('processing-tool-segment')[0] === segment).toBe(true)
    expect(nodes('processing-segment-details')[0] === details).toBe(true)
  })

  it('distinguishes background commands from reply progress until a late exit', async () => {
    const command = {
      ...tool('server', 'streaming'),
      renderPayload: { kind: 'command_execution', status: 'inProgress' },
    }
    const indicators = () => renderer!.root.findAllByType('ActivityIndicator' as never)
    const labels = () =>
      renderer!.root.findAllByType('Text' as never).map(node => node.props.children)
    await update(message([command]))
    expect(indicators().length).toBeGreaterThan(0)
    await update({ ...message([command]), status: 'completed' })
    expect(labels()).toContain('1 条命令在后台运行')
    expect(labels()).not.toContain('处理完成')
    expect(indicators()).toHaveLength(0)
    const toggle = nodes('processing-segment-toggle')[0]!
    expect(toggle.props.accessibilityState).toEqual({ expanded: false, disabled: false })
    await act(() => toggle.props.onPress())
    expect(labels()).toContain('后台运行中 · pwd')
    expect(indicators()).toHaveLength(0)

    await update({ ...message([tool('server', 'done')]), status: 'completed' })
    expect(labels()).not.toContain('1 条命令在后台运行')
    expect(labels()).toContain('处理完成')
    expect(indicators()).toHaveLength(0)
  })

  it('preserves explicit expansion through added tools and the completed turn summary', async () => {
    const first = tool('first', 'done')
    await update(message([first], '检查完成。'))
    await act(() => nodes('processing-segment-toggle')[0]!.props.onPress())
    const details = nodes('processing-segment-details')[0]
    expect(details).toBeDefined()

    await update(message([first, tool('second', 'done')], '检查完成。'))
    expect(nodes('processing-segment-details')[0] === details).toBe(true)

    await update({ ...message([first, tool('second', 'done')], '完成。'), status: 'completed' })
    expect(nodes('completed-processing-message')).toHaveLength(1)
    expect(
      nodes('completed-processing-content-message')[0]!.props.accessibilityElementsHidden
    ).toBe(true)
    await act(() => nodes('completed-processing-toggle-message')[0]!.props.onPress())
    expect(
      nodes('completed-processing-content-message')[0]!.props.accessibilityElementsHidden
    ).toBe(false)
    expect(nodes('processing-segment-details')[0] === details).toBe(true)
  })

  it('does not reopen a collapsed tool group when the next tool joins it', async () => {
    const first = tool('first', 'done')
    await update(message([first]))
    const groupToggle = () =>
      renderer!.root.findAll(
        node =>
          node.type === ('Pressable' as never) &&
          node.props.testID?.startsWith('tool-group-toggle-')
      )[0]!
    const toggle = groupToggle()
    const groupDetails = () =>
      renderer!.root.findAll(node => node.props.testID?.startsWith('tool-group-details-'))
    expect(groupDetails()).toHaveLength(0)
    await act(() => toggle.props.onPress())
    expect(groupDetails()).toHaveLength(1)
    await act(() => toggle.props.onPress())
    expect(groupDetails()).toHaveLength(0)

    await update(message([first, tool('second', 'done')]))
    expect(groupToggle() === toggle).toBe(true)
    expect(groupDetails()).toHaveLength(0)
  })

  it('shows and copies the entire command, keeping line breaks and whitespace after refresh', async () => {
    const long = '  rg -n "quoted input" ' + 'path/'.repeat(40) + '\n  echo "完成"  '
    const show = (input: Record<string, string>) =>
      update(
        message([
          { ...tool('shell', 'done'), type: 'tool', toolName: 'exec_command', toolInput: input },
        ])
      )
    await show({ cmd: long })
    const toggle = renderer!.root.find(node => node.props.testID?.startsWith('tool-group-toggle-'))
    const copy = () => nodes('tool-command-copy-shell')[0]!
    expect(nodes('tool-command-scroll-shell')).toHaveLength(0)
    await act(() => toggle.props.onPress())
    const scroller = nodes('tool-command-scroll-shell')[0]!
    expect(scroller.props.horizontal).toBe(true)
    expect(scroller.findAllByProps({ children: long })).toHaveLength(1)
    const failure = new Error('Clipboard unavailable')
    clipboard.mockRejectedValueOnce(failure)
    await act(async () => {
      await copy().props.onLongPress()
    })
    expect(copyError).toHaveBeenCalledWith(failure, { title: '无法复制命令' })
    await act(async () => {
      await copy().props.onLongPress()
    })
    expect(clipboard).toHaveBeenLastCalledWith(long)
    const changed = long + '\necho updated'
    await show({ command: changed, cwd: '/project' })
    await act(async () => {
      await copy().props.onLongPress()
    })
    expect(clipboard).toHaveBeenLastCalledWith(changed)
  })

  it('exposes the latest command during execution and on reopening its completed group', async () => {
    const command = 'git diff --stat ' + 'nested/'.repeat(25)
    const shell = (status: 'streaming' | 'done') =>
      message([
        {
          ...tool('live', status),
          type: 'tool',
          toolName: 'bash',
          toolInput: { commandLine: command },
        },
      ])
    await update(shell('streaming'))
    const toggle = nodes('tool-running-toggle-live')[0]!
    await act(() => toggle.props.onPress())
    expect(
      nodes('tool-command-scroll-live')[0]!.findAllByProps({ children: command })
    ).toHaveLength(1)
    await update(shell('done'))
    expect(nodes('tool-running-toggle-live')).toHaveLength(0)
    const group = renderer!.root.find(node => node.props.testID?.startsWith('tool-group-toggle-'))
    await act(() => group.props.onPress())
    await act(async () => {
      await nodes('tool-command-copy-live')[0]!.props.onLongPress()
    })
    expect(clipboard).toHaveBeenLastCalledWith(command)
  })

  it('keeps consecutive tool calls in one bounded scroll region through live and finished states', async () => {
    const calls = Array.from({ length: 14 }, (_, index) => tool(`tool-${index}`, 'done'))
    await update(message(calls))
    const summary = nodes('processing-segment-toggle')[0]!
    const viewport = nodes('processing-segment-scroll')[0]!
    expect(summary.props.accessibilityState.expanded).toBe(true)
    expect(viewport.props.style.maxHeight).toBe(160)
    expect(viewport.props.nestedScrollEnabled).toBe(true)

    // An ancestor press responder blocks the nested iOS scroller on plain command text.
    const details = viewport.findByProps({ testID: 'processing-segment-details' })
    const group = details.find(node => node.props.testID?.startsWith('tool-group-toggle-'))
    await act(() => group.props.onPress())
    expect(details.findAllByProps({ children: 'pwd' })).toHaveLength(calls.length)
    await act(() => details.props.onPress())
    expect(dismissKeyboard).toHaveBeenCalledOnce()

    await act(() => summary.props.onPress())
    expect(nodes('processing-segment-scroll')).toHaveLength(0)
    await update(message([...calls, tool('running', 'streaming')]))
    expect(summary.props.accessibilityState).toEqual({ expanded: true, disabled: true })
    expect(nodes('processing-segment-scroll')).toHaveLength(1)

    await update(message([...calls, tool('running', 'done')], '检查完成。'))
    expect(summary.props.accessibilityState).toEqual({ expanded: false, disabled: false })
    await act(() => summary.props.onPress())
    expect(nodes('processing-segment-scroll')).toHaveLength(1)
  })

  it('defers completion collapse while browsing and applies it on returning to the end', async () => {
    await update(message([tool('first', 'streaming')]))
    const completed = {
      ...message([tool('first', 'done')], '完成。'),
      status: 'completed' as const,
    }
    await update(completed, false)
    expect(nodes('processing-timeline-message')).toHaveLength(1)
    expect(nodes('processing-segment-details')).toHaveLength(1)

    await update(completed, true)
    expect(
      nodes('completed-processing-content-message')[0]!.props.accessibilityElementsHidden
    ).toBe(true)
    await update(completed, false)
    expect(
      nodes('completed-processing-content-message')[0]!.props.accessibilityElementsHidden
    ).toBe(true)

    await act(() => nodes('completed-processing-toggle-message')[0]!.props.onPress())
    expect(
      nodes('completed-processing-content-message')[0]!.props.accessibilityElementsHidden
    ).toBe(false)
  })

  it('holds the live tool preview while reading when commentary arrives', async () => {
    await update(message([tool('first', 'streaming')]), false)
    const commentary = message([tool('first', 'done')], '现在解释结果。')
    await update(commentary, false)
    expect(nodes('processing-segment-details')).toHaveLength(1)
    await update(commentary, true)
    expect(nodes('processing-segment-details')).toHaveLength(0)
  })

  it('does not rerender completed narrative blocks when only the reply tail changes', async () => {
    const blocks: ChatProcessingBlock[] = [
      {
        id: 'intro',
        type: 'text',
        subtaskId: 'turn',
        status: 'done',
        createdAt: 1,
        content: 'Stable introduction',
      },
      tool('first', 'done'),
    ]
    await update(message(blocks, 'Tail'))
    markdownRenders.mockClear()
    await update(message(blocks, 'Tail with additional text'))
    expect(markdownRenders.mock.calls).toEqual([['Tail with additional text']])
    const changed = [{ ...blocks[0]!, content: 'Corrected introduction' }, blocks[1]!]
    await update(message(changed, 'Tail with additional text'))
    expect(markdownRenders).toHaveBeenCalledWith('Corrected introduction')
  })

  it('waits for a child to finish and shows its final duration before folding', async () => {
    const agent: ChatProcessingBlock = {
      id: 'agent',
      type: 'subagent',
      subtaskId: 'turn',
      agentThreadId: 'child',
      status: 'streaming',
      createdAt: 1001,
    }
    const parent: ChatMessage = {
      ...message([tool('command', 'done'), agent], 'Ready'),
      subtaskId: 'turn',
      status: 'completed',
    }
    await update(parent)
    expect(nodes('completed-processing-message')).toHaveLength(0)
    const [completed] = chatReducer([parent], {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'turn',
          data: { block_id: 'agent', updates: { status: 'done', completed_at: 5001 } },
        },
      },
    })
    await update(completed!)
    expect(nodes('completed-processing-message')).toHaveLength(1)
    expect(
      nodes('completed-processing-toggle-message')[0]!.findByType('Text' as never).props.children
    ).toBe('用时 5秒')
    await update(parent)
    expect(nodes('completed-processing-message')).toHaveLength(0)
    await update(completed!)
    expect(nodes('completed-processing-message')).toHaveLength(1)
  })

  it('shows an error icon instead of a success checkmark on collapsed failed turns', async () => {
    const failed = {
      ...message([tool('first', 'error')], '执行失败。'),
      status: 'failed' as const,
    }
    await update(failed)
    const toggle = nodes('completed-processing-toggle-message')[0]!
    const icons = toggle.findAllByType('Icon' as never)
    expect(icons.some(icon => icon.props.name === 'alert-circle-outline')).toBe(true)
    expect(icons.some(icon => icon.props.name === 'checkmark-circle-outline')).toBe(false)
  })
})
