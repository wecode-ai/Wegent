import { afterEach, beforeEach, vi } from 'vitest'
import { setupTestRoot } from './setupTestRoot'

export function stubResizeObserver() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
}

// jsdom omits the text-range geometry ProseMirror reads when restoring selection.
export function setupRangeGeometry() {
  const original = Object.getOwnPropertyDescriptors(Range.prototype)
  beforeEach(() => {
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
    })
  })
  afterEach(() => {
    for (const name of ['getClientRects', 'getBoundingClientRect'] as const) {
      const descriptor = original[name]
      if (descriptor) Object.defineProperty(Range.prototype, name, descriptor)
      else Reflect.deleteProperty(Range.prototype, name)
    }
  })
}

/** Install the editor's DOM dependencies before mounting and restore them after unmount. */
export function setupEditorTestRoot() {
  setupRangeGeometry()
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 0)
    vi.stubGlobal('cancelAnimationFrame', () => {})
    stubResizeObserver()
  })
  afterEach(() => vi.unstubAllGlobals())
  return setupTestRoot('sync')
}
