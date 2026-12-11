// A focus jump and virtualizer corrections can share the same scroll owner.
// Remember the last actual write because the browser may coalesce scroll events.
const programmaticOffsets = new WeakMap<HTMLElement, number>()

export function setPersonalHomeScrollTop(owner: HTMLElement, offset: number) {
  const previous = owner.scrollTop
  owner.scrollTop = offset
  if (owner.scrollTop !== previous) programmaticOffsets.set(owner, owner.scrollTop)
}

export function isPersonalHomeProgrammaticScroll(owner: HTMLElement): boolean {
  const expected = programmaticOffsets.get(owner)
  if (expected === undefined) return false
  if (owner.scrollTop === expected) return true
  programmaticOffsets.delete(owner)
  return false
}
