import { createContext } from 'react'
import type { RuntimeTaskAddress } from '@/types/api'

export interface RenameTarget {
  address: RuntimeTaskAddress
  title: string
}

export const SidebarTaskRenameContext = createContext<((target: RenameTarget) => void) | null>(null)
