import { RestoredPageContext } from '@/hooks/transcriptPresentation'
import { showErrorAlert } from '@/services/errorAlerts'
import React from 'react'
import { Linking } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createVisualizationResources } from '@/services/mobileVisualization'
import { MobileVisualizationPreview } from './files/MobileVisualizationPreview'
import { AssistantMarkdown } from './AssistantMarkdown'
import {
  createStreamingVisualizationSplitter,
  splitCodexInlineVisualizations,
} from '../../../packages/chat-core/src/codex-directives'
import { FilePreviewContext, type MobileFilePreviewActions } from './files/FilePreviewContext'

const nativeRender = vi.hoisted(() => vi.fn())
const appearance = vi.hoisted(() => ({ colors: { elevation: { level1: '#fff', level2: '#eee' } } }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@/services/errorAlerts', () => ({
  showErrorAlert: vi.fn(),
  copyErrorDetails: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  View: 'View',
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn().mockResolvedValue(undefined) },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}))
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }))
vi.mock('react-native-enriched-markdown', () => ({
  EnrichedMarkdownText: (props: Record<string, unknown>) => {
    nativeRender(props)
    return React.createElement('Markdown', props)
  },
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn().mockResolvedValue(undefined) }))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'Spinner',
  Text: 'Text',
  useTheme: () => appearance,
}))

