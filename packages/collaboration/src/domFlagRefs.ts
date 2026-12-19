/** Keep a scoped style flag until the last mounted owner releases it. */
export function createScopedFlagRef(
  attribute: string,
  resolveOwner: (element: HTMLElement) => HTMLElement | null
) {
  const ownersByElement = new WeakMap<HTMLElement, number>()
  return (element: HTMLElement | null) => {
    if (!element) return
    const owner = resolveOwner(element)
    if (!owner) return
    const owners = ownersByElement.get(owner) ?? 0
    ownersByElement.set(owner, owners + 1)
    if (owners === 0) owner.setAttribute(attribute, '')
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (ownersByElement.get(owner) ?? 1) - 1
      if (remaining > 0) ownersByElement.set(owner, remaining)
      else {
        ownersByElement.delete(owner)
        owner.removeAttribute(attribute)
      }
    }
  }
}

/** Keep a document-level style flag for the lifetime of each mounted owner. */
export function createBodyFlagRef(attribute: string) {
  return createScopedFlagRef(attribute, element => element.ownerDocument.body)
}
