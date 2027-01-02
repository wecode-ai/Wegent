import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach } from 'vitest'

/** Use the document for portals and the test root for content owned by that root. */
export function queryByTestId<T extends Element = HTMLElement>(
  id: string,
  scope: ParentNode = document
) {
  return scope.querySelector<T>(`[data-testid="${id}"]`)
}

export function getByTestId<T extends Element = HTMLElement>(id: string) {
  const element = queryByTestId<T>(id)
  if (!element) throw new Error(`Missing data-testid="${id}"`)
  return element
}

/** Keep one mounted React root per test, including tests that re-render in place. */
export function setupTestRoot(unmount: 'sync' | 'async' = 'async') {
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
      if (unmount === 'sync') act(() => root.unmount())
      else await act(async () => root.unmount())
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
    queryByTestId<T extends Element = HTMLElement>(id: string) {
      return queryByTestId<T>(id, container)
    },
    queryAllByTestId<T extends Element = HTMLElement>(id: string) {
      return container.querySelectorAll<T>(`[data-testid="${id}"]`)
    },
    render(node: ReactNode) {
      return act(async () => root.render(node))
    },
    renderSync(node: ReactNode) {
      return act(() => root.render(node))
    },
  }
}
