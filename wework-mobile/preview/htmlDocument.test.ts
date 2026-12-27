import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { installHtmlReadingBridge } from './htmlDocument'
import { visualizationResizeObserver } from '../../packages/chat-core/src/inline-visualization'
import {
  inlineHeightFromUrl,
  visualizationDocument,
} from '../src/components/files/visualizationDocument'

describe('isolated HTML reading controls', () => {
  function fixture() {
    const handlers = new Map<string, (event: unknown) => void>()
    const parent = { postMessage: vi.fn() }
    const host = { dataset: { theme: '' }, style: { setProperty: vi.fn() } }
    const scrollTo = vi.fn()
    const mountModes = vi.fn((_host, _mode, theme) => {
      host.dataset.theme = theme
    })
    runInNewContext(`(${installHtmlReadingBridge.toString()})(mountModes, 'styles', 'light')`, {
      parent,
      mountModes,
      scrollTo,
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        handlers.set(type, listener),
      document: { createElement: () => host, body: { prepend: vi.fn() } },
    })
    handlers.get('DOMContentLoaded')!({})
    return {
      host,
      mountModes,
      scrollTo,
      send: (type: string, value: unknown, source: unknown = parent) =>
        handlers.get('message')!({
          source,
          data: { channel: 'wework-html-reading', type, value },
        }),
    }
  }

  it('changes the existing controls theme without rebuilding the controls or moving the document', () => {
    const { host, send, mountModes, scrollTo } = fixture()
    expect(host.dataset.theme).toBe('light')
    send('theme', 'dark')
    expect(host.dataset.theme).toBe('dark')
    send('theme', 'light')
    expect(host.dataset.theme).toBe('light')
    expect(mountModes).toHaveBeenCalledOnce()
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('rejects unknown themes and messages from another frame', () => {
    const { host, send } = fixture()
    send('theme', 'dark', {})
    send('theme', 'system')
    send('theme', { theme: 'dark' })
    expect(host.dataset.theme).toBe('light')
  })
})

describe('inline visualization layout', () => {
  it('measures the content independently of the viewport and stops resize feedback', () => {
    let content = 762
    const heights: number[] = []
    const frame = {
      innerWidth: 328,
      innerHeight: 480,
      document: { body: { scrollHeight: 0, getBoundingClientRect: () => ({ height: content }) } },
      parent: { postMessage: ({ height }: { height: number }) => heights.push(height) },
      ResizeObserver: class {
        observe() {}
      },
      addEventListener: vi.fn(),
    }
    const measure = runInNewContext(visualizationResizeObserver('test'), frame)
    const update = (viewport: number, value: number) => {
      frame.innerHeight = viewport
      content = value
      measure()
    }
    update(762, 762)
    update(762, 162.5)
    update(163, 40)
    update(120, 60)
    expect(heights).toEqual([762, 163, 120])
    update(120, 130)
    update(130, 140)
    update(130, 140)
    expect(heights.at(-1)).toBe(130)
    frame.innerWidth = 398
    update(130, 841)
    update(841, 130)
    expect(heights.at(-1)).toBe(841)
    update(841, 1600)
    expect(heights.at(-1)).toBe(1201)
  })

  it('relays only the latest valid height from the active sandbox without adding history', () => {
    const html = visualizationDocument('<button>Demo</button>', 'Demo', false, 'test')
    const frame = {}
    const notify = vi.fn()
    const queue = vi.fn()
    const replaceState = vi.fn()
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      document: { querySelector: () => ({ contentWindow: frame }) },
      history: { replaceState },
      location: { href: 'about:blank' },
      performance: { now: () => 0 },
      requestAnimationFrame: queue,
      addEventListener: notify,
    })
    const relay = notify.mock.calls[0]![1]
    const data = { type: 'wework-inline-visualization-resize', token: 'test', height: 762 }
    relay({ source: {}, data })
    relay({ source: frame, data: { ...data, token: 'other' } })
    relay({ source: frame, data: { ...data, height: Infinity } })
    expect(queue).not.toHaveBeenCalled()
    relay({ source: frame, data })
    relay({ source: frame, data: { ...data, height: 841 } })
    expect(queue).toHaveBeenCalledOnce()
    queue.mock.calls[0]![0]()
    expect(inlineHeightFromUrl(replaceState.mock.calls[0]![2])).toBe(841)
  })
})
