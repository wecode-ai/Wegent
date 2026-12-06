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

interface FakeActionElement {
  nodeType: number
  tagName: string
  id: string
  className: string
  hidden: boolean
  isConnected: boolean
  tabIndex: number
  innerText: string
  textContent: string
  children: FakeActionElement[]
  parentElement: FakeActionElement | null
  parentNode?: unknown
  ownerDocument: FakeActionDocument
  clicked: number
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  getBoundingClientRect(): { x: number; y: number; width: number; height: number }
  contains(other: unknown): boolean
  scrollIntoView(): void
  focus(): void
  dispatchEvent(): boolean
  click(): void
  closest(): null
}

interface FakeActionDocument {
  title: string
  readyState: string
  activeElement: FakeActionElement | null
  body: FakeActionElement
  defaultView: Record<string, unknown>
  location: { href: string }
  querySelectorAll(selector: string): FakeActionElement[]
  elementFromPoint(x: number, y: number): FakeActionElement | null
  querySelector(): FakeActionElement | null
}

function runActionInVm(
  source: string,
  input: Record<string, unknown>,
  options: {
    matches?: FakeActionElement[]
    hitElement?: FakeActionElement | null
    styles?: WeakMap<FakeActionElement, Record<string, string>>
  }
) {
  const styles = options.styles ?? new WeakMap<FakeActionElement, Record<string, string>>()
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
    getComputedStyle: (el: FakeActionElement) =>
      styles.get(el) ?? {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        cursor: 'default',
        transform: 'none',
      },
    MouseEvent: class MouseEvent {
      constructor(
        public type: string,
        public init?: Record<string, unknown>
      ) {}
    },
    PointerEvent: class PointerEvent {
      constructor(
        public type: string,
        public init?: Record<string, unknown>
      ) {}
    },
  }
  const doc = {
    title: 'Menu Fixture',
    readyState: 'complete',
    activeElement: null,
    defaultView: fakeWindow,
    location: { href: 'https://example.test/settings' },
    querySelectorAll: () => options.matches ?? [],
    elementFromPoint: () => options.hitElement ?? null,
    querySelector: () => null,
  } as unknown as FakeActionDocument

  const makeEl = (
    tagName: string,
    opts: {
      attrs?: Record<string, string>
      text?: string
      tabIndex?: number
      rect?: { x: number; y: number; width: number; height: number }
      style?: Record<string, string>
      parent?: FakeActionElement | null
      children?: FakeActionElement[]
    } = {}
  ): FakeActionElement => {
    const attrs = opts.attrs ?? {}
    const rect = opts.rect ?? { x: 20, y: 20, width: 120, height: 32 }
    const children = opts.children ?? []
    const el: FakeActionElement = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: attrs.id ?? '',
      className: attrs.class ?? '',
      hidden: false,
      isConnected: true,
      tabIndex: opts.tabIndex ?? -1,
      innerText: opts.text ?? '',
      textContent: opts.text ?? '',
      children,
      parentElement: opts.parent ?? null,
      parentNode: undefined,
      ownerDocument: doc,
      clicked: 0,
      getAttribute: name => (name in attrs ? attrs[name] : null),
      hasAttribute: name => name in attrs,
      getBoundingClientRect: () => rect,
      contains: other => {
        let current = other as FakeActionElement | null
        while (current) {
          if (current === el) return true
          current = current.parentElement
        }
        return false
      },
      scrollIntoView: () => undefined,
      focus: () => {
        doc.activeElement = el
      },
      dispatchEvent: () => true,
      click: () => {
        el.clicked += 1
      },
      closest: () => null,
    }
    Object.setPrototypeOf(el, ElementType.prototype)
    for (const child of children) child.parentElement = el
    if (opts.parent) opts.parent.children.push(el)
    if (opts.style) styles.set(el, opts.style)
    return el
  }

  doc.body = makeEl('body', { text: 'Settings' })
  return {
    doc,
    makeEl,
    run: (matches: FakeActionElement[], hitElement: FakeActionElement | null) => {
      doc.querySelectorAll = () => matches
      doc.elementFromPoint = () => hitElement
      const context = vm.createContext({
        window: fakeWindow,
        document: doc,
        location: doc.location,
        Date,
        performance,
        CSS: { escape: (value: string) => value },
      })
      const rendered = source.replace('__WEWORK_ACTION_INPUT__', () => JSON.stringify(input))
      return vm.runInContext(rendered, context, { timeout: 1000 }) as {
        ok: boolean
        target?: { role?: string; name?: string }
        error?: { code?: string; message?: string }
        warnings?: Array<{ code: string; message: string }>
      }
    },
  }
}

