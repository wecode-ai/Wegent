// @vitest-environment jsdom
import { act } from 'react'
import type { Processor } from 'unified'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AssistantMarkdown, MarkdownServicesProvider, browserMarkdownServices } from '../markdown'
import { IssueActivityMarkdown } from './IssueActivityMarkdown'

const parses = vi.hoisted(() => [] as string[])
vi.mock('../markdown/remarkMathDelimiters', async importOriginal => {
  const actual = await importOriginal<typeof import('../markdown/remarkMathDelimiters')>()
  return {
    ...actual,
    remarkMathDelimiters: function (this: Processor) {
      actual.remarkMathDelimiters.call(this)
      return (_tree: unknown, file: { value: unknown }) => {
        parses.push(String(file.value))
      }
    },
  }
})

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  parses.length = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('data-theme')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([false, true])('preserves comment line breaks while streaming=%s', async isStreaming => {
  await act(async () =>
    root.render(
      <IssueActivityMarkdown
        isStreaming={isStreaming}
        content={
          'PR: [Wegent#3957](https://github.com/wecode-ai/Wegent/pull/3957)\n结论：审查通过。\n检查：**无数据库迁移**。'
        }
      />
    )
  )
  const paragraph = container.querySelector('p')!
  expect(paragraph.querySelectorAll('br')).toHaveLength(2)
  expect(paragraph.querySelector('strong')?.textContent).toBe('无数据库迁移')
})

it.each([
  ['- First\n  continued\n- Second', 'li', 1],
  ['> First\n> Second', 'blockquote p', 1],
  ['**First\nSecond**', 'strong', 1],
  ['First\r\nSecond', 'p', 1],
  ['First  \nSecond', 'p', 1],
  ['First\n\nSecond', 'p', 0],
  ['Literal \\n stays literal', 'p', 0],
  ['`code stays inline`', 'p', 0],
] as const)('preserves Markdown structure for %s', async (content, selector, breaks) => {
  await act(async () => root.render(<IssueActivityMarkdown content={content} />))
  const element = container.querySelector(selector)!
  expect(element).not.toBeNull()
  expect(element.querySelectorAll('br')).toHaveLength(breaks)
  if (content.includes('\n\n')) expect(container.querySelectorAll('p')).toHaveLength(2)
})

it('preserves code lines without adding HTML breaks inside code blocks', async () => {
  await act(async () =>
    root.render(<IssueActivityMarkdown content={'```ts\nconst first = 1\nconst second = 2\n```'} />)
  )
  const block = container.querySelector('[data-testid="markdown-code-block"]')!
  expect(block.textContent).toContain('const first = 1\nconst second = 2')
  expect(block.querySelectorAll('br')).toHaveLength(0)
})

it('preserves line breaks when activity Markdown uses windowed chunks', async () => {
  await act(async () =>
    root.render(
      <MarkdownServicesProvider value={{ ...browserMarkdownServices, windowMarkdown: true }}>
        <IssueActivityMarkdown content={'First\nSecond'} />
      </MarkdownServicesProvider>
    )
  )
  expect(container.querySelectorAll('p br')).toHaveLength(1)
})

it('preserves line breaks in static document Markdown when requested', async () => {
  await act(async () =>
    root.render(
      <AssistantMarkdown content={'First\nSecond'} variant="document" preserveLineBreaks />
    )
  )
  expect(container.querySelectorAll('p br')).toHaveLength(1)
})

it('keeps ordinary assistant Markdown unchanged and updates line-break preferences', async () => {
  const content = 'First\nSecond'
  await act(async () => root.render(<AssistantMarkdown content={content} />))
  expect(container.querySelectorAll('br')).toHaveLength(0)
  await act(async () => root.render(<AssistantMarkdown content={content} preserveLineBreaks />))
  expect(container.querySelectorAll('br')).toHaveLength(1)
  await act(async () => root.render(<AssistantMarkdown content={content} />))
  expect(container.querySelectorAll('br')).toHaveLength(0)
})

