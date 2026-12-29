import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { avatarThemeChanges, AvatarThemeStatus } from './context'
import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import {
  type SpriteSheet,
  defaultSubagentAvatarStyle,
  isImportedAvatarStyle,
  isSubagentAvatarStyle,
  SubagentAvatarContext,
  subagentAvatars,
} from '@wegent/collaboration/conversation/avatars'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { decodeBase64Chunk } from '@/lib/workspace-file-bytes'
import type { AppearanceConfig } from './types'

export function AvatarThemeProvider({
  style,
  children,
}: {
  style: AppearanceConfig['subagentAvatar']
  children: ReactNode
}) {
  const resource = useMemo(
    () =>
      isImportedAvatarStyle(style)
        ? createAsyncResource(
            style,
            async signal => {
              const result = await invokeDesktopHost<string | SpriteSheet>(
                'avatarThemes.read',
                {
                  name: style.slice(7),
                },
                signal
              )
              const { image, ...options } = typeof result === 'string' ? { image: result } : result
              const bytes = decodeBase64Chunk(image)
              const sheet = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
              try {
                const preview = new Image()
                preview.src = sheet
                await preview.decode()
                return { sheet, ...options }
              } catch (error) {
                URL.revokeObjectURL(sheet)
                throw error
              }
            },
            { release: data => URL.revokeObjectURL(data.sheet) }
          )
        : null,
    [style]
  )
  useDOMEvent<MessageEvent<unknown>>(resource && avatarThemeChanges, 'message', event => {
    if (resource && event.data === resource.key) void resource.reload()
  })
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const status = useMemo(
    () => ({ failed: snapshot.status === 'error', reload: resource?.reload }),
    [snapshot.status, resource]
  )
  const builtin = isSubagentAvatarStyle(style) ? style : defaultSubagentAvatarStyle
  return (
    <AvatarThemeStatus.Provider value={status}>
      <SubagentAvatarContext.Provider
        value={
          status.failed ? subagentAvatars[builtin] : (snapshot.data ?? subagentAvatars[builtin])
        }
      >
        {children}
      </SubagentAvatarContext.Provider>
    </AvatarThemeStatus.Provider>
  )
}