describe('AssistantMarkdown preview links', () => {
  let renderer: ReactTestRenderer | undefined
  afterEach(async () => {
    if (renderer) await act(() => renderer!.unmount())
    renderer = undefined
    vi.clearAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  async function render(
    context: MobileFilePreviewActions | null = null,
    content = '[file](src/main.ts) ![external](https://images.example/test.png)',
    onOutputCopied?: (kind: 'assistant_message' | 'code_block') => void,
    streaming = false
  ) {
    await act(() => {
      renderer = create(
        <FilePreviewContext.Provider value={context}>
          <AssistantMarkdown streaming={streaming} onOutputCopied={onOutputCopied}>
            {content}
          </AssistantMarkdown>
        </FilePreviewContext.Provider>
      )
    })
    return renderer!.root.findByType('Markdown' as never)
  }
  it('keeps paragraph and list line heights consistent with font scaling enabled', async () => {
    const markdown = await render(
      null,
      '最新结果\n\n- 分支 \`fix/mobile-message-attachment-strip\`'
    )
    const { paragraph, list, code } = markdown.props.markdownStyle
    expect(paragraph).toMatchObject({ fontSize: 16, lineHeight: 23, marginBottom: 8 })
    expect(list).toMatchObject({ fontSize: 16, lineHeight: 23, itemSpacing: 3 })
    expect(code.fontSize).toBeLessThan(paragraph.fontSize)
    expect(markdown.props.allowFontScaling).toBe(true)
    await act(() =>
      renderer!.update(
        <AssistantMarkdown streaming muted>
          检查中
        </AssistantMarkdown>
      )
    )
    const progress = renderer!.root.findByType('Markdown' as never)
    expect(progress.props.markdownStyle.list).toMatchObject({ itemSpacing: 2, marginBottom: 6 })
    expect(progress.props.markdownStyle.paragraph).toMatchObject({
      fontSize: paragraph.fontSize,
      lineHeight: paragraph.lineHeight,
    })
  })
  it('delegates file and external links to the unified preview routing without image credentials', async () => {
    const openLink = vi.fn()
    const markdown = await render({ target: null, openLink } as unknown as MobileFilePreviewActions)
    for (const url of ['src/main.ts#L10', 'https://example.test'])
      await act(() => markdown.props.onLinkPress({ url }))
    expect(openLink.mock.calls).toEqual([['src/main.ts#L10'], ['https://example.test']])
    expect(Linking.openURL).not.toHaveBeenCalled()
    expect(markdown.props.imageRequestHeaders).toBeUndefined()
  })
  it.each([true, false])(
    'provides deduplicated file-image preview entries without network work during streaming (%s)',
    async available => {
      const openLink = vi.fn()
      const acquireImage = vi.fn()
      await render(
        {
          acquireImage,
          target: available ? { deviceId: 'cloud', path: '/workspace' } : null,
          openLink,
        } as unknown as MobileFilePreviewActions,
        '![绝对图](/workspace/output.png) ![相对图](<images/a b.webp>) ![重复](/workspace/output.png) ![外部图](https://images.example/test.png)',
        undefined,
        true
      )
      expect(acquireImage).not.toHaveBeenCalled()
      const buttons = renderer!.root.findAll(node => node.type === ('Pressable' as never))
      expect(buttons).toHaveLength(2)
      expect(openLink).not.toHaveBeenCalled()
      expect(Linking.openURL).not.toHaveBeenCalled()
      for (const button of buttons) {
        expect(button.props.disabled).toBe(!available)
        if (available) await act(() => button.props.onPress())
      }
      if (available)
        expect(openLink.mock.calls).toEqual([['/workspace/output.png'], ['images/a b.webp']])
    }
  )
  it('loads completed images in place once and leaves code, links and other sections alone', async () => {
    const pending = Promise.withResolvers<unknown>()
    const acquireImage = vi.fn(() => pending.promise)
    const release = vi.fn()
    const context = {
      target: { deviceId: 'desktop', path: '/repo' },
      acquireImage,
    } as unknown as MobileFilePreviewActions
    const content = [
      '## 1. 建模',
      '![](/repo/model.png)',
      '## 2. 测量',
      '![重复](/repo/model.png)',
      '`![code](secret.png)` [链接](file.png) ![web](https://example.test/a.png)',
    ].join('\n\n')
    const tree = (streaming: boolean) => (
      <FilePreviewContext.Provider value={context}>
        <AssistantMarkdown streaming={streaming}>{content}</AssistantMarkdown>
      </FilePreviewContext.Provider>
    )
    await act(() => {
      renderer = create(tree(true))
    })
    expect(acquireImage).not.toHaveBeenCalled()
    await act(() => renderer!.update(tree(false)))
    expect(acquireImage).toHaveBeenCalledExactlyOnceWith('/repo/model.png', expect.anything())
    const blocks = () => renderer!.root.findAllByType('Markdown' as never)
    expect(blocks().map(node => node.props.markdown)).toContain('图片加载中…')
    nativeRender.mockClear()
    await act(async () =>
      pending.resolve({ document: { uri: 'file:///cache/model.png' }, release })
    )
    expect(nativeRender.mock.calls.map(([props]) => props.markdown)).toEqual([
      '![](<file:///cache/model.png>)',
      '![重复](<file:///cache/model.png>)',
    ])
    expect(blocks().at(-1)!.props.markdown).toContain('![web](https://example.test/a.png)')
    await act(() => blocks()[0]!.props.contextMenuItems[0].onPress())
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(content)
    await act(() => renderer!.unmount())
    renderer = undefined
    expect(release).toHaveBeenCalledOnce()
  })

  it('keeps a standalone generated file in its gallery without hiding other local images', async () => {
    const acquireImage = vi
      .fn()
      .mockResolvedValue({ document: { uri: 'file:///other.png' }, release: vi.fn() })
    const owner = {
      target: { deviceId: 'pc', path: '/repo' },
      acquireImage,
    } as unknown as MobileFilePreviewActions
    await act(() => {
      renderer = create(
        <FilePreviewContext.Provider value={owner}>
          <AssistantMarkdown galleryPaths={new Set(['/repo/plot.png'])}>
            {'![generated](plot.png)\n\n![other](other.png)'}
          </AssistantMarkdown>
        </FilePreviewContext.Provider>
      )
    })
    expect(acquireImage).toHaveBeenCalledExactlyOnceWith('other.png', expect.anything())
    expect(renderer!.root.findByType('Markdown' as never).props.markdown).toContain(
      'file:///other.png'
    )
  })

  it('discards late device results and retries only the failed image', async () => {
    const pending = Promise.withResolvers<unknown>()
    const previous = vi.fn(() => pending.promise)
    const release = vi.fn()
    const next = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ document: { uri: 'file:///cache/new.png' }, release: vi.fn() })
    const tree = (acquireImage: unknown) => (
      <FilePreviewContext.Provider value={{ acquireImage } as MobileFilePreviewActions}>
        <AssistantMarkdown>{'![图][id]\n\n[id]: <images/a b.png>'}</AssistantMarkdown>
      </FilePreviewContext.Provider>
    )
    await act(() => {
      renderer = create(tree(previous))
    })
    await act(() => renderer!.update(tree(next)))
    expect(previous).toHaveBeenCalledWith(
      'images/a b.png',
      expect.objectContaining({ aborted: true })
    )
    await act(async () => pending.resolve({ document: { uri: 'file:///cache/old.png' }, release }))
    expect(release).toHaveBeenCalledOnce()
    const markdown = () => renderer!.root.findByType('Markdown' as never).props.markdown
    expect(markdown()).toContain('图片加载失败')
    await act(async () =>
      renderer!.root.findByProps({ testID: 'markdown-image-error-0-retry' }).props.onPress()
    )
    expect(markdown()).toContain('![图](<file:///cache/new.png>)')
    expect(next).toHaveBeenCalledTimes(2)
  })
  it('opens safe external links without a workspace and shows native open errors', async () => {
    const markdown = await render()
    await act(() => markdown.props.onLinkPress({ url: 'https://example.test' }))
    expect(Linking.openURL).toHaveBeenCalledWith('https://example.test')
    vi.mocked(Linking.openURL).mockRejectedValueOnce(new Error('No browser available'))
    await act(() => markdown.props.onLinkPress({ url: 'https://example.test/failure' }))
    expect(showErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'No browser available' }),
      { title: '无法打开链接' }
    )
  })
  it.each(['src/main.ts', 'file:///etc/hosts', 'javascript:alert(1)'])(
    'never dispatches unavailable file or unsafe links to the OS: %s',
    async url => {
      const markdown = await render()
      await act(() => markdown.props.onLinkPress({ url }))
      expect(Linking.openURL).not.toHaveBeenCalled()
      expect(showErrorAlert).toHaveBeenCalledOnce()
    }
  )

  it('uses native selection, Markdown copy and progressive code headers on both platforms', async () => {
    const markdown = await render(null, '```ts\nconst answer = 42\n```')
    expect(markdown.props).toMatchObject({
      selectable: true,
      allowFontScaling: true,
      flavor: 'github',
      selectionMenuConfig: { copy: { label: '复制' }, copyAsMarkdown: { enabled: true } },
      streamingConfig: { codeBlockMode: 'progressive', tableMode: 'progressive' },
    })
    await act(() => markdown.props.contextMenuItems[0].onPress())
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('```ts\nconst answer = 42\n```')
  })

  it('reports successful whole-message and native code-block copies without the copied text', async () => {
    const copied = vi.fn()
    const markdown = await render(null, 'private message', copied)
    vi.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await act(() => markdown.props.contextMenuItems[0].onPress())
    expect(copied).not.toHaveBeenCalled()
    await act(() => markdown.props.contextMenuItems[0].onPress())
    markdown.props.onCopyPress({ code: 'private code', language: 'ts' })
    expect(copied.mock.calls).toEqual([['assistant_message'], ['code_block']])
  })

  it('reuses a stable leading section and copies the latest whole reply from any chunk', async () => {
    const prefix = `# First\n${'Paragraph text. '.repeat(300)}\n`
    const content = `${prefix}## Second\nInitial tail`
    await act(() => {
      renderer = create(<AssistantMarkdown>{content}</AssistantMarkdown>)
    })
    const leading = renderer!.root.findAllByType('Markdown' as never)[0]!
    expect(renderer!.root.findAllByType('Markdown' as never)).toHaveLength(2)
    nativeRender.mockClear()
    const updated = `${content} with more text`
    await act(() => renderer!.update(<AssistantMarkdown>{updated}</AssistantMarkdown>))
    expect(renderer!.root.findAllByType('Markdown' as never)[0]).toBe(leading)
    expect(nativeRender.mock.calls.map(([props]) => props.markdown)).toEqual([
      '## Second\nInitial tail with more text',
    ])
    await act(() => leading.props.contextMenuItems[0].onPress())
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(updated)
  })

  it('keeps reference definitions with their uses and does not split headings inside code', async () => {
    const prefix = `${'Paragraph. '.repeat(400)}\n`
    for (const content of [
      `${prefix}[link][ref]\n## Next\nText\n\n[ref]: https://example.test`,
      `${prefix}\n\`\`\`md\n## A code heading\n${'code\n'.repeat(40)}\`\`\``,
    ]) {
      await act(() => {
        if (renderer) renderer.update(<AssistantMarkdown>{content}</AssistantMarkdown>)
        else renderer = create(<AssistantMarkdown>{content}</AssistantMarkdown>)
      })
      const blocks = renderer!.root.findAllByType('Markdown' as never)
      expect(blocks).toHaveLength(1)
      expect(blocks[0]!.props.markdown).toBe(content)
    }
  })

  it('renders complete visualizations in the reply and shares the original read with full screen', async () => {
    const openVisualization = vi.fn()
    const openLink = vi.fn()
    const loadVisualization = vi
      .fn()
      .mockResolvedValue('<button onclick="this.textContent=1">演示</button>')
    const target = { deviceId: 'app', path: '/worktrees/runtime-123/repo', taskId: 'runtime-123' }
    const context = {
      openVisualization,
      openLink,
      visualizationResource: createVisualizationResources(loadVisualization),
      target,
    } as unknown as MobileFilePreviewActions
    const path = '/Users/example/.wegent/workspace/runtime-123/outputs/visualizations/原型.html'
    const title = '[Q1] 移动端协作 · UI/UE 交互方案'
    const reference = `visualize${JSON.stringify({ path, title, mode: 'wide' })}`
    const original = await render(context, '前文\n' + reference.slice(0, -6), undefined, true)
    expect(original.props.markdown).toBe('前文')
    expect(loadVisualization).not.toHaveBeenCalled()
    const url = 'https://github.com/example/project/pull/12'
    const after = `后文 [PR #12](${url})`
    const content = ['前文', reference, after].join('\n')
    await act(() =>
      renderer!.update(
        <FilePreviewContext.Provider value={context}>
          <AssistantMarkdown>{content}</AssistantMarkdown>
        </FilePreviewContext.Provider>
      )
    )
    expect(
      renderer!.root.findAllByType('Markdown' as never).map(item => item.props.markdown)
    ).toEqual(['前文', after])
    const link = renderer!.root.findByProps({ testID: 'markdown-github-link-0' })
    expect(link.props.accessibilityLabel).toBe('在 GitHub 中打开 PR #12')
    await act(() => link.props.onPress())
    expect(openLink).toHaveBeenCalledExactlyOnceWith(url)
    const inline = renderer!.root.findByProps({ testID: 'markdown-visualization-preview' })
    expect(inline.props.source.html).toContain('width=device-width')
    expect(inline.props.source.html).toContain('演示')
    expect(inline.props.source.html).toContain('sandbox="allow-scripts"')
    expect(inline.props.onMessage).toBeUndefined()
    const source = inline.props.source
    const measured = (url: string) => act(() => inline.props.onNavigationStateChange({ url }))
    await measured('about:blank#wework-height=762')
    expect(inline.parent!.props.style.height).toBe(762)
    expect(inline.props.scrollEnabled).toBe(false)
    for (const url of [
      'https://example.test/#wework-height=233',
      'about:srcdoc#wework-height=233',
      'about:blank#wework-height=-1',
      'about:blank#wework-height=5000',
      'about:blank#wework-height=200px',
    ])
      await measured(url)
    expect(inline.parent!.props.style.height).toBe(762)
    await measured('about:blank#wework-height=1201')
    expect(inline.parent!.props.style.height).toBe(1200)
    expect(inline.props.scrollEnabled).toBe(true)
    expect(inline.props.nestedScrollEnabled).toBe(false)
    await measured('about:blank#wework-height=163')
    expect(inline.parent!.props.style.height).toBe(163)
    expect(inline.props.scrollEnabled).toBe(false)
    expect(inline.props.source).toBe(source)
    expect(loadVisualization).toHaveBeenCalledExactlyOnceWith(path, expect.anything())
    const button = renderer!.root.findByProps({ testID: 'markdown-visualization-open' })
    expect(button.props.accessibilityLabel).toContain(title)
    expect(openVisualization).not.toHaveBeenCalled()
    await act(() => button.props.onPress())
    const location = openVisualization.mock.calls[0]![0]
    expect(location).toMatchObject({
      kind: 'visualization',
      file: path,
      path,
      target,
      title,
      mode: 'wide',
    })
    let full!: ReactTestRenderer
    await act(() => {
      full = create(<MobileVisualizationPreview location={location} />)
    })
    expect(full.root.findByProps({ testID: 'visualization-preview' }).props.source.html).toContain(
      'width=1024'
    )
    expect(
      full.root.findByProps({ testID: 'visualization-preview' }).props.onNavigationStateChange
    ).toBeUndefined()
    expect(loadVisualization).toHaveBeenCalledOnce()
    await act(() => full.unmount())
    expect(renderer!.root.findByProps({ testID: 'markdown-visualization-preview' })).toBe(inline)
    expect(inline.parent!.props.style.height).toBe(163)
    expect(Linking.openURL).not.toHaveBeenCalled()
  })

  it('keeps the mounted WebView across image splitting and shares repeated task references', async () => {
    const load = vi.fn().mockResolvedValue('<button>原型</button>')
    const context = {
      visualizationResource: createVisualizationResources(load),
      target: { deviceId: 'app', path: '/work', taskId: 'task' },
      acquireImage: vi
        .fn()
        .mockResolvedValue({ document: { uri: 'file:///cache/image.png' }, release: vi.fn() }),
    } as unknown as MobileFilePreviewActions
    const reference = 'visualize{"path":"/work/demo.html"}'
    const content = ['前言', '![图](a.png)', '说明', reference, '结尾'].join('\n')
    const tree = (streaming: boolean, text: string) => (
      <FilePreviewContext.Provider value={context}>
        <AssistantMarkdown streaming={streaming}>{text}</AssistantMarkdown>
      </FilePreviewContext.Provider>
    )
    await act(() => {
      renderer = create(tree(true, content))
    })
    const frames = () => renderer!.root.findAllByProps({ testID: 'markdown-visualization-preview' })
    expect(frames()).toHaveLength(1)
    const original = frames()[0]
    await act(() => renderer!.update(tree(false, content + '\n' + reference)))
    expect(frames()).toHaveLength(2)
    expect(frames()[0]).toBe(original)
    await act(() => renderer!.update(tree(false, '其他消息')))
    await act(() => renderer!.update(tree(false, content)))
    expect(frames()).toHaveLength(1)
    expect(load).toHaveBeenCalledOnce()
  })

  it('never evicts a subscribed visualization when a reply contains more than four files', async () => {
    const load = vi.fn().mockResolvedValue('<button>原型</button>')
    const context = {
      visualizationResource: createVisualizationResources(load),
      target: { deviceId: 'app', path: '/work', taskId: 'task' },
    } as unknown as MobileFilePreviewActions
    const parts = ['a', 'b', 'c', 'd', 'e', 'a'].map(
      name => 'visualize{"path":"/work/' + name + '.html"}'
    )
    await render(context, ['前言', ...parts].join('\n'))
    expect(
      renderer!.root.findAllByProps({ testID: 'markdown-visualization-preview' })
    ).toHaveLength(6)
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('leaves nested code examples, invalid paths and inline mentions inert', async () => {
    const ref = 'visualize{"path":"/project/chart.html"}'
    const content = [
      '~~~~md',
      '~~~html',
      ref,
      '~~~',
      '~~~~',
      '说明 ' + ref,
      'visualize{"path":"/project/../chart.html"}',
      'visualize{"path":"https://example.org/page.html"}',
    ].join('\n')
    expect((await render(null, content)).props.markdown).toBe(content)
    expect(renderer!.root.findAllByProps({ testID: 'markdown-visualization-open' })).toHaveLength(0)
  })

  it('reuses a confirmed reference only while the streamed prefix still matches', () => {
    const split = createStreamingVisualizationSplitter()
    const first = 'visualize{"path":"/one.html"}'
    const second = 'visualize{"path":"/two.html"}'
    const prefix = `${first}\n正文\n`
    const [item] = split(prefix, true)
    const partial = split(prefix + second.slice(0, -2), true)
    expect(partial[0]).toBe(item)
    expect(partial.at(-1)).toEqual({ kind: 'markdown', content: '正文' })
    const complete = prefix + second + '\n'
    expect(split(complete, true)).toEqual(splitCodexInlineVisualizations(complete))
    expect(split(complete, false)).toEqual(splitCodexInlineVisualizations(complete))
    split(prefix, true)
    expect(split(second, false)).toEqual([{ kind: 'visualization', file: '/two.html' }])
  })

  it('only renders complete diagrams, preserves surrounding links and copies original code', async () => {
    const code = 'flowchart LR\n A[运行中的会话] --> B[加入队列]\n A --> D[引导]'
    const fence = ['~~~Mermaid', code, '~~~'].join('\n')
    const partial = '前文\n~~~Mermaid\n' + code
    const original = await render(null, partial, undefined, true)
    expect(original.props.markdown).toBe(partial)
    const message = ['[详情][ref]', fence, '后文', '', '[ref]: https://example.test'].join('\n')
    await act(() => renderer!.update(<AssistantMarkdown>{message}</AssistantMarkdown>))
    const native = () =>
      renderer!.root.findAllByType('Markdown' as never).map(node => node.props.markdown)
    expect(native()).toEqual([
      expect.stringContaining('[ref]: https://example.test'),
      expect.stringContaining('后文'),
    ])
    const viewer = () => renderer!.root.findByType('WebView' as never)
    expect(viewer().props.injectedJavaScript).toContain(JSON.stringify(code))
    expect(viewer().props.source.uri).toMatch(/wework-preview\/diagram.html$/)
    await act(() =>
      viewer().props.onMessage({
        nativeEvent: { data: 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E' },
      })
    )
    expect(viewer().props.javaScriptEnabled).toBe(false)
    await act(() => renderer!.root.findByProps({ testID: 'mermaid-copy' }).props.onPress())
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(code)
    await act(() => renderer!.root.findByProps({ testID: 'mermaid-toggle-source' }).props.onPress())
    expect(native()).toContain(fence)
    expect(renderer!.root.findAllByType('WebView' as never)).toHaveLength(0)
  })

  it('serializes multiple diagrams and keeps rejected source available without interpreting nested examples', async () => {
    const example = ['~~~~md', '~~~mermaid', 'graph LR', '~~~', '~~~~'].join('\n')
    const invalid = '~~~mmd\nbad input\n~~~'
    await render(null, [example, invalid, '~~~mermaid\ngraph LR\nA-->B\n~~~'].join('\n'))
    const views = () => renderer!.root.findAllByType('WebView' as never)
    expect(views()).toHaveLength(1)
    await act(() => views()[0]!.props.onMessage({ nativeEvent: { data: 'error' } }))
    expect(views()).toHaveLength(1)
    expect(
      renderer!.root.findAllByType('Markdown' as never).map(node => node.props.markdown.trim())
    ).toEqual([example, invalid])
  })

  it('reports a clipboard failure through the existing native error boundary', async () => {
    const markdown = await render()
    const failure = new Error('Clipboard unavailable')
    vi.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(failure)
    await act(() => markdown.props.contextMenuItems[0].onPress())
    expect(showErrorAlert).toHaveBeenCalledWith(failure, { title: '无法复制消息' })
  })

  function useAnimationClock() {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16)
    )
    vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  }

  it('shows restored text immediately and animates only subsequent live additions', async () => {
    useAnimationClock()
    const tree = (text: string, restored: boolean) => (
      <RestoredPageContext.Provider value={restored}>
        <AssistantMarkdown streaming>{text}</AssistantMarkdown>
      </RestoredPageContext.Provider>
    )
    const output = () => renderer!.root.findByType('Markdown' as never).props
    await act(() => {
      renderer = create(tree('Old', false))
    })
    expect(output().streamingAnimation).toBe(false)
    await act(() => renderer!.update(tree('Old history', true)))
    expect(output()).toMatchObject({ markdown: 'Old history', streamingAnimation: false })
    await act(() => renderer!.update(tree('Old history plus live', false)))
    await act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(output()).toMatchObject({ markdown: 'Old history plus live', streamingAnimation: true })
  })

  it('batches rapid streaming tails without rerendering completed sections or delaying completion', async () => {
    useAnimationClock()
    const prefix = `# First\n${'Paragraph text. '.repeat(300)}\n`
    let content = `${prefix}## Second\nTail`
    await act(() => {
      renderer = create(<AssistantMarkdown streaming>{content}</AssistantMarkdown>)
    })
    nativeRender.mockClear()
    for (let index = 0; index < 20; index++) {
      content += ` ${index}`
      await act(() => renderer!.update(<AssistantMarkdown streaming>{content}</AssistantMarkdown>))
      await act(() => {
        vi.advanceTimersByTime(10)
      })
    }
    expect(nativeRender.mock.calls.length).toBeGreaterThan(0)
    expect(nativeRender.mock.calls.length).toBeLessThan(4)
    expect(nativeRender.mock.calls.every(([props]) => props.markdown.startsWith('## Second'))).toBe(
      true
    )
    await act(() => renderer!.update(<AssistantMarkdown>{content}</AssistantMarkdown>))
    const blocks = renderer!.root.findAllByType('Markdown' as never)
    expect(blocks.map(block => block.props.markdown).join('')).toBe(content)
    expect(blocks.at(-1)!.props.streamingAnimation).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
