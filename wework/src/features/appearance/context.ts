import { createContext } from 'react'
import type { AppearanceContextValue } from './types'

export const AppearanceContext = createContext<AppearanceContextValue | undefined>(undefined)

export const AvatarThemeStatus = createContext<{ failed: boolean; reload?: () => Promise<void> }>({
  failed: false,
})
