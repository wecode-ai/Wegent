import { createContext } from 'react'

// Track immutable page results without retaining conversations or changing the wire model.
export const restoredPages = new WeakSet<readonly unknown[]>()
export const RestoredPageContext = createContext(false)
