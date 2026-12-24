import { isPreviewableTextFile as isTextPreview } from '@wegent/chat-core/workspace-file-types'
export * from '@wegent/chat-core/workspace-file-types'

export function isCadFile(path: string) {
  return /\.cad\.json$/i.test(path)
}

export function isPreviewableTextFile(path: string) {
  return isTextPreview(path) || isCadFile(path)
}
