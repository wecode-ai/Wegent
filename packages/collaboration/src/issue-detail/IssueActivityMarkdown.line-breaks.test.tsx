// @vitest-environment jsdom
import { act, Profiler, StrictMode } from 'react'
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

vi.mock('../markdown/remarkPlainProse', async importOriginal => {
  const actual = await importOriginal<typeof import('../markdown/remarkPlainProse')>()
  return {
    ...actual,
    remarkPlainProse: function (this: Processor) {
      actual.remarkPlainProse.call(this)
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

it('retains plain paragraphs and list rows until inline Markdown arrives', async () => {
  const render = (content: string, sourceLineAnchors = false) =>
    act(async () =>
      root.render(
        <AssistantMarkdown content={content} isStreaming sourceLineAnchors={sourceLineAnchors} />
      )
    )

  await render('First paragraph')
  const original = container.querySelector('p')
  const paragraphParses = parses.length
  await render('First paragraph 中文追加')
  expect(container.querySelector('p')?.textContent).toBe('First paragraph 中文追加')
  expect(parses).toHaveLength(paragraphParses)
  await render('First paragraph 中文追加  ')
  expect(parses).toHaveLength(paragraphParses)
  await render('First paragraph 中文追加  \nnext')
  expect(container.querySelectorAll('p br')).toHaveLength(1)
  await render('First paragraph 中文追加 **continued**')
  expect(container.querySelector('p')).toBe(original)
  expect(container.querySelector('strong')?.textContent).toBe('continued')

  await render('- First item\n\n- Second item')
  const [first, second] = container.querySelectorAll('li')
  expect(first.querySelector('p')?.textContent).toBe('First item')
  expect(second.querySelector('p')?.textContent).toBe('Second item')

  const listParses = parses.length
  await render('- First item\n\n- Second item extended')
  expect(second.querySelector('p')?.textContent).toBe('Second item extended')
  expect(parses).toHaveLength(listParses)
  await render('- First item\n\n- Second item **continued**')
  expect(container.querySelectorAll('li')[0]).toBe(first)
  expect(container.querySelectorAll('li')[1]).toBe(second)
  expect(second.querySelector('strong')?.textContent).toBe('continued')

  await render('- First item\n- Second item')
  expect(first.querySelector('p')).toBeNull()
  await render('- First item\n- Second item extended')
  expect(second.textContent).toBe('Second item extended')
  await render('- First item\n\n- Second item')
  expect(first.querySelector('p')?.textContent).toBe('First item')
  await render('- First item\n\n- Revised item')
  expect(second.querySelector('p')?.textContent).toBe('Revised item')
  await render('- First item\n\n- **Revised item**')
  expect(second.querySelector('strong')?.textContent).toBe('Revised item')

  await render('- First item\n\n- Second item', true)
  expect(container.querySelector('li')?.getAttribute('data-source-line')).toBe('1')
  await render('- First item\n\n\n- Second item', true)
  expect(container.querySelectorAll('li')[1]?.getAttribute('data-source-line')).toBe('4')
})

it.each(['\n', '\n\n'])('retains appended rows when a plain list gains markup (%j)', async gap => {
  const render = (content: string, isStreaming = true) =>
    act(async () => root.render(<AssistantMarkdown content={content} isStreaming={isStreaming} />))
  const initial = `- First${gap}- Second`
  await render(initial)
  const count = parses.length
  const extended = `${initial} line${gap}- Third${gap}- Fourth`
  await render(extended + ' ')
  const rows = () => container.querySelectorAll('li')
  const third = rows()[2]
  const fourth = rows()[3]
  await render(extended + '  ')
  expect(fourth.textContent?.trim()).toBe('Fourth')
  await render(extended + '  extended')
  expect(Array.from(rows(), item => item.textContent?.trim())).toEqual([
    'First',
    'Second line',
    'Third',
    'Fourth  extended',
  ])
  expect(parses).toHaveLength(count)
  const rich = extended + ' **bold** [link](https://example.com) [unsafe](javascript%3Abad)'
  await render(rich)
  expect(rows()[2]).toBe(third)
  expect(rows()[3]).toBe(fourth)
  expect(fourth.querySelector('strong')?.textContent).toBe('bold')
  const links = fourth.querySelectorAll('a')
  expect(links[0].getAttribute('href')).toBe('https://example.com')
  expect(links[1].hasAttribute('href')).toBe(false)
  await render(rich, false)
  expect(rows()[3]).toBe(fourth)

  await render(initial)
  await render(extended)
  const retained = rows()[2]
  const finished = extended + ' final'
  const beforeFinish = parses.length
  await render(finished + '\n\nDone.', false)
  expect(rows()[2]).toBe(retained)
  expect(rows()[3].textContent?.trim()).toBe('Fourth final')
  expect(container.querySelector('ul + p')?.textContent).toBe('Done.')
  expect(parses.slice(beforeFinish)).not.toContain(finished)

  const nextList = finished + '\n\nDone.\n\n- Next'
  await render(nextList)
  await render(nextList + ' update')
  expect(rows()[3].textContent?.trim()).toBe('Fourth final')
  expect(rows()[4].textContent?.trim()).toBe('Next update')

  await render(initial + gap + '- Third **revised**', false)
  expect(rows()[2]).toBe(retained)
  expect(retained.querySelector('strong')?.textContent).toBe('revised')
  expect(rows()).toHaveLength(3)
})

it('keeps a streamed list in its Markdown context across appends and rewrites', async () => {
  const frames: string[] = []
  const render = (content: string) =>
    act(async () =>
      root.render(
        <StrictMode>
          <Profiler id="list" onRender={() => frames.push(container.textContent ?? '')}>
            <AssistantMarkdown content={content} isStreaming />
          </Profiler>
        </StrictMode>
      )
    )

  const list = '- First\n\n- Second'
  await render(`~~~text\nExample\n\n${list}`)
  expect(container.querySelector('li')).toBeNull()
  expect(container.textContent).toContain('- Second')

  const reply = `**Summary**\n\n${list}`
  await render(reply)
  const first = container.querySelector('li')
  expect(first?.textContent).toContain('First')
  const parsed = parses.length
  await render(`${reply}\n\n- Third`)
  expect(container.querySelector('strong')?.textContent).toBe('Summary')
  expect(container.querySelectorAll('ul')).toHaveLength(1)
  expect(container.querySelectorAll('li')).toHaveLength(3)
  const third = container.querySelectorAll('li')[2]
  await render(`${reply}\n\n- Third extended\n- Fourth\n- Fifth`)
  expect(parses).toHaveLength(parsed)
  expect(third.querySelector('p')?.textContent).toBe('Third extended')
  expect(container.querySelectorAll('li')[4].textContent?.trim()).toBe('Fifth')
  await render(`${reply}\n\n- Third extended\n- Fourth\n- Fifth **done**`)
  expect(container.querySelectorAll('li')[2]).toBe(third)
  expect(container.querySelector('li strong')?.textContent).toBe('done')

  await render(reply)
  const beforeAppend = parses.length
  await render(`${reply}\n\n- Third`)
  expect(parses).toHaveLength(beforeAppend)
  const rewritten = container.querySelectorAll('li')[2]
  const paragraph = rewritten.querySelector('p')
  expect(paragraph?.textContent).toBe('Third')
  await render(`${reply}\n\n- Third item`)
  const textNode = rewritten.querySelector('p')?.firstChild
  expect(textNode?.textContent).toBe('Third item')
  await render(`${reply}\n\n- Third item\n- Fourth\n- Fifth`)
  expect(rewritten.querySelector('p')?.firstChild).toBe(textNode)
  expect(rewritten.querySelector('p')?.textContent).toBe('Third item')
  expect(container.querySelectorAll('li')[4].textContent?.trim()).toBe('Fifth')
  expect(parses).toHaveLength(beforeAppend)
  await render(`${reply}\n\n- Third item\n- Fourth\n\n- Fifth`)
  expect(parses).toHaveLength(beforeAppend)
  expect(paragraph?.textContent).toBe('Third item')
  expect(container.querySelectorAll('li')[4].textContent?.trim()).toBe('Fifth')
  await render(`${reply}\n\n- Third item **continued**`)
  expect(container.querySelectorAll('li')[2]).toBe(rewritten)
  expect(rewritten.querySelector('p')).toBe(paragraph)
  expect(rewritten.querySelector('strong')?.textContent).toBe('continued')
  expect(container.querySelectorAll('li')).toHaveLength(3)
  await render(`${reply}\n\n- Third\n\nDone.`)
  expect(container.querySelector('li')).toBe(first)
  expect(container.querySelector('ul + p')?.textContent).toBe('Done.')

  await render(reply)
  await render(`${reply}\n\n- Removed`)
  await render(`${reply}\n\nDone.`)
  expect(container.querySelectorAll('li')).toHaveLength(2)
  expect(container.querySelector('ul + p')?.textContent).toBe('Done.')

  await render(reply)
  const longList = reply + Array.from({ length: 70 }, (_, i) => '\n- Row ' + i).join('')
  await render(longList)
  const middle = container.querySelectorAll('li')[40]
  await render(longList + ' extended\n- Last')
  expect(container.querySelectorAll('li')[71].textContent?.trim()).toBe('Row 69 extended')
  await render(longList + ' extended\n- Last **item**')
  expect(container.querySelectorAll('li')[40]).toBe(middle)
  expect(container.querySelector('li:last-child strong')?.textContent).toBe('item')
  await render(reply)
  await render(longList)
  await render(reply + '\n\nDone.')
  expect(container.querySelectorAll('li')).toHaveLength(2)

  const repeated = `${list}\n\nFollow-up.\n\n${list}`
  await render(repeated)
  await render(`${repeated} extended`)
  const items = () => Array.from(container.querySelectorAll('li'), item => item.textContent?.trim())
  expect(items()).toEqual(['First', 'Second', 'First', 'Second extended'])
  await render(`${repeated} extended\n\n- Third`)
  expect(items()).toEqual(['First', 'Second', 'First', 'Second extended', 'Third'])
  const extended = `${repeated} extended\n\n- Third item`
  await render(`${extended}\n\n- Fourth`)
  frames.length = 0
  const revised = `${extended}\n\n- Revised`
  await render(revised)
  expect(items().at(-1)).toBe('Revised')
  await render(`${revised}\n\n## Next`)
  expect(container.querySelector('h2')?.textContent).toBe('Next')
  for (const text of frames) expect(text).toContain('Third item')
})

it('opens workspace files at the lines linked in an assistant reply', async () => {
  const onOpenFile = vi.fn()
  const content = [
    '[source](src/runtime/mcp.rs#L583)',
    '[range](./src/a%20b.rs#L2-L4)',
    '[literal](src/name%23L5)',
    '[heading](docs/a%23b.md#功能演示)',
    '[absolute](file:///workspace/main.rs#L9)',
    '[legacy](src/main.rs:12-14)',
    '[web](https://example.com/src/main.rs#L7)',
  ].join(' ')
  await act(async () =>
    root.render(<AssistantMarkdown content={content} onOpenFile={onOpenFile} />)
  )

  const links = container.querySelectorAll<HTMLButtonElement>(
    'button[data-testid="assistant-markdown-link"]'
  )
  await act(async () => {
    for (const link of links) link.click()
  })
  expect(onOpenFile.mock.calls).toEqual([
    ['src/runtime/mcp.rs', { lineStart: 583 }],
    ['./src/a b.rs', { lineStart: 2, lineEnd: 4 }],
    ['src/name#L5'],
    ['docs/a#b.md', { fragment: '功能演示' }],
    ['/workspace/main.rs', { lineStart: 9 }],
    ['src/main.rs', { lineStart: 12, lineEnd: 14 }],
  ])
  expect(container.querySelector('a')?.getAttribute('href')).toBe(
    'https://example.com/src/main.rs#L7'
  )
})

it('filters link protocols when a streamed plain list gains links', async () => {
  const render = (content: string) =>
    act(async () => root.render(<AssistantMarkdown content={content} isStreaming />))

  const list = '- First item\n\n- Second item'
  for (const suffix of ['links', 'more links']) {
    await render(list)
    expect(container.querySelector('a')).toBeNull()
    await render(`${list} [${suffix}](https://example.com) [unsafe](javascript%3Abad)`)
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(2)
    expect(links[0].textContent).toBe(suffix)
    expect(links[0].getAttribute('href')).toBe('https://example.com')
    expect(links[1].textContent).toBe('unsafe')
    expect(links[1].hasAttribute('href')).toBe(false)
  }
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
  expect(container.querySelector('[data-source-line="7"]')?.textContent).toBe(
    'Closing paragraph.'
  )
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

it('preserves a half-open range when a streamed reply becomes final', async () => {
  const content = 'Delivered in [2026-12-14, 2026-12-21) UTC.\n\nSee [report](https://example.test/)'
  for (const isStreaming of [true, false]) {
    await act(() =>
      root.render(
        <MarkdownServicesProvider value={browserMarkdownServices}>
          <AssistantMarkdown content={content} isStreaming={isStreaming} />
        </MarkdownServicesProvider>
      )
    )
  }
  expect(container.textContent).toContain('[2026-12-14, 2026-12-21) UTC.')
  expect(container.textContent).not.toContain('streamdown:incomplete-link')
})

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
  const changes = new EventTarget()
  let live = 'Live answer'
  const prose = {
    getSnapshot: () => live,
    subscribe(notify: () => void) {
      changes.addEventListener('change', notify)
      return () => changes.removeEventListener('change', notify)
    },
  }
  const render = (content: string, isStreaming = true, batched = false, source?: typeof prose) =>
    act(async () =>
      root.render(
        <MarkdownServicesProvider value={services}>
          <AssistantMarkdown
            content={content}
            isStreaming={isStreaming}
            textBatched={batched}
            prose={source}
            renderVisualization={() => null}
          />
        </MarkdownServicesProvider>
      )
    )
  const advance = (milliseconds: number) =>
    act(async () => vi.advanceTimersByTimeAsync(milliseconds))

  await render('')
  // Include punctuation outside the plain grammar to exercise parser batching.
  await render('First: text')
  expect(container.textContent).toBe('First: text')
  const initialParseCount = parses.length

  await advance(100)
  await render('First: text with')
  await advance(100)
  await render('First: text with two deltas')
  expect(container.textContent).toBe('First: text')
  expect(parses).toHaveLength(initialParseCount)

  await advance(50)
  expect(container.textContent).toBe('First: text with two deltas')
  expect(parses.slice(initialParseCount)).toEqual(['First: text with two deltas'])

  await render('First: text with two deltas and a pending tail')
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

  for (const suffix of [' three', ' three four']) {
    const published = 'Rewritten text with the final tail' + suffix
    await render(published, true, true)
    expect(container.textContent).toBe(published)
    await render(published + ' pending')
    expect(container.textContent).toBe(published)
    expect(container.querySelector('p')).toBe(paragraph)
  }

  // Local buffering must resume from the last published batch, even when
  // the parent still holds the first text of the reply.
  await render(live, true, true, prose)
  await act(async () => {
    live += ' updated'
    changes.dispatchEvent(new Event('change'))
  })
  const publish = (text: string) =>
    act(async () => {
      live = text
      changes.dispatchEvent(new Event('change'))
    })
  await publish(live + '  ')
  await publish(live + 'again')
  expect(container.textContent).toBe(live)
  expect(container.querySelector('p')).toBe(paragraph)
  await render(live + ' pending')
  expect(container.textContent).toBe(live)
  await advance(250)
  expect(container.textContent).toBe(live + ' pending')
  expect(container.querySelector('p')).toBe(paragraph)

  await render(live, true, true, prose)
  await publish('- First')
  await publish('- First item')
  await publish('- First item\n- Second')
  const item = container.querySelector('li:last-child')
  const literal = item?.firstChild
  const beforeAppend = live
  await publish(live + ' temporary')
  expect(item?.textContent).toBe('Second temporary')
  await publish(beforeAppend)
  expect(item?.textContent).toBe('Second')
  await publish(live + ' item')
  expect(item?.firstChild).toBe(literal)
  expect(item?.textContent).toBe('Second item')
  expect(container.querySelector('li:last-child')).toBe(item)
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(literal!)
  selection.removeAllRanges()
  selection.addRange(range)
  await publish(live + ' extended')
  expect(item?.textContent).toBe('Second item extended')
  expect(selection.toString()).toBe('Second item')
  await publish(live + '\n- Third')
  expect(item?.firstChild).toBe(literal)
  expect(selection.toString()).toBe('Second item')
  selection.removeAllRanges()
  await publish(live + ' **done**')
  expect(container.querySelector('strong')?.textContent).toBe('done')

  await publish('- One\n\n- Two')
  await publish(live + '\n\n- Three')
  const loose = container.querySelector('li:last-child p')
  await publish(live + ' more')
  expect(loose?.textContent).toBe('Three more')
  await render(live, false)
  expect(container.querySelector('li:last-child p')?.textContent).toBe('Three more')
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

it.each([
  ':codex-file-citation{path="report.md"}',
  ':codex-followup[Continue]{prompt="Next"}',
])('does not reparse completed annotations at completion: %s', async content => {
  await act(async () => root.render(<AssistantMarkdown content={content} isStreaming />))
  const parsed = parses.length
  expect(parsed).toBeGreaterThan(0)
  const rendered = container.innerHTML
  await act(async () => root.render(<AssistantMarkdown content={content} />))
  expect(parses).toHaveLength(parsed)
  expect(container.innerHTML).toBe(rendered)
})

it('resolves local document fragments against GitHub heading slugs', async () => {
  const onOpenFile = vi.fn()
  const headingIndex = { current: new Map<string, HTMLHeadingElement>() }
  const content = '[jump](#功能演示-1)\n\n## 功能演示\n\n::codex-inline-vis{file="chart.html"}\n\n## **功能演示**'
  await act(async () =>
    root.render(
      <AssistantMarkdown
        content={content}
        variant="document"
        sourceLineAnchors
        headingIndex={headingIndex}
        renderVisualization={() => <figure />}
        onOpenFile={onOpenFile}
      />
    )
  )
  expect(container.querySelector('figure')).not.toBeNull()
  expect(headingIndex.current.get('功能演示-1')).toBe(container.querySelectorAll('h2')[1])
  expect(headingIndex.current.get('功能演示-1')?.textContent).toBe('功能演示')
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[data-testid="assistant-markdown-link"]')
      ?.click()
  )
  expect(onOpenFile).toHaveBeenCalledWith('', { fragment: '功能演示-1' })
})