it('anchors document Markdown blocks to source lines only when requested', async () => {
  const content = '# Heading\n\nParagraph\n\n- item\n\nClosing paragraph.'
  await act(async () => root.render(<AssistantMarkdown content={content} variant="document" />))
  expect(container.querySelectorAll('[data-source-line]')).toHaveLength(0)

  await act(async () =>
    root.render(<AssistantMarkdown content={content} variant="document" sourceLineAnchors />)
  )
  expect(container.querySelector('[data-source-line="1"]')?.textContent).toBe('Heading')
  expect(container.querySelector('[data-source-line="3"]')?.textContent).toBe('Paragraph')
  expect(container.querySelector('[data-source-line="5"]')?.textContent).toContain('item')
  expect(container.querySelector('[data-source-line="7"]')?.textContent).toBe('Closing paragraph.')
})

it('updates only duplicate image rendering when artifacts arrive after the same streaming text', async () => {
  const sources = [
    ['Generated', 'file:///workspace/outputs/generated%20image.png'],
    ['Other', '/other/outputs/generated%20image.png'],
    ['Remote', 'file://server/workspace/outputs/generated%20image.png'],
    ['Root space', 'file://localhost/workspace%20/outputs/first.png'],
    ['Windows', 'file:///C:/workspace/outputs/first.png'],
    ['POSIX backslash', 'file:///workspace/outputs%5Cfirst.png'],
    ['POSIX slash', '/workspace/outputs/first.png'],
    ['Filename space', 'file:///workspace/outputs/generated%20image.png%20'],
    ['Relative', 'outputs/generated%20image.png'],
    ['HTTPS', 'https://example.test/workspace/outputs/generated%20image.png'],
  ]
  const content = [
    'The generated image is ready.',
    ...sources.map(([alt, src]) => `![${alt}](${src})`),
    '[Download](file:///workspace/outputs/generated%20image.png)',
  ].join('\n\n')
  const services = {
    ...browserMarkdownServices,
    resolveImageUrl: async () => 'https://preview.test/image.png',
  }
  const render = async (excludedImagePaths?: ReadonlySet<string>) => {
    await act(async () =>
      root.render(
        <MarkdownServicesProvider value={services}>
          <AssistantMarkdown
            content={content}
            isStreaming
            excludedImagePaths={excludedImagePaths}
          />
        </MarkdownServicesProvider>
      )
    )
  }
  await render()
  expect(container.querySelectorAll('img')).toHaveLength(sources.length)
  await render(
    new Set([
      '/workspace/outputs/generated image.png',
      '/workspace /outputs/first.png',
      'C:/workspace/outputs/first.png',
      '/workspace/outputs\\first.png',
    ])
  )
  expect([...container.querySelectorAll('img')].map(image => image.alt)).toEqual([
    'Other',
    'Remote',
    'POSIX slash',
    'Filename space',
    'Relative',
    'HTTPS',
  ])
  expect(container.textContent).toContain('The generated image is ready.')
  expect(container.textContent).toContain('Download')
  await render()
  expect(container.querySelectorAll('img')).toHaveLength(sources.length)
})

it.each([
  ['default', false],
  ['default', true],
  ['process', false],
] as const)(
  'keeps live %s Markdown mounted through completion with desktop windowing=%s',
  async (variant, windowMarkdown) => {
    const content = '# Heading\n\nParagraph **bold**.\n\n- First\n- Second'
    const services = { ...browserMarkdownServices, windowMarkdown }
    const render = (value: string, isStreaming = false) =>
      act(async () =>
        root.render(
          <MarkdownServicesProvider value={services}>
            <AssistantMarkdown content={value} variant={variant} isStreaming={isStreaming} />
          </MarkdownServicesProvider>
        )
      )
    await render(content, true)
    const parsed = parses.length
    expect(parsed).toBeGreaterThan(0)
    const paragraph = container.querySelector('p')
    await render(content)
    expect(parses).toHaveLength(parsed)
    expect(container.querySelector('p')).toBe(paragraph)
    expect(container.querySelector('strong')?.textContent).toBe('bold')
    await render(content + '\n\nActual new content.')
    expect(parses.length).toBeGreaterThan(parsed)
    expect(container.textContent).toContain('Actual new content.')
  }
)

