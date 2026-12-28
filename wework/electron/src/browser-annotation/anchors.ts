import { DESIGN_PROPERTIES, type ElementAnchor } from './types.js'
export function annotationId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-')
}

function normalizedText(value: string | null | undefined, limit = 240) {
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
}

export function cssEscape(value: string) {
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(value)
  return value.replace(/[^a-zA-Z0-9_-]/g, character => `\\${character}`)
}

function isGeneratedIdentity(value: string) {
  return (
    value.length > 80 ||
    /(^|[-_])(?:[a-f0-9]{8,}|\d{6,})(?:[-_]|$)/i.test(value) ||
    /^(?:ember|react|radix|headlessui|mui)-/i.test(value)
  )
}

function uniqueSelector(root: Document | ShadowRoot, selector: string) {
  try {
    return root.querySelectorAll(selector).length === 1
  } catch {
    return false
  }
}

function selectorSegment(element: Element, root: Document | ShadowRoot) {
  if (element.id && !isGeneratedIdentity(element.id)) {
    const selector = `#${cssEscape(element.id)}`
    if (uniqueSelector(root, selector)) return selector
  }
  for (const name of ['data-testid', 'aria-label', 'name']) {
    const value = element.getAttribute(name)
    if (!value || isGeneratedIdentity(value)) continue
    const selector = `${element.localName}[${name}="${cssEscape(value)}"]`
    if (uniqueSelector(root, selector)) return selector
  }
  const classes = Array.from(element.classList)
    .filter(value => !isGeneratedIdentity(value))
    .slice(0, 3)
    .map(value => `.${cssEscape(value)}`)
    .join('')
  if (classes) {
    const selector = `${element.localName}${classes}`
    if (uniqueSelector(root, selector)) return selector
  }
  const segments: string[] = []
  let current: Element | null = element
  while (current) {
    const parent: Element | null = current.parentElement
    let segment = current.localName
    if (parent) {
      const siblings = Array.from(parent.children).filter(
        candidate => candidate.localName === current?.localName
      )
      if (siblings.length > 1) segment += `:nth-of-type(${siblings.indexOf(current) + 1})`
    }
    segments.unshift(segment)
    const selector = segments.join(' > ')
    if (uniqueSelector(root, selector)) return selector
    current = parent
  }
  return segments.join(' > ') || element.localName
}

export function selectorFor(element: Element) {
  const segments: string[] = []
  let current: Element = element
  while (true) {
    const root = current.getRootNode()
    if (!(root instanceof Document || root instanceof ShadowRoot)) break
    segments.unshift(selectorSegment(current, root))
    if (!(root instanceof ShadowRoot)) break
    current = root.host
  }
  return segments.length > 1 ? `shadow:${segments.join(' >>> ')}` : segments[0]
}

export function queryAnchorSelector(selector: string): Element | null {
  const shadowSelector = selector.startsWith('shadow:')
  const segments = (shadowSelector ? selector.slice('shadow:'.length) : selector).split(' >>> ')
  let root: Document | ShadowRoot = document
  let element: Element | null = null
  for (const [index, segment] of segments.entries()) {
    try {
      element = root.querySelector(segment)
    } catch {
      return null
    }
    if (!element) return null
    if (index < segments.length - 1) {
      if (!element.shadowRoot) return null
      root = element.shadowRoot
    }
  }
  return element
}

function accessibleName(element: Element) {
  return normalizedText(
    element.getAttribute('aria-label') ||
      element.getAttribute('alt') ||
      element.getAttribute('title') ||
      element.textContent,
    160
  )
}

function roleFor(element: Element) {
  const explicit = element.getAttribute('role')
  if (explicit) return explicit
  if (element instanceof HTMLButtonElement) return 'button'
  if (element instanceof HTMLAnchorElement && element.href) return 'link'
  if (element instanceof HTMLInputElement)
    return element.type === 'checkbox' ? 'checkbox' : 'textbox'
  return undefined
}

function elementPath(element: Element) {
  const path: string[] = []
  let current: Element | null = element
  while (current && path.length < 8) {
    path.unshift(current.localName)
    const root = current.getRootNode()
    current = root instanceof ShadowRoot ? root.host : current.parentElement
  }
  return path
}

function scrollContainers(element: Element) {
  const result: ElementAnchor['scrollContainers'] = []
  let current = element.parentElement
  while (current) {
    const style = getComputedStyle(current)
    if (/(auto|scroll)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
      result.push({
        selector: selectorFor(current),
        left: current.scrollLeft,
        top: current.scrollTop,
      })
    }
    current = current.parentElement
  }
  return result
}

export function anchorFor(element: Element): ElementAnchor {
  const rect = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  return {
    kind: 'element',
    pageUrl: location.href,
    frameUrl: location.href,
    framePath: [],
    selector: selectorFor(element),
    elementPath: elementPath(element),
    tagName: element.localName,
    role: roleFor(element),
    name: accessibleName(element),
    title: normalizedText(element.getAttribute('title'), 160) || undefined,
    immediateText: normalizedText(element.textContent),
    nearbyText: normalizedText(element.parentElement?.textContent),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    fixedPosition: style.position === 'fixed' || style.position === 'sticky',
    scrollContainers: scrollContainers(element),
  }
}

export function designValuesFor(element: Element) {
  const style = getComputedStyle(element)
  const values = Object.fromEntries(
    DESIGN_PROPERTIES.map(property => [property, style.getPropertyValue(property).trim()])
  )
  if (
    !element.childElementCount &&
    !element.matches('input,textarea,select,script,style,[contenteditable=true]') &&
    element.textContent &&
    element.textContent.length <= 2048
  )
    values.text = element.textContent
  return values
}

export function isVisible(element: Element) {
  const rect = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    Number(style.opacity) !== 0
  )
}

/** Reuse the live element when possible. If it disappeared, only a unique
 * visible replacement may inherit the edit. Never guess by screen distance. */
export function createAnchorResolver() {
  const byTag = new Map<string, Map<string, Element | null>>()
  return (anchor: ElementAnchor) => {
    const direct = queryAnchorSelector(anchor.selector)
    const label = anchor.name || anchor.immediateText
    if (
      direct &&
      direct.localName === anchor.tagName &&
      isVisible(direct) &&
      (!label || anchor.selector.startsWith('#') || accessibleName(direct) === label)
    )
      return direct
    if (!label || anchor.selector.startsWith('shadow:')) return null
    let index = byTag.get(anchor.tagName)
    if (!index) {
      index = new Map()
      for (const candidate of document.getElementsByTagName(anchor.tagName)) {
        const name = accessibleName(candidate)
        if (!name || !isVisible(candidate)) continue
        index.set(name, index.has(name) ? null : candidate)
      }
      byTag.set(anchor.tagName, index)
    }
    return index.get(label) ?? null
  }
}
