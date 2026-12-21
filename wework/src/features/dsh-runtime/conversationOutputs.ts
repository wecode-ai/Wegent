import {
  classifyMarkdownLink,
  extractMarkdownLinks,
  localMarkdownImagePath,
} from '@/components/chat/assistantMarkdownLinks'
import { basename, getAssistantReferences } from '@/components/chat/codexReferences'
import type {
  ConversationOutput,
  ConversationOutputsSnapshot,
  ConversationOutputSource,
  ConversationSummaryResource,
} from './conversationHostServices'
import type { WorkbenchMessage } from '@/types/workbench'
import {
  extractAssistantFileCitations,
  extractMarkdownImages,
} from '@wegent/collaboration/markdown'
import { mimeTypeForFileName } from '@wegent/chat-core/workspace-file-types'
import {
  getGeneratedImagePathAliases,
  getGeneratedImages,
} from '@wegent/chat-core/generated-images'
import { normalizeAbsoluteWorkspacePath } from '@wegent/chat-core/workspace-file-contract'

const EMPTY_OUTPUTS: ConversationOutputsSnapshot = { outputs: [], sources: [] }

export function buildConversationOutputs(
  messages: readonly WorkbenchMessage[]
): ConversationOutputsSnapshot {
  return projectOutputs(messages, false)
}

export function buildSummaryOutputs(
  messages: readonly WorkbenchMessage[]
): ConversationOutputsSnapshot {
  return projectOutputs(messages, true)
}

function projectOutputs(
  messages: readonly WorkbenchMessage[],
  includeSpreadsheetLinks: boolean
): ConversationOutputsSnapshot {
  const outputs = new Map<string, ConversationOutput>()
  const sources = new Map<string, ConversationOutputSource>()
  const imageAliases = new Map<string, string>()

  for (const message of messages) {
    if (message.role === 'user') {
      for (const attachment of message.attachments ?? []) {
        const resource = attachment.local_path
          ? ({ kind: 'file', path: attachment.local_path } as const)
          : undefined
        addLatest(sources, resource ? resourceKey(resource) : `attachment:${attachment.id}`, {
          id: `attachment:${attachment.id}`,
          kind: 'attachment',
          resource,
          title: attachment.filename,
        })
      }
      continue
    }
    if (message.role !== 'assistant') continue

    const citations = extractAssistantFileCitations(message.content)
    const sourcePaths = new Set(
      citations.filter(item => item.purpose === 'source').map(item => item.path)
    )
    const outputPaths = new Set(
      citations.filter(item => item.purpose === 'output').map(item => item.path)
    )
    for (const citation of citations) {
      if (citation.purpose !== 'source') continue
      const resource = { kind: 'file', path: citation.path } as const
      addLatest(sources, resourceKey(resource), {
        id: `file:${citation.path}`,
        kind: 'file',
        resource,
        title: basename(citation.path),
      })
    }

    const links = extractMarkdownLinks(message.content)
    // Only promote explicit links in the panel, never intermediate files from fileChanges.
    const spreadsheets: { path: string; title: string }[] = []
    if (includeSpreadsheetLinks) {
      const sourceIdentities = new Set([...sourcePaths].map(pathIdentity))
      const outputIdentities = new Set([...outputPaths].map(pathIdentity))
      // Links shown as code examples are not deliverables.
      for (const link of extractMarkdownLinks(stripMarkdownCode(message.content))) {
        const target = classifyMarkdownLink(link.href)
        if (target.kind !== 'file' || target.isDirectory) continue
        if (!/\.(xlsx|csv)$/i.test(target.path)) continue
        const identity = pathIdentity(target.path)
        // Explicit output citations are projected below; explicit sources stay sources.
        if (outputIdentities.has(identity) || sourceIdentities.has(identity)) continue
        spreadsheets.push({ path: target.path, title: link.title })
      }
    }

    const references = getAssistantReferences(
      message.references,
      message.content,
      message.fileChanges,
      citations
    )
    for (const reference of [...spreadsheets, ...references]) {
      if (sourcePaths.has(reference.path) && !outputPaths.has(reference.path)) continue
      const resource = { kind: 'file', path: reference.path } as const
      addLatest(outputs, resourceKey(resource), {
        id: `file:${reference.path}`,
        kind: /\.html?$/i.test(reference.path) ? 'website' : 'file',
        resource,
        title: reference.title?.trim() || basename(reference.path),
      })
    }

    for (const link of links) {
      const target = classifyMarkdownLink(link.href)
      if (target.kind === 'file' && /\.html?$/i.test(target.path)) {
        const resource = { kind: 'file', path: target.path } as const
        addLatest(outputs, resourceKey(resource), {
          id: `website:${target.path}`,
          kind: 'website',
          resource,
          title: link.title || basename(target.path),
        })
      } else if (target.kind === 'external') {
        const resource = { kind: 'url', url: link.href } as const
        addLatest(sources, resourceKey(resource), {
          id: `website:${link.href}`,
          kind: 'website',
          resource,
          title: link.title || hostname(link.href),
        })
      }
    }

    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool') continue
      if (block.toolName === 'image_generation') {
        addGeneratedImage(outputs, imageAliases, block)
      }
      if (block.toolName === 'web_search') {
        const url = webSearchUrl(block.toolInput)
        if (!url) continue
        const resource = { kind: 'url', url } as const
        addLatest(sources, resourceKey(resource), {
          id: `website:${url}`,
          kind: 'website',
          resource,
          title: hostname(url),
        })
      }
    }

    for (const image of extractMarkdownImages(message.content)) {
      const localPath = localMarkdownImagePath(image.url)
      if (!localPath || !mimeTypeForFileName(localPath).startsWith('image/')) continue
      let path: string
      try {
        path = normalizeAbsoluteWorkspacePath(localPath, 'Image output path must be absolute')
      } catch {
        continue
      }
      if (
        (sourcePaths.has(localPath) || sourcePaths.has(path)) &&
        !outputPaths.has(localPath) &&
        !outputPaths.has(path)
      )
        continue
      const primary = imageAliases.get(imagePathKey(path))
      if (primary) path = primary
      const resource = { kind: 'file', path } as const
      const key = resourceKey(resource)
      const existing = outputs.get(key)
      if (primary && existing?.kind === 'image') {
        if (existing.title === 'Generated image' && image.title?.trim()) {
          outputs.set(key, { ...existing, title: image.title })
        }
        continue
      }
      addLatest(outputs, key, {
        id: `image:${path}`,
        kind: 'image',
        resource,
        title: image.title?.trim() || image.alt.trim() || basename(path),
      })
    }

    for (const citation of message.memoryCitations ?? []) {
      for (const entry of citation.entries ?? []) {
        if (!entry.path?.trim()) continue
        const resource = { kind: 'file', path: entry.path } as const
        addLatest(sources, resourceKey(resource), {
          id: `memory:${entry.path}`,
          kind: 'memory',
          resource,
          title: basename(entry.path),
        })
      }
    }
  }

  if (outputs.size === 0 && sources.size === 0) return EMPTY_OUTPUTS
  return {
    outputs: [...outputs.values()].reverse(),
    sources: [...sources.values()].reverse(),
  }
}

