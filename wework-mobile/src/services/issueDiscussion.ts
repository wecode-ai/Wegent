import {
  createAsyncResource,
  type AsyncResourceSnapshot,
} from '../../../packages/chat-core/src/async-resource'
import type { ProjectChatMessage } from '../../../packages/chat-core/src/project-chat'
import { createRunnerSelectionSource } from '../../../packages/collaboration/src/agent-form/runnerSelectionSource'
import {
  commentAgentMentions,
  refreshTaskAfterComment,
  sendProjectComment,
} from '../../../packages/collaboration/src/execution/projectComment'
import { issueCommentSubmission } from '../../../packages/collaboration/src/issue-detail/issueCommentMentions'
import { createIssueProjectChatSource } from '../../../packages/collaboration/src/issue-detail/issueProjectChatSource'
import type { Collaboration, Issue, IssueTarget } from './collaboration'
import { mobileAbortError } from './mobileAbort'
import type { RuntimeApi } from './runtimeApi'

export type LiveDiscussion = Pick<
  ReturnType<typeof createIssueProjectChatSource>,
  'subscribe' | 'streamingBody'
>
type Snapshot = AsyncResourceSnapshot<ProjectChatMessage[]> & {
  currentUserId?: string
  live?: LiveDiscussion
}
type SendOptions = {
  commentOnly?: boolean
  externalAgent?: { id: string; name: string }
  onPersisted?: () => void
  onIssueUpdated?: (issue: Issue) => void
}
type DetailRead = {
  controller: AbortController
  paused: boolean
  apply?: () => void
}

async function projectComment(
  service: Collaboration,
  projectId: string,
  body: string,
  replyTo: string | undefined,
  options: SendOptions
) {
  const { body: text, mentions } = issueCommentSubmission(body)
  const users = mentions.filter(mention => mention.type === 'user')
  if (options.commentOnly || (replyTo && !options.externalAgent)) return { text, mentions: users }
  let agents = mentions.filter(mention => mention.type === 'agent')
  if (!agents.length && /(?:^|\s)@\S/.test(body))
    agents = options.externalAgent
      ? commentAgentMentions(text, [options.externalAgent])
      : await service.projectAgentMentions(projectId, text)
  return { text, mentions: [...agents, ...users] }
}

export function createIssueDiscussion(
  service: Collaboration,
  api: RuntimeApi,
  target: IssueTarget
) {
  const projectId = target.project?.id || target.projectId
  if (!projectId || target.project?.project_store === 'local') {
    const resource = createAsyncResource(target.id, signal => service.comments(target, signal))
    return {
      ...resource,
      getSnapshot: (): Snapshot => resource.getSnapshot(),
      async send(body: string, clientId: string, replyTo?: string, options: SendOptions = {}) {
        await service.comment(target, body, clientId, replyTo)
        options.onPersisted?.()
        void resource.reload()
      },
    }
  }
  const issueId = target.id
  const runners = createRunnerSelectionSource('issue')
  const listeners = new Set<() => void>()
  let active = true
  let visibilityRevision = 0
  let source: ReturnType<typeof createIssueProjectChatSource> | undefined
  let detailRead: DetailRead | undefined
  let release: (() => void) | undefined
  let snapshot: Snapshot = { status: 'loading', settled: false, data: undefined, error: null }
  function publish(next: Snapshot) {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  function syncDiscussion() {
    if (!source) return
    const state = source.getSnapshot()
    // Keep the room and index live while covered, but never defer access loss.
    if (!active && state.ready && state.visibilityRevision === visibilityRevision) return
    visibilityRevision = state.visibilityRevision
    const data = state.ready ? state.discussion() : undefined
    const status = state.error ? 'error' : state.loading ? 'loading' : 'ready'
    if (
      snapshot.data === data &&
      snapshot.currentUserId === state.currentUserId &&
      snapshot.status === status &&
      snapshot.error === state.error
    )
      return
    publish({
      data,
      currentUserId: state.currentUserId,
      status,
      settled: state.ready,
      error: state.error,
      live: source,
    })
  }
  function start() {
    try {
      source = createIssueProjectChatSource(api.projectChat(), projectId!, issueId, () => true)
      release = source.subscribe(syncDiscussion)
      syncDiscussion()
    } catch (error) {
      publish({ status: 'error', settled: true, data: undefined, error })
    }
  }
  function refreshDetail(current: () => boolean, update: (issue: Issue) => void) {
    const read: DetailRead = { controller: new AbortController(), paused: false }
    const { signal } = read.controller
    detailRead = read
    void refreshTaskAfterComment({
      projectId: projectId!,
      taskId: issueId,
      getTask: () => service.detail(target, signal),
      onTaskUpdated: issue => {
        if (signal.aborted) return
        const apply = () => {
          if (current()) update(issue)
        }
        if (read.paused) read.apply = apply
        else apply()
      },
    }).finally(() => {
      if (detailRead === read) detailRead = undefined
    })
  }
  return {
    runners,
    getSnapshot: () => snapshot,
    setActive(visible: boolean) {
      if (active === visible) return
      active = visible
      if (visible) syncDiscussion()
    },
    subscribe(notify: () => void) {
      listeners.add(notify)
      if (listeners.size === 1) start()
      return () => {
        listeners.delete(notify)
        if (!listeners.size) {
          detailRead?.controller.abort()
          detailRead = undefined
          release?.()
          release = undefined
          source = undefined
        }
      }
    },
    reload() {
      if (source) source.refresh()
      else if (listeners.size) start()
    },
    async send(body: string, clientId: string, replyTo?: string, options: SendOptions = {}) {
      const feed = source
      const epoch = feed?.captureSendReceipt()
      if (!feed || epoch == null) throw new Error('请先连接项目讨论')
      // Only a saved top-level comment supersedes the previous refresh.
      const previous = replyTo ? undefined : detailRead
      if (previous) previous.paused = true
      // A failed refresh revokes execution authority, but the composer still owns the save result.
      const ownsComposer = () => source === feed
      const current = () => ownsComposer() && feed.captureSendReceipt() === epoch
      let persisted = false
      try {
        const comment = await projectComment(service, projectId, body, replyTo, options)
        if (!current()) throw mobileAbortError()
        await sendProjectComment({
          client: feed.getSnapshot().owner.client!,
          projectId,
          taskId: issueId,
          clientMessageId: clientId,
          sendFailedText: '未收到评论消息 ID',
          ...comment,
          replyToMessageId: replyTo,
          externalAgentId: options.externalAgent?.id,
          attachmentIds: [],
          onPersisted() {
            persisted = true
            if (previous) {
              previous.controller.abort()
              previous.apply = undefined
            }
            options.onPersisted?.()
          },
          onMessages: incoming => feed.mergeSendReceipt(epoch, incoming),
          canExecute: () => !options.commentOnly && current(),
          async requestRunnerSelection(request) {
            if (!current()) throw mobileAbortError()
            const selection = await runners.request(request)
            if (!current()) throw mobileAbortError()
            return selection
          },
        })
      } catch (error) {
        if (
          ownsComposer() &&
          !(error instanceof Error && error.name === 'RunnerSelectionCancelled')
        )
          throw error
      } finally {
        if (previous && !persisted) {
          previous.paused = false
          previous.apply?.()
        }
        if (persisted && !replyTo && current() && options.onIssueUpdated)
          refreshDetail(current, options.onIssueUpdated)
      }
    },
  }
}
