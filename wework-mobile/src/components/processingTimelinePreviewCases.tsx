import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { chatReducer } from '@/domain/chatReducer'
import type { Attachment, ChatMessage, ChatProcessingBlock } from '@/types/runtime'
import { ProcessingTimeline } from './ProcessingTimeline'
import { FilePreviewContext, type MobileFilePreviewActions } from './files/FilePreviewContext'

export function processingTimelinePreviewCases() {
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
    const release = vi.fn()
    const invalidate = vi.fn()
    const acquireImage = vi
      .fn()
      .mockRejectedValueOnce(new Error('Remote control is disabled for this app device'))
      .mockResolvedValueOnce({ document: { uri: 'file:///old.webp' }, release, invalidate })
      .mockResolvedValueOnce({ document: { uri: 'file:///image.webp' }, release, invalidate })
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
      { target: null, openAttachment, acquireImage }
    )
    const retry = () => button('generated-image-error-read-retry').props.onPress()
    expect(acquireImage).toHaveBeenCalledOnce()
    await act(retry)
    const image = () => renderer.root.findByProps({ testID: 'generated-image' })
    expect(image().props.source.uri).toBe('file:///old.webp')
    await act(() => image().props.onError({ nativeEvent: { error: 'decode failed' } }))
    await act(retry)
    expect(invalidate).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(image().props.source.uri).toBe('file:///image.webp')
    await act(() => button('generated-image-preview-read').props.onPress())
    expect(openAttachment).toHaveBeenCalledWith(acquireImage.mock.calls[0]![0])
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

  it('deduplicates streamed images by device and alias, then replaces an already visible file', async () => {
    const acquireImage = vi.fn().mockImplementation(async (file: Attachment) => ({
      document: { uri: 'file:///' + file.workspace_file!.path },
      invalidate: vi.fn(),
      release: vi.fn(),
    }))
    const preview = {
      target: { deviceId: 'device', path: '/repo' },
      isCurrentFileDevice: (id: string) => id === 'device',
      acquireImage,
    } as unknown as MobileFilePreviewActions
    const payload = (path: string, deviceId: string) => ({
      kind: 'image_generation',
      source: { type: 'workspace_file', deviceId, workspacePath: '/repo', path },
    })
    let state: ChatMessage[] = []
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    }
    const append = (id: string, render_payload: Record<string, unknown>) =>
      dispatch('response.block.created', {
        block: {
          id,
          type: 'tool',
          tool_name: 'image_generation',
          status: 'streaming',
          render_payload,
        },
      })
    let mounted = false
    const paint = () =>
      act(() => {
        const tree = (
          <FilePreviewContext.Provider value={preview}>
            <ProcessingTimeline message={state[0]!} />
          </FilePreviewContext.Provider>
        )
        if (mounted) renderer.update(tree)
        else renderer = create(tree)
        mounted = true
      })
    append('first', { ...payload('first.png', 'device'), savedPath: 'alias.png' })
    await paint()
    expect(button('generated-image-preview-first')).toBeDefined()
    append('duplicate', payload('alias.png', 'device'))
    await paint()
    expect(button('generated-image-preview-duplicate')).toBeUndefined()
    expect(acquireImage).toHaveBeenCalledOnce()
    append('remote', payload('first.png', 'other'))
    await paint()
    expect(button('generated-image-preview-remote')).toBeDefined()
    expect(acquireImage).toHaveBeenCalledTimes(2)
    dispatch('response.block.updated', {
      block_id: 'first',
      updates: { status: 'done', render_payload: payload('new.png', 'device') },
    })
    await paint()
    expect(button('generated-image-preview-duplicate')).toBeDefined()
    const image = button('generated-image-preview-first').findByProps({ testID: 'generated-image' })
    expect(image.props.source.uri).toBe('file:///new.png')
    dispatch('response.output_text.done', { item_id: 'reply', text: '![new](new.png)' })
    dispatch('response.completed', {})
    await paint()
    const markdown = renderer.root.findByType('Markdown' as never)
    expect(markdown.props.galleryPaths).toEqual(new Set(['/repo/new.png', '/repo/alias.png']))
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
}
