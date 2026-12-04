import vm from 'node:vm'
import { describe, expect, test } from 'vitest'
import {
  FixtureDomElement,
  FixtureDomHTMLElement,
  FixtureDomNode,
  FixtureDomShadowRoot,
  FixtureDomText,
} from '../../../test-fixtures/browser-dom.js'
import { loadBrowserRuntimeScript } from '../browser-runtime-scripts.js'

interface FakeElement {
  nodeType: number
  tagName: string
  id: string
  className: string
  hidden: boolean
  tabIndex: number
  href?: string
  innerText: string
  textContent: string
  children: FakeElement[]
  childNodes: Array<FakeElement | { nodeType: number; textContent: string; nextSibling: unknown }>
  firstChild: unknown
  nextSibling: unknown
  parentElement: FakeElement | null
  ownerDocument: FakeDocument
  attributes: Record<string, string>
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  getBoundingClientRect(): { x: number; y: number; width: number; height: number }
  contains(other: unknown): boolean
}

interface FakeDocument {
  title: string
  readyState: string
  activeElement: FakeElement | null
  documentElement: FakeElement
  body: FakeElement
  defaultView: Record<string, unknown>
  location: { href: string }
  elementFromPoint(x: number, y: number): FakeElement | null
  getElementById(id: string): FakeElement | null
  querySelector(): FakeElement | null
}

function createFakeDom() {
  const rect = { x: 10, y: 10, width: 100, height: 30 }
  const hitByPoint: Array<{ element: FakeElement }> = []
  const ElementType = FixtureDomElement
  const fakeWindow: Record<string, unknown> = {
    Node: FixtureDomNode,
    Element: ElementType,
    HTMLElement: FixtureDomHTMLElement,
    Text: FixtureDomText,
    ShadowRoot: FixtureDomShadowRoot,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    addEventListener: () => undefined,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
      transform: 'none',
    }),
  }
  const doc = {
    title: 'SVG Fixture',
    readyState: 'complete',
    activeElement: null,
    defaultView: fakeWindow,
    location: { href: 'https://example.test/chart' },
    elementFromPoint: () => hitByPoint[0]?.element ?? null,
    getElementById: () => null,
    querySelector: () => null,
  } as unknown as FakeDocument

  function makeElement(
    tagName: string,
    opts: {
      attrs?: Record<string, string>
      text?: string
      children?: FakeElement[]
      tabIndex?: number
      href?: string
    } = {}
  ): FakeElement {
    const attrs = opts.attrs ?? {}
    const children = opts.children ?? []
    const el: FakeElement = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: attrs.id ?? '',
      className: attrs.class ?? '',
      hidden: false,
      tabIndex: opts.tabIndex ?? -1,
      href: opts.href ?? attrs.href,
      innerText: opts.text ?? '',
      textContent: opts.text ?? '',
      children,
      childNodes: [],
      firstChild: null,
      nextSibling: null,
      parentElement: null,
      ownerDocument: doc,
      attributes: attrs,
      getAttribute: name => (name in attrs ? attrs[name] : null),
      hasAttribute: name => name in attrs,
      getBoundingClientRect: () => rect,
      contains: other => other === el || children.some(child => child.contains(other)),
    }
    Object.setPrototypeOf(el, ElementType.prototype)
    for (const child of children) child.parentElement = el
    el.childNodes = opts.text
      ? [
          Object.setPrototypeOf(
            { nodeType: 3, textContent: opts.text, nextSibling: null },
            FixtureDomText.prototype
          ),
          ...children,
        ]
      : [...children]
    for (let i = 0; i < el.childNodes.length; i += 1) {
      el.childNodes[i].nextSibling = el.childNodes[i + 1] ?? null
    }
    el.firstChild = el.childNodes[0] ?? null
    return el
  }

  const button = makeElement('button', { text: 'Submit' })
  const menuCheckbox = makeElement('g-menu-item', {
    attrs: { role: 'menuitemcheckbox', 'aria-checked': 'false' },
    text: 'English (英语)',
    tabIndex: -1,
  })
  const disabledMenuCheckbox = makeElement('g-menu-item', {
    attrs: { role: 'menuitemcheckbox', 'aria-checked': 'false', 'aria-disabled': 'true' },
    text: '中文 (简体)',
    tabIndex: -1,
  })
  const svgButton = makeElement('g', { attrs: { role: 'button', 'aria-label': 'Chart Slice' } })
  const svgLink = makeElement('a', { attrs: { href: 'https://example.test/slice' }, text: 'Slice' })
  const defs = makeElement('defs', { children: [makeElement('linearGradient')] })
  const svg = makeElement('svg', { children: [defs, svgButton, svgLink] })
  const script = makeElement('script', { text: 'console.log(1)' })
  const body = makeElement('body', {
    children: [script, button, menuCheckbox, disabledMenuCheckbox, svg],
  })
  const html = makeElement('html', { children: [body] })
  doc.body = body
  doc.documentElement = html
  hitByPoint.push({ element: button })
  doc.elementFromPoint = () => null
  // Return each queried element as its own hit target so visibility checks treat all test nodes as unoccluded.
  const allTargets = [button, menuCheckbox, disabledMenuCheckbox, svgButton, svgLink]
  let currentHit: FakeElement | null = null
  for (const target of allTargets) {
    const baseRect = target.getBoundingClientRect.bind(target)
    target.getBoundingClientRect = () => {
      currentHit = target
      return baseRect()
    }
  }
  doc.elementFromPoint = () => currentHit

  return { doc, fakeWindow, makeElement }
}

