import { createContext, useContext, useSyncExternalStore } from 'react'
import {
  type createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { SpriteClip, SpriteOptions } from '@wegent/collaboration/conversation/avatars'
import type { AppearanceContextValue } from './types'

export const AppearanceContext = createContext<AppearanceContextValue | undefined>(undefined)

// Only publish the style ID. Each window reads artwork from its own desktop host.
export const avatarThemeChanges =
  typeof window !== 'undefined' && window.BroadcastChannel
    ? new window.BroadcastChannel('wework:avatar-theme-changes')
    : null

type Artwork = SpriteOptions & { sheet: string; clips?: SpriteClip[] }
export const AvatarThemeResource = createContext<ReturnType<
  typeof createAsyncResource<Artwork>
> | null>(null)

// Only mounted avatars and their settings need to load the selected sheet.
export function useAvatarTheme() {
  const resource = useContext(AvatarThemeResource)
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return { artwork: snapshot.data, failed: snapshot.status === 'error', reload: resource?.reload }
}
