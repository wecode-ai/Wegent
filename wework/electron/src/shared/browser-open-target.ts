/** A mounted pane, not every task in the window's shared task list. */
export interface BrowserOpenTarget {
  surfaceId: string
  baseLabel: string
  visible: boolean
  active: boolean
}

/** The renderer and host use this label to give delegated Wegent tabs a private cookie jar. */
export const TEMPORARY_WEGENT_PREFIX = 'app-wegent-temporary:'
