const CODEX_REQUEST_MARKER_PATTERN = /^## My request for Codex:\s*$/im

export interface RuntimeUserMessageParts {
  prefix: string
  request: string
}

export function splitRuntimeUserMessage(content: string): RuntimeUserMessageParts | null {
  const requestMarker = content.match(CODEX_REQUEST_MARKER_PATTERN)
  if (requestMarker?.index === undefined) return null

  return {
    prefix: content.slice(0, requestMarker.index),
    request: content.slice(requestMarker.index + requestMarker[0].length).trim(),
  }
}

export function visibleRuntimeUserMessage(content: string): string {
  const parts = splitRuntimeUserMessage(content)
  return parts?.request ?? content.trim()
}

export function attachmentFallbackMessage(
  attachments?: readonly { filename: string }[]
): string {
  const filenames = (attachments ?? [])
    .map(attachment => attachment.filename.trim())
    .filter(Boolean)
  return filenames.length > 0
    ? `Attached files:\n${filenames.map(name => `- ${name}`).join('\n')}`
    : 'Attached file'
}

export function isAttachmentFallbackMessage(
  content: string,
  attachments?: readonly { filename: string }[]
): boolean {
  const trimmed = content.trim()
  if (!trimmed || !attachments?.length) return false
  return trimmed === attachmentFallbackMessage(attachments) || trimmed === 'Attached file'
}
