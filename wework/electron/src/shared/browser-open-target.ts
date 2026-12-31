/** A mounted pane, not every task in the window's shared task list. */
export interface BrowserOpenTarget {
  surfaceId: string
  baseLabel: string
  visible: boolean
  active: boolean
}
