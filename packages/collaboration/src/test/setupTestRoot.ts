import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach } from 'vitest'

/** Keep one mounted React root per test, including tests that re-render in place. */
export function setupTestRoot() {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    try {
      await act(async () => root.unmount())
    } finally {
      container.remove()
    }
  })

  return {
    get container() {
      return container
    },
    get root() {
      return root
    },
  }
}