describe('embedded browser inspect runtime', () => {
  test('executes cleanly and discovers interactive elements inside SVG while skipping defs/script', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_inspect.js')
    const { doc, fakeWindow, makeElement } = createFakeDom()
    const context = vm.createContext({
      window: fakeWindow,
      document: doc,
      location: doc.location,
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      URL,
      CSS: { escape: (value: string) => value },
    })
    doc.location.href = 'https://example.test/chart?mode=image&empty=&token=secret#frag'
    const rendered = source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
      JSON.stringify({ includeTextPreview: false })
    )
    const result = vm.runInContext(rendered, context) as {
      kind: string
      inspectText: string
      nodes: Array<{ role: string; name: string; tagName: string; actionable: boolean }>
    }

    expect(result.kind).toBe('browser.inspect')
    expect(result.inspectText).toContain(
      'URL: https://example.test/chart?mode=[redacted]&empty=&token=[redacted]'
    )
    expect(result.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tagName: 'button', name: 'Submit', actionable: true }),
        expect.objectContaining({
          tagName: 'g-menu-item',
          role: 'menuitemcheckbox',
          name: 'English (英语)',
          actionable: true,
        }),
        expect.objectContaining({
          tagName: 'g-menu-item',
          role: 'menuitemcheckbox',
          name: '中文 (简体)',
          actionable: false,
          states: expect.arrayContaining(['disabled']),
        }),
        expect.objectContaining({
          tagName: 'g',
          role: 'button',
          name: 'Chart Slice',
          actionable: true,
        }),
        expect.objectContaining({ tagName: 'a', role: 'link', name: 'Slice', actionable: true }),
      ])
    )
    expect(result.inspectText).toContain('menuitemcheckbox "中文 (简体)" states=disabled')
    expect(result.inspectText).toContain('actionable=false')
    expect(result.nodes.some(node => node.tagName === 'script' || node.tagName === 'defs')).toBe(
      false
    )

    const interactiveOnlyResult = vm.runInContext(
      source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
        JSON.stringify({ includeTextPreview: false, interactiveOnly: true })
      ),
      context
    ) as { nodes: Array<{ role: string; name: string }> }
    expect(
      interactiveOnlyResult.nodes.some(
        node => node.role === 'menuitemcheckbox' && node.name === '中文 (简体)'
      )
    ).toBe(false)

    const getComputedStyle = fakeWindow.getComputedStyle as () => Record<string, string>
    fakeWindow.getComputedStyle = (element: FakeElement) => ({
      ...getComputedStyle(),
      opacity: element === doc.body ? '0' : '1',
    })
    const hiddenResult = vm.runInContext(rendered, context) as {
      nodes: Array<{ name: string; actionable: boolean }>
    }
    expect(hiddenResult.nodes).toEqual([])

    let hiddenBoundsReads = 0
    const hiddenButtons = Array.from({ length: 100 }, () => {
      const child = makeElement('button', { text: 'Hidden panel button' })
      child.getBoundingClientRect = () => {
        hiddenBoundsReads++
        return { x: 0, y: 0, width: 0, height: 0 }
      }
      return child
    })
    const panel = makeElement('nav', { children: hiddenButtons })
    panel.parentElement = doc.body
    doc.body.children.push(panel)
    fakeWindow.getComputedStyle = (element: FakeElement) => ({
      ...getComputedStyle(),
      display: element === panel ? 'none' : 'block',
    })
    const pruned = vm.runInContext(
      source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
        JSON.stringify({ interactiveOnly: true, includeTextPreview: false })
      ),
      context
    ) as { nodes: Array<{ name: string }> }
    expect(pruned.nodes.some(node => node.name === 'Hidden panel button')).toBe(false)
    expect(hiddenBoundsReads).toBe(1)
  })

  test('uses the deepest shadow target for actionable hit testing', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_inspect.js')
    const { doc, fakeWindow, makeElement } = createFakeDom()
    const host = makeElement('custom-host')
    const button = makeElement('button', { text: 'Shadow target' })
    const shadow = Object.assign(new FixtureDomShadowRoot(host), {
      children: [button],
      elementFromPoint: () => button,
    })
    Object.defineProperty(host, 'shadowRoot', { value: shadow })
    Object.defineProperty(button, 'parentNode', { value: shadow })
    host.parentElement = doc.body
    doc.body.children.push(host)
    doc.elementFromPoint = () => host
    const context = vm.createContext({
      window: fakeWindow,
      document: doc,
      location: doc.location,
      URL,
      CSS: { escape: (value: string) => value },
    })
    const result = vm.runInContext(
      source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
        JSON.stringify({ interactiveOnly: true, includeTextPreview: false })
      ),
      context
    ) as { nodes: Array<{ name: string; actionable: boolean }> }
    expect(result.nodes).toContainEqual(
      expect.objectContaining({ name: 'Shadow target', actionable: true })
    )
  })

  test('maps nested frames with their borders and scales', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_inspect.js')
    const { doc, fakeWindow, makeElement } = createFakeDom()
    const frame = makeElement('iframe', { attrs: { title: 'Nested frame' } })
    frame.getBoundingClientRect = () => ({ x: 100, y: 100, width: 240, height: 120 })
    Object.assign(frame, {
      offsetWidth: 120,
      offsetHeight: 60,
      clientWidth: 116,
      clientHeight: 56,
      clientLeft: 2,
      clientTop: 2,
    })
    const button = makeElement('button', { text: 'Nested target' })
    button.getBoundingClientRect = () => ({ x: 10, y: 8, width: 30, height: 20 })
    const body = makeElement('body', { children: [button] })
    const html = makeElement('html', { children: [body] })
    const frameDocument: FakeDocument = {
      ...doc,
      body,
      documentElement: html,
      defaultView: { ...fakeWindow, frameElement: frame, innerWidth: 116, innerHeight: 56 },
      elementFromPoint: () => button,
    }
    for (const element of [html, body, button]) element.ownerDocument = frameDocument
    Object.assign(frame, { contentDocument: frameDocument })
    frame.parentElement = doc.body
    doc.body.children.push(frame)
    doc.elementFromPoint = () => frame
    const context = vm.createContext({
      window: fakeWindow,
      document: doc,
      location: doc.location,
      URL,
      CSS: { escape: (value: string) => value },
    })
    const rendered = source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
      JSON.stringify({ interactiveOnly: true, includeTextPreview: false })
    )
    const result = vm.runInContext(rendered, context) as {
      frames: unknown[]
      nodes: Array<{ name: string }>
    }
    expect(result.frames).toHaveLength(2)
    expect(result.nodes).toContainEqual(
      expect.objectContaining({
        name: 'Nested target',
        actionable: true,
        rect: { x: 124, y: 120, width: 60, height: 40 },
      })
    )

    frame.getBoundingClientRect = () => ({ x: 100, y: 100, width: 4, height: 4 })
    Object.assign(frame, { clientWidth: 0, clientHeight: 0, offsetWidth: 4, offsetHeight: 4 })
    const hidden = vm.runInContext(rendered, context) as typeof result
    expect(hidden.frames).toHaveLength(1)
    expect(hidden.nodes.some(node => node.name === 'Nested target')).toBe(false)
  })

  test('settles stalled finite animations while preserving static hidden elements', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_inspect.js')
    const { doc, fakeWindow, makeElement } = createFakeDom()
    const input = makeElement('input', {
      attrs: { 'aria-label': 'Email or username', type: 'text' },
    })
    const loginBox = makeElement('div', { children: [input] })
    const staticHiddenInput = makeElement('input', {
      attrs: { 'aria-label': 'Static hidden input', type: 'text' },
    })
    const staticHiddenBox = makeElement('div', { children: [staticHiddenInput] })
    loginBox.parentElement = doc.body
    staticHiddenBox.parentElement = doc.body
    doc.body.children.push(loginBox, staticHiddenBox)
    doc.elementFromPoint = () => input

    let boxOpacity = '0'
    const baseStyle = fakeWindow.getComputedStyle as () => Record<string, string>
    fakeWindow.getComputedStyle = (element: FakeElement) => ({
      ...baseStyle(),
      opacity: element === loginBox ? boxOpacity : element === staticHiddenBox ? '0' : '1',
    })

    const finished: string[] = []
    const makeAnimation = (
      id: string,
      props: {
        playState: string
        pending: boolean
        startTime: number | null
        timelineCurrentTime?: number
        iterations: number
        duration: number
        delay?: number
        onFinish?: () => void
      }
    ) => ({
      playState: props.playState,
      pending: props.pending,
      startTime: props.startTime,
      timeline:
        props.timelineCurrentTime !== undefined ? { currentTime: props.timelineCurrentTime } : null,
      effect: {
        getTiming: () => ({
          iterations: props.iterations,
          duration: props.duration,
          delay: props.delay ?? 0,
        }),
      },
      finish() {
        finished.push(id)
        props.onFinish?.()
      },
    })

    Object.assign(fakeWindow, { performance: { now: () => 600 } })
    Object.assign(doc, {
      getAnimations: () => [
        makeAnimation('pending-fade-in', {
          playState: 'running',
          pending: true,
          startTime: null,
          iterations: 1,
          duration: 500,
        }),
        makeAnimation('frozen-timeline-fade-in', {
          playState: 'running',
          pending: false,
          startTime: 0,
          timelineCurrentTime: 0,
          iterations: 1,
          duration: 500,
          onFinish: () => {
            boxOpacity = '1'
          },
        }),
        makeAnimation('infinite-spinner', {
          playState: 'running',
          pending: true,
          startTime: null,
          iterations: Infinity,
          duration: 900,
        }),
        makeAnimation('paused-fade', {
          playState: 'paused',
          pending: true,
          startTime: null,
          iterations: 1,
          duration: 500,
        }),
        makeAnimation('long-delay', {
          playState: 'running',
          pending: true,
          startTime: null,
          iterations: 1,
          duration: 500,
          delay: 10_000,
        }),
        makeAnimation('active-visible-animation', {
          playState: 'running',
          pending: false,
          startTime: 580,
          timelineCurrentTime: 590,
          iterations: 1,
          duration: 500,
        }),
      ],
    })

    const context = vm.createContext({
      window: fakeWindow,
      document: doc,
      location: doc.location,
      performance: { now: () => 600 },
      URL,
      CSS: { escape: (value: string) => value },
    })
    const result = vm.runInContext(
      source.replace('__WEWORK_INSPECT_OPTIONS__', () =>
        JSON.stringify({ interactiveOnly: true, includeTextPreview: false })
      ),
      context
    ) as { nodes: Array<{ name: string; actionable: boolean }> }
    expect(finished).toEqual(['pending-fade-in', 'frozen-timeline-fade-in'])
    expect(result.nodes).toContainEqual(
      expect.objectContaining({ name: 'Email or username', actionable: true })
    )
    expect(result.nodes.some(node => node.name === 'Static hidden input')).toBe(false)
  })
})
