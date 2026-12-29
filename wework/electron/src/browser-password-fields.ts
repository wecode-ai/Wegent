// A visibility toggle can replace the input. Track its document identity and
// anonymous position without keeping the value or retaining detached nodes.
export function createPasswordFieldGuard() {
  const nodes = new WeakSet<HTMLInputElement>()
  const ids = new Set<string>()
  const names = new WeakMap<Element, Set<string>>()
  const positions = new WeakSet<Element>()
  return {
    remember(field: HTMLInputElement) {
      nodes.add(field)
      if (field.id) ids.add(field.id)
      const scope = field.form ?? field.parentElement
      if (scope && field.name) {
        const keys = names.get(scope) ?? new Set<string>()
        keys.add(field.name)
        names.set(scope, keys)
      }
      if (!field.id && !field.name && field.parentElement)
        positions.add(field.previousElementSibling ?? field.parentElement)
    },
    isPopulated(field: HTMLInputElement) {
      if (!field.value) return false
      const scope = field.form ?? field.parentElement
      return (
        nodes.has(field) ||
        ids.has(field.id) ||
        !!(scope && names.get(scope)?.has(field.name)) ||
        !!(
          field.parentElement && positions.has(field.previousElementSibling ?? field.parentElement)
        ) ||
        field.type === 'password' ||
        /password|one-time-code/i.test(field.autocomplete) ||
        /password|passwd|otp/i.test(field.name)
      )
    },
  }
}

// Match the document boundaries readable by embedded_browser_inspect.js.
// Walk only on explicit handoff, without materializing a list of all elements.
export function hasPopulatedPassword(
  page: Document,
  sensitive: ReturnType<typeof createPasswordFieldGuard>
) {
  const roots: (Document | ShadowRoot)[] = [page]
  // Form controls named "shadowRoot" can mask the native property.
  const shadow = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')!.get!
  while (roots.length) {
    const walker = page.createTreeWalker(roots.pop()!, NodeFilter.SHOW_ELEMENT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node as Element
      if (element.localName === 'input' && sensitive.isPopulated(element as HTMLInputElement))
        return true
      if (element.localName === 'iframe' || element.localName === 'frame') {
        const child = (element as HTMLIFrameElement).contentDocument
        if (child) roots.push(child)
      }
      const nested = shadow.call(element)
      if (nested) roots.push(nested)
    }
  }
  return false
}
