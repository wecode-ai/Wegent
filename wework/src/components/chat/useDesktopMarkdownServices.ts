import { useMemo } from 'react'
import {
  browserMarkdownServices,
  markdownMessages,
  useMarkdownServices,
  type MarkdownServices,
} from '@wegent/collaboration/markdown'
import { useTranslation } from '@/hooks/useTranslation'
import { useOptionalAppearance } from '@/features/appearance'
import { getRuntimeConfig } from '@/config/runtime'
import { copyTextToClipboard } from '@/lib/clipboard'
import { openExternalUrl } from '@/lib/external-links'
import { readElectronLocalFile } from '@/lib/electron-local-file'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { navigateTo } from '@/lib/navigation'
import { CodexInlineVisualizationHost } from './CodexInlineVisualizationHost'
import { createElement } from 'react'
import { useAttachmentDownload } from './AttachmentDownloadContext'
import { DesktopMarkdownImage, type MarkdownImageTarget } from './DesktopMarkdownImage'
import { resolveDesktopMarkdownImageArtifact } from './desktopMarkdownImageArtifact'

const readLocalFile = async (path: string) => new Blob([await readElectronLocalFile(path)])
const desktopStreamingTextFlushIntervalMs = 125

export function useDesktopMarkdownServices(
  imageTarget?: MarkdownImageTarget | null
): MarkdownServices {
  const inherited = useMarkdownServices()
  const { t: chatTranslate } = useTranslation('chat')
  const { t: commonTranslate, i18n } = useTranslation('common')
  const theme = useOptionalAppearance()?.resolvedMode ?? 'system'
  const fetchAttachmentBlob = useAttachmentDownload()
  const plantumlServerUrl = getRuntimeConfig().plantumlServerUrl
  return useMemo(
    () => ({
      ...browserMarkdownServices,
      translate: (key: string, fallback?: string) =>
        key.startsWith('table.')
          ? chatTranslate(key)
          : /^(?:code|citation|followup|image)\./.test(key)
            ? markdownMessages[i18n?.language?.startsWith('zh') ? 'zh-CN' : 'en'][
                key as keyof typeof markdownMessages.en
              ]
            : fallback === undefined
              ? commonTranslate(key)
              : commonTranslate(key, fallback),
      copyText: copyTextToClipboard,
      openExternalUrl,
      openAuthorizationUrl: (url: string) => openExternalUrl(url, { target: 'system' }),
      navigateTo,
      fetchAttachmentBlob,
      readLocalFile: isElectronRuntime() ? readLocalFile : undefined,
      ...(imageTarget === undefined
        ? {
            readMarkdownImage: inherited.readMarkdownImage,
            openMarkdownImage: inherited.openMarkdownImage,
            resolveImageUrl: inherited.resolveImageUrl,
          }
        : {}),
      renderMarkdownImage:
        imageTarget === undefined && inherited.renderMarkdownImage
          ? inherited.renderMarkdownImage
          : imageTarget || isElectronRuntime()
            ? image => createElement(DesktopMarkdownImage, { ...image, target: imageTarget })
            : undefined,
      resolveImageArtifact:
        imageTarget === undefined && inherited.resolveImageArtifact
          ? inherited.resolveImageArtifact
          : imageTarget || isElectronRuntime()
            ? image => resolveDesktopMarkdownImageArtifact(image, imageTarget)
            : undefined,
      windowMarkdown: isElectronRuntime(),
      streamingTextFlushIntervalMs: isElectronRuntime()
        ? desktopStreamingTextFlushIntervalMs
        : undefined,
      renderVisualization: part => createElement(CodexInlineVisualizationHost, part),
      theme,
      plantumlServerUrl,
    }),
    [
      chatTranslate,
      commonTranslate,
      i18n?.language,
      theme,
      fetchAttachmentBlob,
      plantumlServerUrl,
      imageTarget,
      inherited.renderMarkdownImage,
      inherited.resolveImageArtifact,
      inherited.readMarkdownImage,
      inherited.openMarkdownImage,
      inherited.resolveImageUrl,
    ]
  )
}
