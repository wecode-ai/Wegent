import type {
  ProjectChatClient,
  ProjectChatMessage,
  ProjectChatMention,
} from '@wegent/chat-core/project-chat'
import { withRequestDeadline } from '@wegent/chat-core/request-cache'

type Agent = { id: string; name: string }

/** Look up only names at a mention boundary, including names containing spaces. */
export function indexCommentAgents(agents: Agent[]) {
  const names = new Map<string, number[]>()
  let longest = 0
  const targets = agents.map(({ id, name }, index) => {
    const entries = names.get(name)
    if (entries) entries.push(index)
    else names.set(name, [index])
    longest = Math.max(longest, name.length)
    return { type: 'agent' as const, id, label: name }
  })
  return (text: string) => {
    const hits = new Set<number>()
    for (const match of text.matchAll(/(?:^|\s)@/g)) {
      const start = match.index + match[0].length
      const limit = Math.min(text.length, start + longest)
      for (let end = start + 1; end <= limit; end++) {
        if (end < text.length && !/[\s，。！？,!?]/.test(text[end])) continue
        names.get(text.slice(start, end))?.forEach(index => hits.add(index))
      }
    }
    return [...hits].sort((a, b) => a - b).map(index => targets[index])
  }
}

export function commentAgentMentions(text: string, agents: Agent[]) {
  return /(?:^|\s)@\S/.test(text) ? indexCommentAgents(agents)(text) : []
}

export function isCommentOnly(message: ProjectChatMessage) {
  return message.metadata?.execution_dispatch === 'comment_only'
}

export function projectReplyTarget(root: ProjectChatMessage, latest?: ProjectChatMessage) {
  const last = latest?.sender.type === 'agent' ? latest : root
  const external = last.metadata.externalInvocation === true && last.metadata.a2a ? last : undefined
  return { rootMessageId: external?.messageId ?? root.messageId, externalAgent: external?.sender }
}

type CommentRefresh<Task> = {
  projectId: string | number
  taskId: string
  getTask?: (taskId: string, signal: AbortSignal) => Promise<Task>
  onTaskUpdated?: (task: Task) => void
}

type PendingRefresh = { next?: () => void }
const commentRefreshes = new WeakMap<object, Map<string, PendingRefresh>>()

/** A save supersedes any older detail read. Keep one follow-up per Issue and API. */
export async function refreshTaskAfterComment<Task>(input: CommentRefresh<Task>): Promise<void> {
  const { projectId, taskId, getTask, onTaskUpdated } = input
  if (!getTask || !onTaskUpdated) return
  let requests = commentRefreshes.get(getTask)
  if (!requests) {
    requests = new Map()
    commentRefreshes.set(getTask, requests)
  }
  const key = JSON.stringify([projectId, taskId])
  const pending = requests.get(key)
  if (pending) {
    pending.next = () => void refreshTaskAfterComment(input)
    return
  }
  const request: PendingRefresh = {}
  requests.set(key, request)
  try {
    const updated = await withRequestDeadline(signal => getTask(taskId, signal))
    if (!request.next) onTaskUpdated(updated)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return
    console.warn('[collaboration] Failed to refresh Issue after saving comment', {
      projectId,
      issueId: taskId,
      error,
    })
  } finally {
    requests.delete(key)
    request.next?.()
  }
}

/** Saving is final even when starting or continuing the server-owned run fails. */
export async function sendProjectComment(input: {
  client: Pick<ProjectChatClient, 'send' | 'executeTaskComment'>
  projectId: string
  taskId: string
  clientMessageId: string
  persistedMessageId?: string
  sendFailedText: string
  text: string
  mentions?: ProjectChatMention[]
  replyToMessageId?: string
  externalAgentId?: string
  attachmentIds: number[]
  humanRequestId?: string
  requestRunnerSelection?: (request: unknown) => Promise<unknown>
  onPersisted(message: ProjectChatMessage): void
  onMessages(messages: ProjectChatMessage[]): void
  canExecute?(): boolean
}) {
  const { client, projectId, taskId, replyToMessageId, mentions = [] } = input
  let triggerMessageId = input.persistedMessageId
  if (!triggerMessageId) {
    const message = await client.send({
      projectId,
      taskId,
      clientMessageId: input.clientMessageId,
      text: input.text,
      mentions: replyToMessageId
        ? mentions.filter(
            mention =>
              mention.type === 'user' ||
              (mention.type === 'agent' && mention.id === input.externalAgentId)
          )
        : mentions,
      replyToMessageId: replyToMessageId ?? null,
      model: null,
    })
    if (!message.messageId) throw new Error(input.sendFailedText)
    triggerMessageId = message.messageId
    input.onPersisted(message)
    input.onMessages([message])
    if (isCommentOnly(message)) return
  }
  if (input.canExecute?.() === false) return
  if (!client.executeTaskComment) throw new Error('Comment execution is unavailable')
  const execution = {
    ...(input.humanRequestId ? { humanRequestId: input.humanRequestId } : {}),
    projectId,
    taskId,
    triggerMessageId,
    attachmentIds: input.attachmentIds,
  }
  input.onMessages(
    await (input.requestRunnerSelection
      ? client.executeTaskComment(execution, input.requestRunnerSelection)
      : client.executeTaskComment(execution))
  )
}
