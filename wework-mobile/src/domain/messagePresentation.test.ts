import { describe, expect, it } from 'vitest'

import type { ChatProcessingBlock, ChatToolBlock } from '@/types/runtime'
import { chatReducer } from './chatReducer'
import {
  buildMessageDisplayRows,
  buildMessageDisplaySegments,
  buildThinkingPreview,
  generatedImagesFromBlocks,
  getToolActivityKind,
  type MessageDisplayRow,
  processingActivityStats,
  processingDurationLabel,
  processingSegmentTitle,
  shouldCollapseCompletedProcessing,
} from './messagePresentation'
import {
  createIndexedEditor,
  editToolRows,
  initializeToolRows,
  itemRanges,
  toolRowIndex,
  toolRowSlot,
} from './transcriptRows'

function tool(
  id: string,
  toolName: string,
  status: ChatToolBlock['status'] = 'done',
  toolInput?: Record<string, unknown>
): ChatToolBlock {
  return {
    id,
    subtaskId: 'turn-1',
    type: 'tool',
    toolName,
    toolInput,
    status,
    createdAt: 1,
  }
}

describe('messagePresentation', () => {
  it('releases only the matching image aliases when a generated file changes', () => {
    const payload = (path: string, savedPath?: string) => ({
      kind: 'image_generation',
      source: { type: 'workspace_file', deviceId: 'device', workspacePath: '/repo', path },
      savedPath,
    })
    const image = (id: string, renderPayload: object) => ({
      ...tool(id, 'image_generation', 'streaming'),
      renderPayload,
    })
    const original = chatReducer([], {
      type: 'replace',
      messages: [
        {
          id: 'reply',
          subtaskId: 'turn-1',
          role: 'assistant',
          content: '',
          status: 'streaming',
          blocks: [
            { ...tool('command', 'exec_command') },
            image('a', payload('a.png', 'b.png')),
            image('b', payload('b.png', 'c.png')),
            image('c', payload('c.png')),
          ],
        },
      ],
    })
    const ids = (state: typeof original) =>
      generatedImagesFromBlocks(state[0]!.blocks).map(item => item.id)
    const change = (state: typeof original, id: string, render_payload: object) =>
      chatReducer(state, {
        type: 'stream',
        event: {
          name: 'response.block.updated',
          payload: {
            subtaskId: 'turn-1',
            data: { block_id: id, updates: { status: 'done', render_payload } },
          },
        },
      })
    expect(ids(original)).toEqual(['a'])
    let reads = 0
    Object.defineProperty(original[0]!.blocks![0]!, 'type', {
      get() {
        reads++
        return 'tool'
      },
    })
    const cleared = { kind: 'image_generation', source: null }
    const replaced = change(original, 'a', payload('new.png'))
    expect(ids(replaced)).toEqual(['a', 'b'])
    expect(ids(change(replaced, 'b', cleared))).toEqual(['a', 'c'])
    expect(ids(change(original, 'a', cleared))).toEqual(['b'])
    expect(ids(original)).toEqual(['a'])
    expect(reads).toBe(0)
  })

  it.each([8, 64, 512])('extends a rendered timeline without rereading %i tools', count => {
    const edit = createIndexedEditor<MessageDisplayRow>()
    const command = (id: string, status: ChatToolBlock['status'] = 'streaming') =>
      buildMessageDisplayRows([tool(id, 'exec_command', status)], '')[0]!
    let reads = 0
    const initial = Array.from({ length: count }, (_, index) => ({
      ...command(`call-${index}`),
      get id() {
        reads++
        return `call-${index}`
      },
    }))
    const before = itemRanges(initial)
    reads = 0
    const first = edit(initial, count, command('first'))
    const edited = edit(first, count, command('first', 'done'))
    const second = edit(edited, count + 1, command('second'))
    const fork = edit(initial, count, command('fork'))
    const snapshots = [initial, first, edited, second, fork]
    const rendered = snapshots.map(snapshot => itemRanges(snapshot))
    expect(reads).toBe(0)
    // A fresh render must produce the same keys, parents and live tail for every branch.
    for (const [index, ranges] of rendered.entries()) {
      expect(ranges[0]).toBe(before[0])
      expect(ranges).toEqual(itemRanges([...snapshots[index]!]))
    }
  })

  it('uses current positions and keys when a new timeline switches render modes', () => {
    const edit = createIndexedEditor<ChatToolBlock>()
    const custom = (items: ChatToolBlock[], offset: number) =>
      itemRanges(
        items,
        () => offset,
        item => `${offset}-${item.id}`
      )
    const initial = [tool('a', 'exec_command')]
    custom(initial, 8)
    const next = edit(initial, 1, tool('b', 'exec_command'))
    const direct = itemRanges(next)
    expect(custom(next, 64)).toEqual(custom([...next], 64))
    expect(itemRanges(next)).toBe(direct)
  })

  it('keeps sparse tool rows stable across merges, deletion, replay and a fork', () => {
    const slots = [0, 7, 8, 63, 64, 65, 72, 512]
    let reads = 0
    const initial = initializeToolRows(
      slots.map(slot => ({
        get id() {
          reads++
          return 't' + slot
        },
      })),
      slots
    )
    const tail = itemRanges(initial).at(-1)
    reads = 0
    const merged = editToolRows(initial, 1, 3, { id: 'group' })
    const paired = editToolRows(merged, 2, 2, { id: 'pair' })
    const fork = editToolRows(merged, 2, 1)
    const trimmed = editToolRows(paired, 3, 2)
    const appended = editToolRows(trimmed, 3, 0, { id: 'new' }, 513)
    expect(itemRanges(paired).at(-1)).toBe(tail)
    expect(toolRowIndex(merged, 8)).toBeUndefined()
    expect(toolRowIndex(fork, 64)).toBeUndefined()
    expect(reads).toBe(0)
    const check = (rows: typeof initial, positions: number[], ids: string[]) => {
      const expected = ids.map(id => ({ id }))
      expect(rows.map(row => row.id)).toEqual(ids)
      expect([...rows]).toEqual(expected)
      expect(rows.at(-1)).toEqual(expected.at(-1))
      expect(JSON.stringify(rows)).toBe(JSON.stringify(expected))
      expect(rows.map((_, index) => toolRowSlot(rows, index))).toEqual(positions)
      expect(positions.map(slot => toolRowIndex(rows, slot))).toEqual([...ids.keys()])
      expect(itemRanges(rows)).toEqual(itemRanges(initializeToolRows(expected, positions)))
    }
    check(
      initial,
      slots,
      slots.map(slot => 't' + slot)
    )
    check(fork, [0, 7, 65, 72, 512], ['t0', 'group', 't65', 't72', 't512'])
    check(paired, [0, 7, 64, 72, 512], ['t0', 'group', 'pair', 't72', 't512'])
    check(trimmed, [0, 7, 64], ['t0', 'group', 'pair'])
    check(appended, [0, 7, 64, 513], ['t0', 'group', 'pair', 'new'])
    const empty = editToolRows(trimmed, 0, 3)
    check(empty, [], [])
    check(editToolRows(empty, 0, 0, { id: 'again' }), [0], ['again'])
    expect(() => editToolRows(trimmed, 3, 0, { id: 'duplicate' }, 64)).toThrow(RangeError)
  })

  it('hides completed thinking and keeps narrative/tool order', () => {
    const blocks: ChatProcessingBlock[] = [
      {
        id: 'thinking-1',
        subtaskId: 'turn-1',
        type: 'thinking',
        content: '内部思考',
        status: 'done',
        createdAt: 1,
      },
      {
        id: 'text-1',
        subtaskId: 'turn-1',
        type: 'text',
        content: '第一段',
        status: 'done',
        createdAt: 2,
      },
      tool('web-1', 'web_search'),
      {
        id: 'text-2',
        subtaskId: 'turn-1',
        type: 'text',
        content: '最终内容',
        status: 'done',
        createdAt: 4,
      },
    ]

    expect(buildMessageDisplayRows(blocks, '最终内容')).toMatchObject([
      { type: 'narrative', block: { id: 'text-1' } },
      { type: 'tool-group', label: '已搜索网页' },
    ])
  })

  it('groups consecutive completed tools by Wework activity kind', () => {
    const rows = buildMessageDisplayRows(
      [tool('web-1', 'web_search'), tool('web-2', 'web_search'), tool('read-1', 'read_file')],
      ''
    )

    expect(rows).toMatchObject([
      { type: 'tool-group', kind: 'web', label: '已搜索网页' },
      { type: 'tool-group', kind: 'file', label: '已读取 1 个文件' },
    ])
  })

  it('classifies command activity from the normalized command input', () => {
    expect(getToolActivityKind(tool('search-1', 'bash', 'done', { command: 'rg TODO src' }))).toBe(
      'search'
    )
    expect(
      getToolActivityKind(tool('read-1', 'bash', 'done', { command: 'sed -n 1,20p a.ts' }))
    ).toBe('file')
    expect(getToolActivityKind(tool('edit-1', 'mcp__codex__edit_file'))).toBe('edit')
    expect(getToolActivityKind(tool('read-2', 'functions.read_file'))).toBe('file')
    expect(getToolActivityKind(tool('repl-1', 'mcp__node_repl__js'))).toBe('command')
  })

  it('reduces active thinking to the latest plain-text sentence', () => {
    expect(buildThinkingPreview('先分析。\n\n**现在检查** `App.tsx`！')).toBe('现在检查 App.tsx')
  })

  it('uses file change blocks instead of the redundant completed patch tool', () => {
    const blocks: ChatProcessingBlock[] = [
      tool('patch-1', 'apply_patch', 'done', { patch: '*** Add File: abc.txt' }),
      {
        id: 'files-1',
        subtaskId: 'turn-1',
        type: 'file_changes',
        status: 'done',
        createdAt: 2,
        fileChanges: {
          fileCount: 1,
          additions: 1,
          deletions: 0,
          files: [
            {
              path: 'abc.txt',
              changeType: 'created',
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
        },
      },
    ]

    expect(buildMessageDisplayRows(blocks, '完成')).toMatchObject([
      {
        type: 'file-changes',
        block: { fileChanges: { files: [{ path: 'abc.txt', changeType: 'created' }] } },
      },
    ])
    const question = tool('question', 'request_user_input')
    question.renderPayload = { kind: 'request_user_input', questions: [] }
    const acrossQuestion = buildMessageDisplaySegments([blocks[0]!, question, blocks[1]!], '')
    expect(acrossQuestion.map(group => group.rows.map(row => row.id))).toEqual([
      ['question'],
      ['files-1'],
    ])
  })

  it('collapses completed processing while keeping only the final answer outside', () => {
    const blocks = [
      tool('search-1', 'exec_command', 'done', { cmd: 'rg abc .' }),
      {
        id: 'intermediate-1',
        subtaskId: 'turn-1',
        type: 'text' as const,
        content: '先检查目录。',
        status: 'done' as const,
        createdAt: 2_000,
      },
    ]
    const rows = buildMessageDisplayRows(blocks, '已经完成。')

    expect(shouldCollapseCompletedProcessing(blocks, '已经完成。', rows, 'completed')).toBe(true)
    expect(shouldCollapseCompletedProcessing(blocks, '仍在回复。', rows, 'streaming')).toBe(false)
    expect(shouldCollapseCompletedProcessing(blocks, '尚未开始。', rows, 'pending')).toBe(false)
    expect(shouldCollapseCompletedProcessing(blocks, '执行失败。', rows, 'failed')).toBe(true)
    expect(shouldCollapseCompletedProcessing(blocks, '', rows, 'completed')).toBe(false)
    const active = [tool('running', 'exec_command', 'streaming')]
    expect(shouldCollapseCompletedProcessing(active, '还有工具执行中。', rows, 'completed')).toBe(
      false
    )
    expect(processingDurationLabel(blocks, 1_000, 12_000)).toBe('用时 11秒')
    expect(processingDurationLabel(blocks, 0, undefined, 169_000)).toBe('用时 2分49秒')
    expect(processingDurationLabel(blocks, 0, undefined, 3_665_000)).toBe('用时 1小时1分5秒')
  })

  it.each([
    [999, '处理完成'],
    [154000, '用时 2分34秒'],
    [664000, '用时 11分4秒'],
    [3600000, '用时 1小时'],
    [90061000, '用时 1天1小时1分1秒'],
  ] as const)(
    'formats the executor duration %i without rescaling its units',
    (duration, expected) => {
      expect(processingDurationLabel([], 0, 100, duration)).toBe(expected)
    }
  )

  it('matches Wework processing segments and aggregate tool stats', () => {
    const blocks: ChatProcessingBlock[] = [
      tool('search-1', 'exec_command', 'done', { cmd: 'rg abc src' }),
      tool('read-1', 'read_file', 'done', { path: 'src/App.tsx' }),
      {
        id: 'narrative-1',
        subtaskId: 'turn-1',
        type: 'text',
        content: '接着修改文件。',
        status: 'done',
        createdAt: 2,
      },
      {
        id: 'files-1',
        subtaskId: 'turn-1',
        type: 'file_changes',
        status: 'done',
        createdAt: 3,
        fileChanges: {
          fileCount: 2,
          additions: 3,
          deletions: 1,
          files: [
            {
              path: 'src/App.tsx',
              changeType: 'modified',
              additions: 2,
              deletions: 1,
              binary: false,
            },
            {
              path: 'src/new.ts',
              changeType: 'created',
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
        },
      },
    ]

    const segments = buildMessageDisplaySegments(blocks, '完成。')

    expect(segments.map(segment => segment.kind)).toEqual(['tool', 'narrative', 'tool'])
    expect(processingActivityStats(segments[0]!.rows)).toEqual({
      command: 0,
      file: 1,
      search: 1,
      edit: 0,
      other: 0,
    })
    expect(processingSegmentTitle(processingActivityStats(segments[0]!.rows))).toBe('调用 2 个工具')
    expect(processingSegmentTitle(processingActivityStats(segments[2]!.rows))).toBe('编辑 2 个文件')
  })

  it('keeps every supported special block in the same presentation pipeline', () => {
    const request = tool('request-1', 'request_user_input')
    request.renderPayload = {
      kind: 'request_user_input',
      questions: [{ header: '选择', question: '继续吗？', options: [{ label: '继续' }] }],
    }
    const image = tool('image-1', 'image_generation')
    image.renderPayload = {
      kind: 'image_generation',
      imageBase64: 'aW1hZ2U=',
      revisedPrompt: 'A generated preview',
    }
    const blocks: ChatProcessingBlock[] = [
      {
        id: 'thinking-1',
        subtaskId: 'turn-1',
        type: 'thinking',
        content: '内部思考',
        status: 'done',
        createdAt: 1,
      },
      tool('guidance-1', 'conversation_guidance'),
      tool('compact-1', 'contextcompaction'),
      request,
      image,
      {
        id: 'plan-1',
        subtaskId: 'turn-1',
        type: 'plan',
        content: '执行计划',
        status: 'done',
        createdAt: 2,
      },
      {
        id: 'error-1',
        subtaskId: 'turn-1',
        type: 'error',
        content: '执行失败',
        status: 'error',
        createdAt: 3,
      },
    ]

    const segments = buildMessageDisplaySegments(blocks, '')
    const visibleIds = segments.flatMap(segment => segment.rows.map(row => row.id))

    expect(visibleIds.some(id => id.includes('thinking-1'))).toBe(false)
    expect(visibleIds).toContain('guidance-1')
    expect(visibleIds).toContain('compact-1')
    expect(visibleIds).toContain('request-1')
    expect(visibleIds).toContain('image-1')
    expect(visibleIds).toContain('plan-1')
    expect(visibleIds).toContain('error-1')
    expect(generatedImagesFromBlocks(blocks)).toEqual([
      {
        id: 'image-1',
        src: 'data:image/png;base64,aW1hZ2U=',
        alt: 'A generated preview',
        mimeType: 'image/png',
        fileExtension: '.png',
        size: 0,
      },
    ])
  })

  it('hides transport-only tools but preserves an active reconnect indicator', () => {
    const rows = buildMessageDisplayRows(
      [
        tool('stdin-1', 'write_stdin'),
        tool('reconnect-done', 'runtime_reconnecting'),
        tool('reconnect-live', 'runtime_reconnecting', 'streaming'),
      ],
      ''
    )

    expect(rows).toMatchObject([{ type: 'tool', id: 'reconnect-live' }])
  })

  it('merges consecutive file change snapshots like Wework', () => {
    const makeFileChange = (id: string, additions: number): ChatProcessingBlock => ({
      id,
      subtaskId: 'turn-1',
      type: 'file_changes',
      status: 'done',
      createdAt: additions,
      fileChanges: {
        fileCount: 1,
        additions,
        deletions: 0,
        files: [
          {
            path: 'src/App.tsx',
            changeType: 'modified',
            additions,
            deletions: 0,
            binary: false,
          },
        ],
      },
    })

    expect(
      buildMessageDisplayRows([makeFileChange('files-1', 1), makeFileChange('files-2', 2)], '')
    ).toMatchObject([
      {
        type: 'file-changes',
        block: { fileChanges: { fileCount: 1, additions: 3, files: [{ additions: 3 }] } },
      },
    ])
  })

  it('keeps different diff artifacts separate so file actions retain their real source', () => {
    const changes = (artifactId: string): ChatProcessingBlock => ({
      id: artifactId,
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
        source: {
          version: 1,
          status: 'active',
          artifact_id: artifactId,
          device_id: 'original',
          workspace_path: '/work',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [
            { path: 'a.ts', change_type: 'modified', additions: 1, deletions: 0, binary: false },
          ],
        },
      },
    })
    const rows = buildMessageDisplayRows([changes('first'), changes('second')], '')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ block: { fileChanges: { source: { artifact_id: 'first' } } } })
    expect(rows[1]).toMatchObject({ block: { fileChanges: { source: { artifact_id: 'second' } } } })
    expect(buildMessageDisplayRows([changes('same'), changes('same')], '')).toMatchObject([
      { block: { fileChanges: { source: { artifact_id: 'same' } } } },
    ])
  })

  it('retains workspace image metadata and rejects incomplete references and unsupported image types', () => {
    const image = tool('generated', 'image_generation')
    image.renderPayload = {
      mimeType: 'image/webp',
      size: 70,
      width: 20,
      height: 30,
      source: {
        type: 'workspace_file',
        deviceId: 'original',
        workspacePath: '/work',
        path: 'generated.webp',
      },
    }
    expect(generatedImagesFromBlocks([image])).toEqual([
      {
        id: 'generated',
        alt: 'Generated image',
        mimeType: 'image/webp',
        fileExtension: '.webp',
        size: 70,
        width: 20,
        height: 30,
        workspaceFile: { device_id: 'original', workspace_path: '/work', path: 'generated.webp' },
      },
    ])
    expect(
      generatedImagesFromBlocks([
        { ...image, renderPayload: { source: { type: 'workspace_file', path: 'missing.png' } } },
      ])
    ).toEqual([])
    expect(
      generatedImagesFromBlocks([
        { ...image, renderPayload: { mimeType: 'text/html', imageBase64: 'abcd' } },
      ])
    ).toEqual([])
  })
})
