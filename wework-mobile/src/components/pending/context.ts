import { createContext, useContext } from 'react'
import type { PendingQueue } from '@/services/pendingQueue'

export const PendingContext = createContext<PendingQueue | null>(null)
export const usePendingQueue = () => useContext(PendingContext)!