describe('embedded browser action runtime', () => {
  test('resolves visible semantic role+name targets and prefers inner controls over wrappers', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const harness = runActionInVm(
      source,
      { action: 'click', role: 'menuitemcheckbox', name: 'English' },
      {}
    )
    const hiddenItem = harness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (Hidden)',
      rect: { x: 0, y: 0, width: 0, height: 0 },
      style: { display: 'none', visibility: 'hidden', opacity: '0', cursor: 'default' },
      parent: harness.doc.body,
    })
    const wrapper = harness.makeEl('div', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (英语)',
      parent: harness.doc.body,
    })
    const visibleItem = harness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (英语)',
      tabIndex: -1,
      parent: wrapper,
    })

    const result = harness.run([], visibleItem)

    expect(result.ok).toBe(true)
    expect(hiddenItem.clicked).toBe(0)
    expect(wrapper.clicked).toBe(0)
    expect(visibleItem.clicked).toBe(1)
    expect(result.target).toMatchObject({ role: 'menuitemcheckbox', name: 'English (英语)' })

    // exact=true rejects substring-only matches cleanly.
    const exactHarness = runActionInVm(
      source,
      { action: 'click', role: 'menuitemcheckbox', name: 'English', exact: true },
      {}
    )
    exactHarness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (英语)',
      parent: exactHarness.doc.body,
    })
    const exactResult = exactHarness.run([], null)
    expect(exactResult.ok).toBe(false)
    expect(exactResult.error?.code).toBe('element_not_found')

    // Hidden-only semantic matches report element_not_visible rather than element_not_found.
    const hiddenHarness = runActionInVm(
      source,
      { action: 'click', role: 'button', name: '保存' },
      {}
    )
    hiddenHarness.makeEl('button', {
      text: '保存',
      rect: { x: 0, y: 0, width: 0, height: 0 },
      style: { display: 'none', visibility: 'hidden', opacity: '0', cursor: 'default' },
      parent: hiddenHarness.doc.body,
    })
    const hiddenResult = hiddenHarness.run([], null)
    expect(hiddenResult.ok).toBe(false)
    expect(hiddenResult.error?.code).toBe('element_not_visible')

    const transparentHarness = runActionInVm(
      source,
      { action: 'click', role: 'button', name: '保存' },
      {}
    )
    let transparentParent = transparentHarness.makeEl('div', {
      style: { display: 'block', visibility: 'visible', opacity: '0' },
      parent: transparentHarness.doc.body,
    })
    class AdoptedElementType extends FixtureDomNode {}
    Object.setPrototypeOf(transparentParent, AdoptedElementType.prototype)
    for (let depth = 0; depth < 40; depth++) {
      transparentParent = transparentHarness.makeEl('div', { parent: transparentParent })
    }
    const transparentChild = transparentHarness.makeEl('button', {
      text: '保存',
      parent: transparentParent,
    })
    const transparentResult = transparentHarness.run([], transparentChild)
    expect(transparentResult.ok).toBe(false)
    expect(transparentResult.error).toMatchObject({
      code: 'element_not_visible',
      message: expect.stringContaining('ancestor <div> has near-zero opacity'),
    })
    expect(transparentChild.clicked).toBe(0)

    // <label for="..."> takes precedence over placeholder for semantic textbox matching.
    const labelHarness = runActionInVm(
      source,
      { action: 'click', role: 'textbox', name: '任务名称' },
      {}
    )
    const labelEl = labelHarness.makeEl('label', {
      attrs: { for: 'task-name' },
      text: '任务名称',
      parent: labelHarness.doc.body,
    })
    const inputEl = labelHarness.makeEl('input', {
      attrs: { id: 'task-name', placeholder: '输入名称' },
      parent: labelHarness.doc.body,
    })
    labelHarness.doc.querySelector = ((sel: string) =>
      sel === 'label[for="task-name"]' ? labelEl : null) as typeof labelHarness.doc.querySelector
    const labelResult = labelHarness.run([], inputEl)
    expect(labelResult.ok).toBe(true)
    expect(inputEl.clicked).toBe(1)

    // Multiple visible sibling controls with the same role+name fail as ambiguous_target.
    const dupHarness = runActionInVm(source, { action: 'click', role: 'button', name: 'Save' }, {})
    const dupA = dupHarness.makeEl('button', { text: 'Save', parent: dupHarness.doc.body })
    const dupB = dupHarness.makeEl('button', { text: 'Save', parent: dupHarness.doc.body })
    const dupResult = dupHarness.run([], dupA)
    expect(dupResult.ok).toBe(false)
    expect(dupResult.error?.code).toBe('ambiguous_target')
    expect(dupA.clicked).toBe(0)
    expect(dupB.clicked).toBe(0)

    // exact=true with an empty name matches only unnamed controls of the requested role.
    const unnamedHarness = runActionInVm(
      source,
      { action: 'click', role: 'textbox', name: '', exact: true },
      {}
    )
    const namedInput = unnamedHarness.makeEl('input', {
      attrs: { placeholder: '搜索模型...' },
      parent: unnamedHarness.doc.body,
    })
    const unnamedTextarea = unnamedHarness.makeEl('textarea', {
      parent: unnamedHarness.doc.body,
    })
    const unnamedResult = unnamedHarness.run([], unnamedTextarea)
    expect(unnamedResult.ok).toBe(true)
    expect(namedInput.clicked).toBe(0)
    expect(unnamedTextarea.clicked).toBe(1)

    // SVG anchor with xlink:href is inferred as role="link", matching inspection.
    const svgLinkHarness = runActionInVm(
      source,
      { action: 'click', role: 'link', name: 'SVG Docs' },
      {}
    )
    const svgAnchor = svgLinkHarness.makeEl('a', {
      attrs: { 'xlink:href': '#docs' },
      text: 'SVG Docs',
      parent: svgLinkHarness.doc.body,
    })
    const svgLinkResult = svgLinkHarness.run([], svgAnchor)
    expect(svgLinkResult.ok).toBe(true)
    expect(svgAnchor.clicked).toBe(1)

    // Offscreen child iframe button ranks below a visible top-level button instead of tying.
    const frameHarness = runActionInVm(
      source,
      { action: 'click', role: 'button', name: 'Save' },
      {}
    )
    const topSave = frameHarness.makeEl('button', {
      text: 'Save',
      rect: { x: 20, y: 20, width: 80, height: 30 },
      parent: frameHarness.doc.body,
    })
    const iframeDoc = {
      defaultView: null as unknown,
      body: null as unknown,
      documentElement: null as unknown,
      querySelector: () => null,
      getElementById: () => null,
      elementsFromPoint: () => [],
    }
    const iframeEl = frameHarness.makeEl('iframe', {
      rect: { x: 0, y: 1_500, width: 400, height: 200 },
      parent: frameHarness.doc.body,
    })
    Object.assign(iframeEl, {
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 400,
      clientHeight: 200,
      offsetWidth: 400,
      offsetHeight: 200,
    })
    const iframeWin = {
      Element: frameHarness.doc.defaultView.Element,
      frameElement: iframeEl,
      innerWidth: 400,
      innerHeight: 200,
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        cursor: 'pointer',
        borderLeftWidth: '0',
        borderTopWidth: '0',
        paddingLeft: '0',
        paddingTop: '0',
        transform: 'none',
      }),
    }
    iframeDoc.defaultView = iframeWin
    const iframeBody = frameHarness.makeEl('body', {
      rect: { x: 0, y: 0, width: 400, height: 200 },
    })
    ;(iframeBody as unknown as { ownerDocument: unknown }).ownerDocument = iframeDoc
    iframeDoc.body = iframeBody
    iframeDoc.documentElement = iframeBody
    ;(iframeEl as unknown as { contentDocument: unknown }).contentDocument = iframeDoc
    const iframeSave = frameHarness.makeEl('button', {
      text: 'Save',
      rect: { x: 20, y: 20, width: 80, height: 30 },
      parent: iframeBody,
    })
    ;(iframeSave as unknown as { ownerDocument: unknown }).ownerDocument = iframeDoc
    const frameResult = frameHarness.run([], topSave)
    expect(frameResult.ok).toBe(true)
    expect(topSave.clicked).toBe(1)
    expect(iframeSave.clicked).toBe(0)

    // A border does not provide a content viewport for a zero-sized frame.
    frameHarness.doc.body.children = [iframeEl]
    iframeEl.getBoundingClientRect = () => ({ x: 0, y: 0, width: 4, height: 4 })
    Object.assign(iframeEl, { clientWidth: 0, clientHeight: 0, offsetWidth: 4, offsetHeight: 4 })
    const zeroFrameResult = frameHarness.run([], null)
    expect(zeroFrameResult.error).toMatchObject({
      code: 'element_not_visible',
      message: expect.stringContaining('ancestor <iframe> has no layout bounds'),
    })
    expect(iframeSave.clicked).toBe(0)
  })

  test('prefers the first visible element when a CSS selector matches hidden and visible nodes', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const harness = runActionInVm(
      source,
      { action: 'click', selector: '[role="menuitemcheckbox"]' },
      {}
    )
    const hiddenItem = harness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'Afrikaans',
      rect: { x: 0, y: 0, width: 0, height: 0 },
      style: { display: 'none', visibility: 'hidden', opacity: '0', cursor: 'default' },
    })
    const boxlessParent = harness.makeEl('div', {
      style: { display: 'contents', visibility: 'visible', opacity: '0' },
    })
    const visibleItem = harness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (英语)',
      tabIndex: -1,
      parent: boxlessParent,
    })

    const result = harness.run([hiddenItem, visibleItem], visibleItem)

    expect(result.ok).toBe(true)
    expect(hiddenItem.clicked).toBe(0)
    expect(visibleItem.clicked).toBe(1)
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'ambiguous_selector',
          message: expect.stringContaining('first visible'),
        }),
      ])
    )

    let hiddenScrolls = 0
    hiddenItem.scrollIntoView = () => {
      hiddenScrolls++
    }
    const hiddenResult = harness.run([hiddenItem], null)
    expect(hiddenResult.error?.code).toBe('element_not_visible')
    expect(hiddenScrolls).toBe(0)
  })

  test('ignores non-ShadowRoot hosts and terminates cyclic ancestor chains', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const fixture = runActionInVm(source, { action: 'click', selector: 'button' }, {})
    const button = fixture.makeEl('button', { text: 'Visible', parent: fixture.doc.body })
    fixture.doc.body.parentNode = { nodeType: 11, host: fixture.doc.body }
    expect(fixture.run([button], button).ok).toBe(true)
    expect(button.clicked).toBe(1)

    const cyclic = runActionInVm(source, { action: 'click', selector: 'button' }, {})
    const parent = cyclic.makeEl('div', { parent: cyclic.doc.body })
    const child = cyclic.makeEl('button', { text: 'Cyclic', parent })
    parent.parentElement = parent
    const result = cyclic.run([child], child)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: 'element_not_visible',
      message: expect.stringContaining('ancestor visibility chain contains a cycle'),
    })
    expect(child.clicked).toBe(0)
  })

  test('resolves roving-tabindex menuitemcheckbox targets on coordinate clicks instead of climbing to the menu container', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const harness = runActionInVm(source, { action: 'click', x: 50, y: 36 }, {})
    const menu = harness.makeEl('g-menu', { attrs: { role: 'menu' }, tabIndex: 0 })
    const item = harness.makeEl('g-menu-item', {
      attrs: { role: 'menuitemcheckbox' },
      text: 'English (英语)',
      tabIndex: -1,
      parent: menu,
    })
    const labelSpan = harness.makeEl('span', { text: 'English (英语)', parent: item })

    const result = harness.run([], labelSpan)

    expect(result.ok).toBe(true)
    expect(item.clicked).toBe(1)
    expect(menu.clicked).toBe(0)
    expect(result.target).toMatchObject({ role: 'menuitemcheckbox', name: 'English (英语)' })
  })

  test('uses the deepest shadow target for coordinate hit testing and visibility', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const harness = runActionInVm(source, { action: 'click', x: 40, y: 40 }, {})
    const host = harness.makeEl('custom-button', {
      attrs: { role: 'button', 'aria-label': 'Shadow target' },
      parent: harness.doc.body,
    })
    const label = harness.makeEl('span', { text: 'Shadow label' })
    const shadow = Object.assign(new FixtureDomShadowRoot(host), {
      children: [label],
      elementFromPoint: () => label,
    })
    Object.defineProperty(host, 'shadowRoot', { value: shadow })
    label.parentNode = shadow
    Object.defineProperty(label, 'getRootNode', { value: () => shadow })
    const result = harness.run([], host)
    expect(result.ok).toBe(true)
    expect(host.clicked).toBe(1)
    expect(label.clicked).toBe(0)
  })

  test('keeps local target coordinates separate from parent-frame viewport coordinates', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')

    expect(source).toContain('viewportRect: geometry.viewportRect')
    expect(source).toContain('point = pointInParentFrame(frame, point)')
    expect(source).toContain('return geometryFor(element).viewportRect')
  })

  test('keeps preflight warnings iterable for failed visibility checks', async () => {
    const source = await loadBrowserRuntimeScript('embedded_browser_action.js')

    expect(source).toMatch(
      /function errorResult[\s\S]*?error: errorObject\(code, message, suggestedNextAction\),\s*warnings: \[\]/
    )
  })
})
