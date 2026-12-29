import { createContext } from 'react'
import type { AppearanceContextValue } from './types'

export const AppearanceContext = createContext<AppearanceContextValue | undefined>(undefined)

// Only publish the style ID. Each window reads artwork from its own desktop host.
export const avatarThemeChanges =
  typeof window !== 'undefined' && window.BroadcastChannel
    ? new window.BroadcastChannel('wework:avatar-theme-changes')
    : null

export const AvatarThemeStatus = createContext<{ failed: boolean; reload?: () => Promise<void> }>({
  failed: false,
})
