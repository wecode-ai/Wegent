// A visibility toggle can replace the input. Track its document identity and
// anonymous position without keeping the value or retaining detached nodes.
export function createPasswordFieldGuard() {
  const nodes = new WeakSet<HTMLInputElement>()
  const ids = new WeakMap<Document, Set<string>>()
  const names = new WeakMap<Element, Set<string>>()
  const positions = new WeakSet<Element>()
  return {
    remember(field: HTMLInputElement) {
      nodes.add(field)
      if (field.id) {
        const keys = ids.get(field.ownerDocument) ?? new Set<string>()
        keys.add(field.id)
        ids.set(field.ownerDocument, keys)
      }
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
        !!(field.id && ids.get(field.ownerDocument)?.has(field.id)) ||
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

// Share identities for nodes moved between same-origin documents. An origin
// boundary starts a separate guard in the frame's own isolated world.
const guardKey = Symbol.for('wework.browser.passwordFieldGuard')
type GuardDocument = Document & { [guardKey]?: ReturnType<typeof createPasswordFieldGuard> }

export function passwordGuardFor(page: GuardDocument) {
  return (page[guardKey] ??= createPasswordFieldGuard())
}

// Electron runs this preload again for each new frame document. Input events
// do not bubble from frames to the parent, even when both are same-origin.
export function trackFramePasswords(frame: Window) {
  let page = frame.document
  try {
    if (frame.top) page = frame.top.document
  } catch {
    // The local document is still checked even when the parent cannot read it.
  }
  const guard = passwordGuardFor(page)
  const remember = (event: Event) => {
    if (!event.isTrusted) return
    const target = event.target as Element | null
    const field = (target?.localName === 'input' ? target : event.composedPath()[0]) as
      | HTMLInputElement
      | undefined
    if (field?.localName === 'input' && field.type === 'password') guard.remember(field)
  }
  frame.addEventListener('focusin', remember, true)
  frame.addEventListener('input', remember, true)
  return guard
}

// Count reachable inputs so the debugger can detect additional closed roots.
export function hasPopulatedPassword(
  page: Document,
  sensitive: ReturnType<typeof createPasswordFieldGuard>,
  coverage?: { inputs: number }
) {
  const roots: (Document | ShadowRoot)[] = [page]
  // Form controls named "shadowRoot" can mask the native property.
  const shadow = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')!.get!
  while (roots.length) {
    const walker = page.createTreeWalker(roots.pop()!, NodeFilter.SHOW_ELEMENT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node as Element
      if (element.localName === 'input') {
        if (sensitive.isPopulated(element as HTMLInputElement)) return true
        if (coverage) coverage.inputs++
      }
      const nested = shadow.call(element)
      if (nested) roots.push(nested)
    }
  }
  return false
}
