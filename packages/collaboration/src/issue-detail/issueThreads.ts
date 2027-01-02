import type { ProjectChatMessage } from '@wegent/chat-core'
import { publicExecutionReplyText } from './activityDisplayBody'

export interface IssueCommentActivity<T> {
  kind: 'comment'
  at: string
  index: number
  card: IssueActivityThreadModel<T>
}

export interface IssueActivityThreadModel<T> {
  root: T
  replies: T[]
  displayReplies?: T[]
  quote?: { targetId: string; author: string; text: string }
  discussionAt?: string
  executions?: IssueCommentActivity<T>[]
  replyContext?: IssueActivityThreadModel<T>
}

/** The dispatch supplies navigation. Its status cannot settle a different native turn. */
export function turnStatus(message: ProjectChatMessage): ProjectChatMessage['status'] | undefined {
  if (message.sender.type !== 'agent' || message.metadata.collaboration_turn_start !== true) return
  const status = message.metadata.collaboration_turn_status
  if (status === 'running') return 'streaming'
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return status
}

/** Keep discussions in place while execution cards follow their own lifecycle. */
export function groupIssueTimelineThreads(
  messages: ProjectChatMessage[]
): IssueActivityThreadModel<ProjectChatMessage>[] {
  const publishedResults = new Set<string>()
  const startExecutions = new Map<string, ProjectChatMessage>()
  const firstStartByActivity = new Map<string, ProjectChatMessage>()
  const byId = new Map(messages.map(message => [message.messageId, message]))
  for (const message of messages) {
    const activityId = message.metadata.collaboration_execution_activity_id
    if (typeof activityId !== 'string') continue
    const activity = byId.get(activityId)
    const address = message.runtimeAddress
    if (
      !activity ||
      activity === message ||
      activity.projectId !== message.projectId ||
      !message.taskId ||
      activity.taskId !== message.taskId ||
      activity.sender.type !== 'agent' ||
      message.sender.type !== 'agent' ||
      activity.sender.id !== message.sender.id ||
      (message.traceRef && message.traceRef !== activity.traceRef) ||
      (address &&
        (address.deviceId !== activity.runtimeAddress?.deviceId ||
          address.taskId !== activity.runtimeAddress?.taskId))
    )
      continue
    if (message.metadata.collaboration_turn_start === true) {
      // Route replies to the original discussion, but link each attested turn independently.
      if (turnStatus(message)) startExecutions.set(message.messageId, activity)
      const first = firstStartByActivity.get(activityId)
      if (!first || message.sequenceNumber < first.sequenceNumber) {
        firstStartByActivity.set(activityId, message)
      }
      continue
    }
    if (
      message.metadata.collaboration_turn_output === true ||
      message.content === (publicExecutionReplyText(activity) ?? activity.content)
    ) {
      publishedResults.add(activityId)
    }
  }
  const movedActivities = new Map<string, string>()
  for (const [activityId, start] of firstStartByActivity) {
    const activity = byId.get(activityId)
    if (activity) {
      movedActivities.set(activityId, start.messageId)
      startExecutions.set(start.messageId, activity)
    }
  }
  const timeline = messages
    .filter(
      message =>
        !movedActivities.has(message.messageId) &&
        (message.type !== 'agent_status' || message.metadata.collaboration_guidance !== true)
    )
    .map(message => {
      const execution = startExecutions.get(message.messageId)
      const status = turnStatus(message)
      if (execution) {
        const address = execution.runtimeAddress
        const sourceTraceState =
          execution.traceState === 'available' && (!address?.deviceId || !address.taskId)
            ? 'history-unavailable'
            : execution.traceState
        const traceState =
          message.traceState === 'restricted'
            ? message.traceState
            : (sourceTraceState ?? message.traceState)
        return {
          ...message,
          // Preserve the discussion anchor and its reply target. Only the
          // linked execution can supply a task navigation ID.
          content: '',
          traceRef: execution.traceRef,
          traceState,
          runtimeAddress:
            traceState === 'restricted' || traceState === 'history-unavailable' ? null : address,
          status: status ?? execution.status,
          metadata: {
            ...message.metadata,
            execution_id: status ? undefined : execution.metadata.execution_id,
            dispatch_role: execution.metadata.dispatch_role,
            activity_type: execution.metadata.activity_type,
            run_status: status ?? execution.metadata.run_status,
            workflow_task_title: execution.metadata.workflow_task_title,
          },
        }
      }
      const root = movedActivities.get(message.rootMessageId ?? '')
      const parent = movedActivities.get(message.replyToMessageId ?? '')
      // A successful comment write says nothing about the corresponding task.
      // The execution and the anchor can arrive on different pages or sockets.
      if (message.sender.type === 'agent' && message.metadata.collaboration_turn_start === true) {
        return {
          ...message,
          content: '',
          status: status ?? ('pending' as const),
          metadata: { ...message.metadata, run_status: status ?? 'unknown' },
          rootMessageId: root ?? message.rootMessageId,
          replyToMessageId: parent ?? message.replyToMessageId,
        }
      }
      const publicReply = publicExecutionReplyText(message)
      const mirrored = publishedResults.has(message.messageId)
      if (!root && !parent && !mirrored) return message
      return {
        ...message,
        content: mirrored ? '' : message.content,
        metadata:
          mirrored && publicReply !== undefined
            ? { ...message.metadata, public_execution_reply: '' }
            : message.metadata,
        rootMessageId: root ?? message.rootMessageId,
        replyToMessageId: parent ?? message.replyToMessageId,
      }
    })
  return groupIssueActivityThreads(timeline).flatMap(thread => {
    if (thread.root.sender.type !== 'user') return [thread]
    const discussion = {
      root: thread.root,
      replies: thread.replies,
      displayReplies: [] as ProjectChatMessage[],
    }
    const cards: IssueActivityThreadModel<ProjectChatMessage>[] = [discussion]
    const parents = new Map<string, IssueActivityThreadModel<ProjectChatMessage>>([
      [thread.root.messageId, discussion],
    ])
    for (const message of thread.replies) {
      const parent = parents.get(message.replyToMessageId ?? '') ?? discussion
      if (
        message.sender.type === 'agent' &&
        message.metadata.execution_dispatch !== 'comment_only' &&
        parent === discussion
      ) {
        const execution = {
          root: message,
          replies: [] as ProjectChatMessage[],
        }
        cards.push(execution)
        parents.set(message.messageId, execution)
      } else {
        if (parent === discussion) discussion.displayReplies.push(message)
        else parent.replies.push(message)
        parents.set(message.messageId, parent)
      }
    }
    return cards
  })
}

/** Resolve roots before replies so snapshot/event arrival order cannot split a thread. */
export function groupIssueActivityThreads<
  T extends {
    messageId: string
    rootMessageId?: string | null
    sequenceNumber: number
  },
>(messages: T[]): IssueActivityThreadModel<T>[] {
  const ordered = [...messages].sort((a, b) => a.sequenceNumber - b.sequenceNumber)
  const roots = new Map<string, IssueActivityThreadModel<T>>()
  for (const message of ordered) {
    if (!message.rootMessageId || message.rootMessageId === message.messageId) {
      roots.set(message.messageId, { root: message, replies: [] })
    }
  }
  for (const message of ordered) {
    if (!message.rootMessageId || message.rootMessageId === message.messageId) continue
    const thread = roots.get(message.rootMessageId)
    if (thread) thread.replies.push(message)
    else roots.set(message.rootMessageId, { root: message, replies: [] })
  }
  return [...roots.values()].sort((a, b) => a.root.sequenceNumber - b.root.sequenceNumber)
}