function addGeneratedImage(
  outputs: Map<string, ConversationOutput>,
  aliases: Map<string, string>,
  block: NonNullable<WorkbenchMessage['blocks']>[number]
): void {
  const image = getGeneratedImages([block], 'Generated image')[0]
  const paths = image ? getGeneratedImagePathAliases(image) : []
  const path = paths[0]
  if (!image || !path) return
  for (const alias of paths) {
    aliases.set(imagePathKey(alias), path)
    if (alias !== path) outputs.delete(resourceKey({ kind: 'file', path: alias }))
  }
  const resource = { kind: 'file', path } as const
  addLatest(outputs, resourceKey(resource), {
    id: `image:${block.id}`,
    kind: 'image',
    resource,
    title: image.alt,
  })
}

function imagePathKey(path: string): string {
  return /^(?:[a-z]:\/|\/\/)/i.test(path) ? path.toLowerCase() : path
}

// Windows citations and Markdown links may spell the same file with different separators.
function pathIdentity(path: string): string {
  return imagePathKey(path.replace(/\\/g, '/'))
}

const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

// Removes fenced blocks and inline code spans so only rendered prose links remain.
function stripMarkdownCode(content: string): string {
  let prose = ''
  let fence: string | null = null
  for (const line of content.match(/.*(?:\n|$)/g) ?? []) {
    const text = line.replace(/\r?\n$/, '')
    if (fence) {
      const closing = text.match(FENCE_CLOSE_PATTERN)?.[1]
      if (closing?.startsWith(fence[0]!) && closing.length >= fence.length) fence = null
      prose += '\n'
      continue
    }
    const opening = text.match(FENCE_OPEN_PATTERN)?.[1]
    if (opening) {
      fence = opening
      prose += '\n'
      continue
    }
    prose += line
  }
  return prose.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
}

function webSearchUrl(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null
  for (const key of ['url', 'query']) {
    const value = input[key]
    if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) return value.trim()
  }
  return null
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname || url
  } catch {
    return url
  }
}

function resourceKey(resource: ConversationSummaryResource): string {
  return resource.kind === 'file'
    ? `file:${resource.path.replace(/\\/g, '/')}`
    : `url:${resource.url}`
}

function addLatest<T>(items: Map<string, T>, key: string, item: T): void {
  items.delete(key)
  items.set(key, item)
}
