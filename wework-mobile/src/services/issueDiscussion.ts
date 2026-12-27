import {
  createAsyncResource,
  type AsyncResourceSnapshot,
} from '../../../packages/chat-core/src/async-resource'
import type { ProjectChatMessage } from '../../../packages/chat-core/src/project-chat'
import { createIssueProjectChatSource } from '../../../packages/collaboration/src/issue-detail/issueProjectChatSource'
import type { Collaboration, IssueTarget } from './collaboration'
import type { RuntimeApi } from './runtimeApi'

export type LiveDiscussion = Pick<
  ReturnType<typeof createIssueProjectChatSource>,
  'subscribe' | 'streamingBody'
>
type Snapshot = AsyncResourceSnapshot<ProjectChatMessage[]> & {
  currentUserId?: string
  live?: LiveDiscussion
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
      async send(body: string, clientId: string, replyTo?: string) {
        await service.comment(target, body, clientId, replyTo)
        void resource.reload()
      },
    }
  }
  const issueId = target.id
  const listeners = new Set<() => void>()
  let active = true
  let visibilityRevision = 0
  let source: ReturnType<typeof createIssueProjectChatSource> | undefined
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
  return {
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
    async send(body: string, clientId: string, replyTo?: string) {
      const feed = source
      const epoch = feed?.captureSendReceipt()
      if (!feed || epoch == null) throw new Error('请先连接项目讨论')
      const receipt = await feed.getSnapshot().owner.client!.send({
        projectId,
        taskId: issueId,
        clientMessageId: clientId,
        text: body,
        replyToMessageId: replyTo,
      })
      feed.mergeSendReceipt(epoch, [receipt])
    },
  }
}
