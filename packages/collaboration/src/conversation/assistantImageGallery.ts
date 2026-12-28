import {
  getGeneratedImagePathAliases,
  getGeneratedImages,
  type GeneratedImageArtifact,
} from '@wegent/chat-core/generated-images'
import {
  isAbsoluteWorkspacePath,
  normalizeAbsoluteWorkspacePath,
} from '@wegent/chat-core/workspace-file-contract'
import { localMarkdownImagePath } from '../markdown/assistantMarkdownLinks'
import { extractMarkdownImageOccurrences } from '../markdown/assistantMarkdownImages'

export interface MarkdownImageArtifactRequest {
  src: string
  alt?: string
  title?: string
}

export interface ProjectAssistantImageGalleryOptions {
  blocks: Parameters<typeof getGeneratedImages>[0]
  contents: readonly string[]
  fallbackAlt: string
  resolveImageArtifact?: (
    image: MarkdownImageArtifactRequest
  ) => GeneratedImageArtifact | null | undefined
}

function pathIdentity(path: string): string {
  const normalized = normalizeAbsoluteWorkspacePath(path, 'Image path must be absolute')
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized
}

function imageIdentity(image: GeneratedImageArtifact): string | null {
  const source = image.workspaceFile
  try {
    if (source?.device_id) {
      const path = isAbsoluteWorkspacePath(source.path)
        ? source.path
        : `${source.workspace_path}/${source.path}`
      return JSON.stringify(['workspace', source.device_id, pathIdentity(path)])
    }
    const path = image.src && localMarkdownImagePath(image.src)
    return path ? JSON.stringify(['local', pathIdentity(path)]) : null
  } catch {
    return null
  }
}

export function prepareToolImageGallery(
  blocks: ProjectAssistantImageGalleryOptions['blocks'],
  fallbackAlt: string
) {
  const identities = new Set<string>()
  const images = collectToolImages(blocks, fallbackAlt, identities)
  return { images, identities }
}

export function collectToolImages(
  blocks: ProjectAssistantImageGalleryOptions['blocks'],
  fallbackAlt: string,
  identities: { has(key: string): boolean; add(key: string): void }
) {
  const images: GeneratedImageArtifact[] = []
  for (const image of getGeneratedImages(blocks, fallbackAlt)) {
    const identity = imageIdentity(image) ?? `native:${image.id}`
    const known = identities.has(identity)
    identities.add(identity)
    for (const alias of getGeneratedImagePathAliases(image)) {
      identities.add(
        JSON.stringify(['workspace', image.workspaceFile!.device_id, pathIdentity(alias)])
      )
    }
    if (known) continue
    images.push(image)
  }
  return images
}

/** Project owned local images once while preserving all other Markdown verbatim. */
export function projectAssistantImageGallery({
  blocks,
  fallbackAlt,
  ...markdown
}: ProjectAssistantImageGalleryOptions) {
  return projectAssistantMarkdownImages(prepareToolImageGallery(blocks, fallbackAlt), markdown)
}

export function projectAssistantMarkdownImages(
  toolGallery: ReturnType<typeof prepareToolImageGallery>,
  { contents, resolveImageArtifact }: Pick<
    ProjectAssistantImageGalleryOptions,
    'contents' | 'resolveImageArtifact'
  >
): {
  images: GeneratedImageArtifact[]
  contentBySource: Map<string, string>
} {
  const mayResolveImages = Boolean(resolveImageArtifact && contents.length)
  const images = mayResolveImages ? [...toolGallery.images] : toolGallery.images
  const identities = mayResolveImages ? new Set(toolGallery.identities) : toolGallery.identities
  const contentBySource = new Map<string, string>()
  for (const content of contents) {
    if (contentBySource.has(content)) continue
    const retained: string[] = []
    let cursor = 0
    for (const image of resolveImageArtifact ? extractMarkdownImageOccurrences(content) : []) {
      if (image.embedded || !localMarkdownImagePath(image.url)) continue
      let artifact: GeneratedImageArtifact | null | undefined
      try {
        artifact = resolveImageArtifact?.({ src: image.url, alt: image.alt, title: image.title })
      } catch {
        continue
      }
      const identity = artifact && imageIdentity(artifact)
      if (!artifact || !identity) continue
      if (!identities.has(identity)) {
        identities.add(identity)
        images.push(artifact)
      }
      retained.push(content.slice(cursor, image.start))
      cursor = image.end
    }
    contentBySource.set(
      content,
      retained.length ? retained.join('') + content.slice(cursor) : content
    )
  }
  return { images, contentBySource }
}
