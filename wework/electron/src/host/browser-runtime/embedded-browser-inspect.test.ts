import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, test } from 'vitest'

const inspectRuntimePath = join(import.meta.dirname, 'embedded_browser_inspect.js')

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
  const fakeWindow: Record<string, unknown> = {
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
    for (const child of children) child.parentElement = el
    el.childNodes = opts.text
      ? [{ nodeType: 3, textContent: opts.text, nextSibling: null }, ...children]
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

  return { doc, fakeWindow }
}

describe('embedded browser inspect runtime', () => {
  test('executes cleanly and discovers interactive elements inside SVG while skipping defs/script', async () => {
    const source = await readFile(inspectRuntimePath, 'utf8')
    const { doc, fakeWindow } = createFakeDom()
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
  })

  test('uses the deepest shadow target for actionable hit testing', async () => {
    const source = await readFile(inspectRuntimePath, 'utf8')

    expect(source).toContain('const root = doc.documentElement || doc.body')
    expect(source).toContain('const hit = deepestElementFromPoint(doc, x, y)')
    expect(source).toContain('element.shadowRoot.elementFromPoint(x, y)')
  })

  test('maps nested frames with their borders and scales', async () => {
    const source = await readFile(inspectRuntimePath, 'utf8')

    expect(source).toContain('localRect.x + frameMetrics.left * frameMetrics.scaleX')
    expect(source).toContain('function frameContentMetrics(frame, rect)')
    expect(source).toContain('ancestorFramesAccept(element, x, y)')
    expect(source).toContain('viewportRect: viewportRectFor(element)')
  })
})
