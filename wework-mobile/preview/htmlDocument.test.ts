import { createRequire } from 'node:module'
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

describe('mobile visualization focus', () => {
  // Use the same desktop dependency root as the preview bundle.
  const { JSDOM } = createRequire(new URL('../../wework/package.json', import.meta.url))('jsdom')

  function renderControls(inline: boolean) {
    const fragment = `<label for="expr">Expression</label><input id="expr"><output></output>
      <button><span>8</span></button><button id="result">=</button><button id="clear">Clear</button>
      <button id="edit">Edit</button><button id="add">Add</button><output id="other"></output>
      <input type="range" id="slider"><button id="step">Step</button>
      <script>
        const field = document.querySelector('input')
        document.querySelector('button').onclick = () => {
          field.setRangeText('8', field.selectionStart, field.selectionEnd, 'end')
          document.querySelector('output').value = field.value
          field.focus()
        }
        document.querySelector('#result').onclick = () => {
          document.querySelector('output').value = '=' + field.value
          field.focus()
        }
        document.querySelector('#clear').onclick = () => { field.value = ''; field.focus() }
        document.querySelector('#edit').onclick = () => {
          document.querySelector('#other').value = 'Editing'
          field.focus()
        }
        document.querySelector('#add').onclick = () => {
          const row = document.createElement('input')
          row.id = 'new-row'
          document.body.append(row)
          row.focus()
        }
        document.querySelector('#step').onclick = () => {
          const slider = document.querySelector('#slider')
          slider.value = '5'
          slider.focus()
        }
      </script>`
    const html = visualizationDocument(fragment, 'Example', false, inline ? 'id' : undefined)
    const frame = JSDOM.fragment(html).querySelector('iframe')
    const { window } = new JSDOM(frame.srcdoc, {
      runScripts: 'dangerously',
      beforeParse(win: Window & typeof globalThis) {
        win.ResizeObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      },
    })
    return window as Window & typeof globalThis
  }

  it.each(['inline', 'fullscreen'])('keeps keypad taps out of text editing in %s', mode => {
    const window = renderControls(mode === 'inline')
    const doc = window.document
    const field = doc.querySelector('input')!
    const tap = (selector: string) =>
      doc
        .querySelector(selector)!
        .dispatchEvent(
          new window.PointerEvent('click', { bubbles: true, pointerType: 'touch', detail: 1 })
        )
    try {
      tap('#result')
      expect(doc.activeElement?.id).not.toBe('expr')
      tap('span')
      tap('span')
      expect(field.value).toBe('88')
      tap('#result')
      expect(doc.querySelector('output')!.value).toBe('=88')
      tap('#clear')
      expect(field.value).toBe('')
      expect(doc.activeElement?.id).not.toBe('expr')
      field.focus()
      expect(doc.activeElement?.id).toBe('expr')
      field.blur()
      tap('#edit')
      expect(doc.activeElement?.id).toBe('expr')
      tap('#add')
      expect(doc.activeElement?.id).toBe('new-row')
      tap('#step')
      expect(doc.activeElement?.id).toBe('slider')
      doc.querySelector('button')!.click()
      expect(doc.activeElement?.id).toBe('expr')
    } finally {
      window.close()
    }
  })

  it.each(['inline', 'fullscreen'])('handles mouse-reported iOS keypad taps in %s', mode => {
    const window = renderControls(mode === 'inline')
    const doc = window.document
    const field = doc.querySelector('input')!
    const key = doc.querySelector('span')!
    const dispatch = (type: string, pointerType: string, detail = 0) =>
      key.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerType, detail }))
    try {
      // The first tap in WKWebView can arrive without a matching touch release.
      dispatch('click', 'mouse', 1)
      expect(field.value).toBe('8')
      expect(doc.activeElement?.id).not.toBe('expr')
      for (const source of ['touch', 'mouse']) {
        dispatch('pointerdown', source)
        dispatch('pointerup', source)
        dispatch('click', 'mouse', 1)
        expect(doc.activeElement?.id).not.toBe('expr')
      }
      expect(field.value).toBe('888')
      dispatch('pointerup', 'touch')
      dispatch('click', 'mouse', 0)
      expect(doc.activeElement?.id).toBe('expr')
    } finally {
      window.close()
    }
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
    // The host applies 1200 for overflow. A height breakpoint must not
    // shrink it back to 841 and trigger the same overflow indefinitely.
    const beforeResize = heights.length
    update(1200, 841)
    update(1200, 841)
    expect(heights).toHaveLength(beforeResize)
    update(1200, 1200)
    update(1200, 1600)
    update(1200, 360)
    expect(heights.slice(-3)).toEqual([1200, 1201, 360])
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
