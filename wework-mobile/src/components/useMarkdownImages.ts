import { useEffect, useMemo, useReducer } from 'react'
import type { Attachment } from '@/types/runtime'
import { createAsyncResource } from '../../../packages/chat-core/src/async-resource'
import type { CodexInlineVisualization } from '../../../packages/chat-core/src/codex-directives'
import { mimeTypeForFileName } from '../../../packages/chat-core/src/workspace-file-types'
import { resolveWorkspaceFilePath } from '../../../packages/chat-core/src/workspace-file-paths'
import { extractMarkdownImageOccurrences } from '../../../packages/collaboration/src/markdown/assistantMarkdownImages'
import {
  classifyMarkdownLink,
  getAuthenticatedAttachmentId,
  getMarkdownAttachmentId,
} from '../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import { useMobileFilePreview, type MobileFilePreviewActions } from './files/FilePreviewContext'

export function imageResource(
  key: string,
  acquire: MobileFilePreviewActions['acquireImage'] | undefined,
  source: string | Attachment = key
) {
  return createAsyncResource(
    key,
    async signal => {
      if (!acquire) throw new Error('当前页面没有可用的文件工作空间。')
      return acquire(source, signal)
    },
    { release: lease => lease.release() }
  )
}

function ownedImage(url: string) {
  if (getMarkdownAttachmentId(url) !== null) return getAuthenticatedAttachmentId(url) !== null
  const link = classifyMarkdownLink(url)
  return (
    link.kind === 'file' && !link.isDirectory && mimeTypeForFileName(link.path).startsWith('image/')
  )
}

type ImageResource = ReturnType<typeof imageResource>
type ImageRange = { start: number; end: number; alt: string; resource: ImageResource }
export type MarkdownSection = { content: string; images?: ImageRange[] }

// Keep the native parser in charge of inline formatting. Isolate standalone
// images so one completed download doesn't reparse the rest of the message.
export function useMarkdownSections(
  chunks: (string | CodexInlineVisualization)[],
  streaming: boolean,
  hasDefinitions: boolean,
  galleryPaths?: ReadonlySet<string>
) {
  const preview = useMobileFilePreview()
  const acquire = preview?.acquireImage
  const target = preview?.target
  return useMemo(() => {
    const resources = new Map<string, ImageResource>()
    const sections: (MarkdownSection | { visualization: CodexInlineVisualization; key: string })[] =
      []
    // Completing a stream splits standalone images into new rows before the preview.
    let visualizationIndex = 0
    for (const content of chunks) {
      if (typeof content !== 'string') {
        sections.push({ visualization: content, key: 'visualization-' + visualizationIndex++ })
        continue
      }
      if (streaming || !content.includes('![')) {
        sections.push({ content })
        continue
      }
      let cursor = 0
      let images: ImageRange[] = []
      const flush = (end: number) => {
        const text = content.slice(cursor, end)
        if (text.trim())
          sections.push({ content: text, images: images.length ? images : undefined })
        images = []
        cursor = end
      }
      for (const { url, alt, start, end, embedded } of extractMarkdownImageOccurrences(content)) {
        if (!ownedImage(url)) continue
        const standalone =
          !hasDefinitions &&
          !embedded &&
          (start === 0 || content[start - 1] === '\n') &&
          (end === content.length || content[end] === '\n' || content[end] === '\r')
        if (standalone) flush(start)
        if (standalone && galleryPaths?.size && target) {
          const link = classifyMarkdownLink(url)
          const path = link.kind === 'file' && resolveWorkspaceFilePath(target, link.path)
          if (path && galleryPaths.has(path)) {
            cursor = end
            continue
          }
        }
        let resource = resources.get(url)
        if (!resource) {
          resource = imageResource(url, acquire)
          resources.set(url, resource)
        }
        images.push({ start: start - cursor, end: end - cursor, alt, resource })
        if (standalone) flush(end)
      }
      flush(content.length)
    }
    return sections
  }, [chunks, streaming, hasDefinitions, acquire, target, galleryPaths])
}

export function useMarkdownImages({ content, images }: MarkdownSection) {
  const [, refresh] = useReducer(n => n + 1, 0)
  useEffect(() => {
    if (!images) return
    const unique = new Set(images.map(image => image.resource))
    const subscriptions = Array.from(unique, resource => resource.subscribe(refresh))
    return () => subscriptions.forEach(unsubscribe => unsubscribe())
  }, [images])

  if (!images) return { markdown: content, failures: [] }
  let cursor = 0
  const parts: string[] = []
  const failures = new Map<string, { error: unknown; retry: () => Promise<void> }>()
  for (const { start, end, resource, alt } of images) {
    const { data, status, error } = resource.getSnapshot()
    parts.push(content.slice(cursor, start))
    if (data) {
      const label = alt.replace(/[\\[\]]/g, '\\$&')
      parts.push(`![${label}](<${data.document.uri}>)`)
    } else if (status === 'error') {
      failures.set(resource.key, { error, retry: resource.reload })
      parts.push('图片加载失败')
    } else {
      parts.push('图片加载中…')
    }
    cursor = end
  }
  parts.push(content.slice(cursor))
  return { markdown: parts.join(''), failures: [...failures.values()] }
}
