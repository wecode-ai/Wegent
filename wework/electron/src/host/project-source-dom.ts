// These functions run in an isolated browser world. Their only inputs are data.
export type DomRequest = {
  action: 'queryAll' | 'text' | 'html' | 'scroll'
  selector: string
  children?: string[]
  pixels?: number
}

export function readDom({ action, selector, children, pixels }: DomRequest) {
  const maxChars = 1024 * 1024
  let remaining = maxChars
  function charge(value: string) {
    remaining -= value.length + 8
    if (remaining < 0) throw new RangeError('limit')
    return value
  }
  const visible = (item: Element) =>
    item.getClientRects().length && getComputedStyle(item).visibility === 'visible'
  const excluded =
    'script,style,noscript,template,iframe,object,embed,input,textarea,select,meta,link,[hidden],[contenteditable]'
  const allowed =
    /^(?:id|class|title|role|alt|lang|datetime|name|aria-[\w-]+|data-[\w-]+|href|src)$/
  const secret =
    /password|secret|authorization|credential|cookie|api[_.-]?key|token|nonce|csrf|session|signature/i
  function attribute(node: Element, name: string) {
    if (!allowed.test(name) || secret.test(name)) return null
    const value = node.getAttribute(name)
    if (!value || value.length > 4096) return null
    if (name !== 'href' && name !== 'src') return value
    if (!URL.canParse(value, location.href)) return null
    const url = new URL(value, location.href)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    if (url.hash && !/^#!?\/[^?]*$/.test(url.hash)) url.hash = ''
    for (const key of Array.from(url.searchParams.keys())) {
      if (secret.test(key)) url.searchParams.delete(key)
    }
    return url.href
  }
  function describe(node: Element) {
    const attributes: Record<string, string> = Object.create(null)
    for (const name of node.getAttributeNames()) {
      const value = attribute(node, name)
      if (value !== null) attributes[charge(name)] = charge(value)
    }
    remaining -= 64
    return {
      tag: node.localName,
      text: charge(((node as HTMLElement).innerText ?? node.textContent ?? '').trim()),
      attributes,
      href: attributes.href,
    }
  }
  // Serialize inert, rendered markup. Never expose form values, inline scripts
  // or handlers, even when a selector matched a parent of a private field.
  function markup(root: Element) {
    const inert = document.implementation.createHTMLDocument('')
    const tree = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(item) {
        if (
          item instanceof Element &&
          (item.matches(excluded) ||
            getComputedStyle(item).display === 'none' ||
            getComputedStyle(item).visibility !== 'visible')
        )
          return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const copies = new WeakMap<Node, Node>()
    const result = inert.createElement('div')
    let count = 0
    let size = 0
    do {
      const item = tree.currentNode
      if (++count > 20000) throw new RangeError('limit')
      let next: Node
      if (item instanceof Element) {
        const element = inert.createElement(item.localName)
        for (const name of item.getAttributeNames()) {
          const value = attribute(item, name)
          if (value !== null) {
            size += value.length
            element.setAttribute(name, value)
          }
        }
        next = element
      } else {
        const text = item.textContent ?? ''
        size += text.length
        next = inert.createTextNode(text)
      }
      if (size > maxChars) throw new RangeError('limit')
      copies.set(item, next)
      const parent = item.parentNode && copies.get(item.parentNode)
      ;(parent || result).appendChild(next)
    } while (tree.nextNode())
    return result.innerHTML
  }
  if (action === 'scroll') {
    const target = selector ? document.querySelector(selector) : window
    if (!target) return { error: 'browserTarget' }
    target.scrollBy({ top: pixels, behavior: 'instant' })
    return { value: target instanceof Window ? target.scrollY : target.scrollTop }
  }
  function* find(root: Element | Document, css: string) {
    const matches = root.querySelectorAll(css)
    for (let i = 0; i < matches.length; i++) {
      const node = matches[i]
      if (!node.closest(excluded) && visible(node)) yield node
    }
  }
  try {
    if (action === 'queryAll') {
      const rows = []
      for (const node of find(document, selector)) {
        const row = {
          ...describe(node),
          children:
            children &&
            Object.fromEntries(
              children.map(css => [charge(css), Array.from(find(node, css), describe)])
            ),
        }
        rows.push(row)
      }
      return { value: rows }
    }
    const node = find(document, selector).next().value
    if (!node) return { error: 'browserTarget' }
    const value =
      action === 'html'
        ? markup(node)
        : ((node as HTMLElement).innerText ?? node.textContent ?? '').trim()
    return value.length > maxChars ? { error: 'limit' } : { value }
  } catch (error) {
    return { error: error instanceof RangeError ? 'limit' : 'browserTarget' }
  }
}

// Browser fetch preserves the on-device login and the site's CSP. The caller
// can read the response body, never the cookie jar or request/response headers.
export async function getResource(url: string) {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'same-origin',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  })
  const type = (response.headers.get('content-type') ?? '').split(';')[0]
  const stream = response.body?.getReader()
  const decoder = new TextDecoder()
  let body = ''
  let total = 0
  while (stream) {
    const { value, done } = await stream.read()
    if (done) break
    total += value.length
    if (total > 1024 * 1024) {
      await stream.cancel()
      return { error: 'limit' }
    }
    body += decoder.decode(value, { stream: true })
  }
  return { value: { status: response.status, type, body: body + decoder.decode() } }
}
