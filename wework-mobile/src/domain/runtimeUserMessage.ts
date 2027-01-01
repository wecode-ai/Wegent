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

type AttachmentNames = readonly { filename: string }[]
const attachmentListPrefix = 'Attached files:\n'
const fallbackByAttachments = new WeakMap<AttachmentNames, string>()

export function attachmentFallbackMessage(attachments?: AttachmentNames): string {
  const filenames = (attachments ?? [])
    .map(attachment => attachment.filename.trim())
    .filter(Boolean)
  return filenames.length > 0
    ? attachmentListPrefix + filenames.map(name => `- ${name}`).join('\n')
    : 'Attached file'
}

export function isAttachmentFallbackMessage(
  content: string,
  attachments?: AttachmentNames
): boolean {
  if (!attachments?.length) return false
  const trimmed = content.trim()
  if (trimmed === 'Attached file') return true
  if (!trimmed.startsWith(attachmentListPrefix)) return false
  let expected = fallbackByAttachments.get(attachments)
  if (expected === undefined) {
    expected = attachmentFallbackMessage(attachments)
    fallbackByAttachments.set(attachments, expected)
  }
  return trimmed === expected
}
