import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { avatarThemeChanges, AvatarThemeResource, useAvatarTheme } from './context'
import { useMemo, type ReactNode } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  AvatarThemeFrame,
  type SpriteSheet,
  type SubagentAvatarArtProps,
  defaultSubagentAvatarStyle,
  isImportedAvatarStyle,
  isSubagentAvatarStyle,
  SubagentAvatarContext,
  subagentAvatars,
} from '@wegent/collaboration/conversation/avatars'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { decodeBase64Chunk } from '@/lib/workspace-file-bytes'
import type { AppearanceConfig } from './types'

function ImportedAvatar(props: SubagentAvatarArtProps) {
  const { artwork, failed } = useAvatarTheme()
  if (failed || !artwork) {
    const Fallback = subagentAvatars[defaultSubagentAvatarStyle]
    return <Fallback {...props} />
  }
  return (
    <AvatarThemeFrame
      {...artwork}
      {...props}
      assignmentGroup={props.assignmentGroup ?? props.seed}
    />
  )
}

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
    if (resource?.hasSubscribers() && event.data === resource.key) void resource.reload()
  })
  const builtin = isSubagentAvatarStyle(style) ? style : defaultSubagentAvatarStyle
  return (
    <AvatarThemeResource.Provider value={resource}>
      <SubagentAvatarContext.Provider value={resource ? ImportedAvatar : subagentAvatars[builtin]}>
        {children}
      </SubagentAvatarContext.Provider>
    </AvatarThemeResource.Provider>
  )
}
