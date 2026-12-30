import type { RuntimePaneQueuedMessage, WorkbenchMessage } from '@/types/workbench'

export interface ExternalProjectDirectory {
  projects: ReadonlyArray<{ id: string; name: string; project_store: 'backend' | 'local' }>
  loading: boolean
  error: boolean
  refresh(): void
}

export interface ExternalApproval {
  project: { id: string; name: string }
  service: { id: string; name: string }
  text: string
}

const encoder = new TextEncoder()
export function validateExternalText(text: string) {
  if (text.length > 16384 || encoder.encode(text).length > 16384) return 'too_long'
  return text.trim() ? 'valid' : 'empty'
}

// Keep names on a single line. Only the owner-approved object can occupy the grant line.
const label = (value: string) => JSON.stringify(value).replace(/[\\`*_[\]<>]/g, '\\$&')

export function attachExternalApproval(body: string, approval: ExternalApproval, title: string) {
  const { project, service, text } = approval
  const target = {
    kind: 'external',
    projectId: project.id,
    agentId: service.id,
    approvedText: text,
  }
  return (
    body +
    '\n\n**' +
    title +
    '** · ' +
    label(project.name) +
    ' / ' +
    label(service.name) +
    '\n' +
    JSON.stringify(target)
  )
}

export function readApprovalAttachment(content: string) {
  if (!content.endsWith('}')) return
  const grant = content.lastIndexOf('\n{"kind":"external","projectId":')
  if (grant < 0) return
  const header = content.lastIndexOf('\n\n**', grant)
  if (header < 0 || content.indexOf('\n', header + 2) !== grant) return
  const caption = content.slice(header + 4, grant)
  if (!caption.includes('** · "') || !caption.includes('" / "')) return
  try {
    const value = JSON.parse(content.slice(grant + 1))
    if (
      typeof value.projectId !== 'string' ||
      typeof value.agentId !== 'string' ||
      typeof value.approvedText !== 'string' ||
      Object.keys(value).length !== 4
    )
      return
    // Quote all lines, including Markdown and code fences, as literal outgoing text.
    const literal = value.approvedText
      .replace(/[\\`*_[\]<>#~|!+.-]/g, '\\$&')
      .replace(/\n/g, '  \n> ')
    return {
      draft: content.slice(0, header),
      queueSummary:
        caption.replace('** · ', ' · ') +
        ' · ' +
        value.approvedText +
        '\n' +
        content.slice(0, header),
      summary: content.slice(0, grant) + '\n\n> ' + literal,
    }
  } catch {
    return
  }
}

const queued = new WeakMap<RuntimePaneQueuedMessage, RuntimePaneQueuedMessage>()
function queuePresentation(message: RuntimePaneQueuedMessage) {
  const cached = queued.get(message)
  if (cached) return cached
  const attachment = readApprovalAttachment(message.content)
  const row = attachment ? { ...message, content: attachment.queueSummary } : message
  queued.set(message, row)
  return row
}

const displayed = new WeakMap<WorkbenchMessage, WorkbenchMessage>()

export function externalApprovalPresentation<T extends WorkbenchMessage>(message: T): T {
  const cached = displayed.get(message)
  if (cached) return cached as T
  const attachment = readApprovalAttachment(message.content)
  const result = attachment ? { ...message, content: attachment.summary } : message
  displayed.set(message, result)
  return result
}

/** Queue rows display the approved text, but only a new owner turn may carry the grant. */
export function approvalQueueView(queue: RuntimePaneQueuedMessage[]) {
  const byId = new Map<string, RuntimePaneQueuedMessage>()
  const messages = queue.map(message => {
    const row = queuePresentation(message)
    if (row === message) byId.set(message.id, message)
    return row
  })
  return {
    messages,
    canExpedite: (id: string) => byId.has(id),
    guidance: (id: string) => byId.get(id),
  }
}