it('does not remeasure a single visible Markdown chunk when its stream ends', async () => {
  const content = 'First paragraph.\n\nSecond paragraph.'
  const render = (isStreaming: boolean) =>
    act(async () =>
      root.render(
        <MarkdownServicesProvider value={{ ...browserMarkdownServices, windowMarkdown: true }}>
          <AssistantMarkdown content={content} isStreaming={isStreaming} />
        </MarkdownServicesProvider>
      )
    )
  await render(true)
  const chunk = container.querySelector<HTMLElement>('[data-markdown-window-chunk]')!
  const measure = vi.spyOn(chunk, 'getBoundingClientRect')

  await render(false)

  expect(container.querySelector('[data-markdown-window-chunk]')).toBe(chunk)
  expect(chunk.textContent).toContain('Second paragraph.')
  expect(measure).not.toHaveBeenCalled()
})

it('coalesces streamed Markdown appends with a desktop flush interval', async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  })
  const services = {
    ...browserMarkdownServices,
    windowMarkdown: true,
    streamingTextFlushIntervalMs: 125,
  }
  const render = (content: string, isStreaming = true) =>
    act(async () =>
      root.render(
        <MarkdownServicesProvider value={services}>
          <AssistantMarkdown
            content={content}
            isStreaming={isStreaming}
            renderVisualization={() => null}
          />
        </MarkdownServicesProvider>
      )
    )
  const advance = (milliseconds: number) =>
    act(async () => vi.advanceTimersByTimeAsync(milliseconds))

  await render('')
  await render('First text')
  expect(container.textContent).toBe('First text')
  const initialParseCount = parses.length

  await advance(100)
  await render('First text with')
  await advance(100)
  await render('First text with two deltas')
  expect(container.textContent).toBe('First text')
  expect(parses).toHaveLength(initialParseCount)

  await advance(50)
  expect(container.textContent).toBe('First text with two deltas')
  expect(parses.slice(initialParseCount)).toEqual(['First text with two deltas'])

  await render('First text with two deltas and a pending tail')
  await render('Rewritten text')
  expect(container.textContent).toBe('Rewritten text')
  const paragraph = container.querySelector('p')

  await render('Rewritten text with a pending tail')
  expect(container.textContent).toBe('Rewritten text')
  await render('Rewritten text with the final tail', false)
  expect(container.textContent).toBe('Rewritten text with the final tail')
  expect(container.querySelector('p')).toBe(paragraph)
  await advance(250)
  expect(container.textContent).toBe('Rewritten text with the final tail')
})

it('renders tables and following paragraphs in completed desktop Markdown', async () => {
  await act(async () =>
    root.render(
      <MarkdownServicesProvider value={{ ...browserMarkdownServices, windowMarkdown: true }}>
        <AssistantMarkdown
          content={'# Table\n\n| Result |\n| --- |\n| Success |\n\nClosing **note**.'}
        />
      </MarkdownServicesProvider>
    )
  )
  expect(container.querySelector('td')?.textContent).toBe('Success')
  expect(container.querySelector('p strong')?.textContent).toBe('note')
})

it('finalizes an unfinished citation when streaming ends', async () => {
  const content = 'Visible text :codex-followup{prompt='
  await act(async () => root.render(<AssistantMarkdown content={content} isStreaming />))
  expect(container.textContent).not.toContain('codex-followup')
  await act(async () => root.render(<AssistantMarkdown content={content} />))
  expect(container.textContent).toContain('codex-followup')
})

it('finalizes incomplete process Markdown without keeping synthetic delimiters', async () => {
  const content = 'Prefix **unfinished'
  await act(async () =>
    root.render(<AssistantMarkdown content={content} variant="process" isStreaming />)
  )
  expect(container.querySelector('strong')?.textContent).toBe('unfinished')
  await act(async () => root.render(<AssistantMarkdown content={content} variant="process" />))
  expect(container.querySelector('strong')).toBeNull()
  expect(container.textContent).toContain('**unfinished')
})

it.each([':codex-file-citation{path="report.md"}', ':codex-followup[Continue]{prompt="Next"}'])(
  'does not reparse completed annotations at completion: %s',
  async content => {
    await act(async () => root.render(<AssistantMarkdown content={content} isStreaming />))
    const parsed = parses.length
    expect(parsed).toBeGreaterThan(0)
    const rendered = container.innerHTML
    await act(async () => root.render(<AssistantMarkdown content={content} />))
    expect(parses).toHaveLength(parsed)
    expect(container.innerHTML).toBe(rendered)
  }
)
