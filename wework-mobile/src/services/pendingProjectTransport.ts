import type {
  ProjectChatClient,
  LoopItemChangedEvent,
  ProjectChatMessage,
} from '../../../packages/chat-core/src/project-chat'
import type { PersonalIssueTransport } from '../../../packages/collaboration/src/platform/personalIssuesApi'
import {
  commentToMessage,
  type LocalCommentRecord,
} from '../../../packages/collaboration/src/issue-detail/localIssueMessage'
import type { IssueHumanRequest } from '../../../packages/collaboration/src/issueParticipation'
import type {
  PendingIssue as Target,
  IssueQuestions as QuestionPage,
} from '@/domain/pendingProjects'
import type { LocalRuntime } from './localRuntime'
import type { RuntimeApi } from './runtimeApi'
import { localRequestCapabilities } from './pendingAssignment'
import { throwIfAborted } from './mobileAbort'

type Phone = Pick<LocalRuntime, 'request'> & {
  readonly status: Pick<LocalRuntime['status'], 'deviceId'>
}
type Chat = Pick<ProjectChatClient, 'send' | 'executeTaskComment'>
interface Thread {
  client: Chat
  messages: ProjectChatMessage[]
  release(): void
}

export function sendLocalIssueComment(
  phone: Phone,
  userId: number,
  userName: string,
  input: Parameters<Chat['send']>[0],
  signal?: AbortSignal
) {
  const params = {
    comment: {
      project_id: input.projectId,
      task_id: input.taskId,
      client_message_id: input.clientMessageId,
      sender_type: 'user',
      sender_id: String(userId),
      sender_name: userName || 'local',
      content: input.text,
      metadata: { mentions: input.mentions ?? [] },
      reply_to_message_id: input.replyToMessageId ?? null,
    },
  }
  return signal
    ? phone.request<LocalCommentRecord>('todos.comment.create', params, undefined, signal)
    : phone.request<LocalCommentRecord>('todos.comment.create', params)
}

async function localThread(
  phone: Phone,
  userId: number,
  userName: string,
  viewerIds: number[],
  target: Target,
  signal: AbortSignal
): Promise<Thread> {
  const { projectId, issueId, rootCommentId } = target
  const scope = { project_id: projectId, task_id: issueId }
  const viewer = new Set(viewerIds.map(String))
  const records = await phone.request<LocalCommentRecord[]>(
    'todos.comment.list',
    { ...scope, after_sequence: 0 },
    undefined,
    signal
  )
  const thread = records.filter(
    item =>
      item.project_id === projectId &&
      item.task_id === issueId &&
      (item.message_id === rootCommentId ||
        item.thread_root_message_id === rootCommentId ||
        item.reply_to_message_id === rootCommentId)
  )
  const agent = thread.findLast(item => item.sender_type === 'agent')
  if (!agent || !thread.some(item => item.message_id === rootCommentId))
    throw new Error('原讨论已不可用')
  let persisted: LocalCommentRecord | undefined
  return {
    messages: thread.map(item => commentToMessage(item, viewer)),
    release: () => {},
    client: {
      async send(input) {
        const reply = await sendLocalIssueComment(phone, userId, userName, input, signal)
        if (
          reply.project_id !== projectId ||
          reply.task_id !== issueId ||
          reply.reply_to_message_id !== rootCommentId ||
          !reply.message_id
        )
          throw new Error('回复不属于原讨论')
        persisted = reply
        return commentToMessage(reply, viewer)
      },
      async executeTaskComment(input) {
        throwIfAborted(signal)
        // A retry has a fresh session. Recover only the acknowledged reply by this author.
        const reply =
          persisted ??
          thread.find(
            item =>
              item.message_id === input.triggerMessageId &&
              item.sender_type === 'user' &&
              item.sender_id === String(userId) &&
              item.reply_to_message_id === rootCommentId
          )
        if (!reply || reply.message_id !== input.triggerMessageId) throw new Error('回复尚未保存')
        // The local executor resolves the original execution from the persisted thread.
        await phone.request(
          'executions.enqueue',
          {
            ...scope,
            agent_id: agent.sender_id,
            trigger_message_id: input.triggerMessageId,
            payload: {
              message: reply.content,
              ...(input.humanRequestId ? { human_request_id: input.humanRequestId } : {}),
            },
          },
          undefined,
          signal
        )
        return []
      },
    },
  }
}

export function createPendingProjectTransport(
  client: PersonalIssueTransport | null,
  phone: Phone | null,
  userId: number,
  userName: string,
  api?: Pick<RuntimeApi, 'projectChat' | 'sameRuntimeDevice'>
) {
  const viewerIds = userId ? [0, userId] : [0]
  const capabilities = (item: IssueHumanRequest) => localRequestCapabilities(item, userId)
  return {
    viewerIds,
    subscribe(
      store: Target['store'],
      changed: (store: Target['store'], event: LoopItemChangedEvent) => void,
      onError: (error: unknown) => void
    ): () => void {
      // Local mutations already notify the workspace. Only the cloud has a push channel.
      if (store !== 'backend' || !client || !api) return () => {}
      let stopped = false
      let release: (() => void) | undefined
      const connect = async () => {
        const unsubscribe = await api.projectChat().subscribeLoopItemChanges?.(event => {
          if (!stopped) changed(store, event)
        })
        if (stopped) unsubscribe?.()
        else release = unsubscribe
      }
      void connect().catch(error => {
        if (!stopped) onError(error)
      })
      return () => {
        if (stopped) return
        stopped = true
        release?.()
      }
    },
    sameRuntime(device: string, alias: string) {
      return device === alias || !!api?.sameRuntimeDevice(device, alias)
    },
    ownsLocal(deviceId: string | undefined) {
      return !!deviceId && phone?.status.deviceId === deviceId
    },
    async inbox(store: Target['store'], signal: AbortSignal) {
      throwIfAborted(signal)
      if (store === 'local' && phone) {
        const page = await phone.request<QuestionPage>(
          'todos.humanRequests.inbox',
          { user_ids: viewerIds },
          undefined,
          signal
        )
        return page.items.map(capabilities)
      }
      if (store === 'backend' && client)
        return (await client.get<QuestionPage>('/v1/wework-human-requests', { signal })).items
      throw new Error('当前协作来源不可用')
    },
    async list(target: Target, signal: AbortSignal): Promise<QuestionPage> {
      throwIfAborted(signal)
      if (target.store === 'local' && phone) {
        const page = await phone.request<QuestionPage>(
          'todos.humanRequests.list',
          {
            project_id: target.projectId,
            task_id: target.issueId,
          },
          undefined,
          signal
        )
        return { ...page, items: page.items.map(capabilities) }
      }
      if (target.store === 'backend' && client)
        return client.get(
          '/v1/loop-items/' + encodeURIComponent(target.issueId) + '/human-requests',
          { signal, cache: 'no-store' }
        )
      throw new Error('当前协作来源不可用')
    },
    async thread(target: Target, shared: boolean, signal: AbortSignal): Promise<Thread> {
      throwIfAborted(signal)
      if (target.store === 'local' && phone)
        return localThread(phone, userId, userName, viewerIds, target, signal)
      if (target.store !== 'backend' || !client || !api) throw new Error('当前项目讨论不可用')
      const chat = api.projectChat()
      const current: Chat = {
        send(input) {
          throwIfAborted(signal)
          return chat.send(input)
        },
        executeTaskComment:
          chat.executeTaskComment &&
          (input => {
            throwIfAborted(signal)
            return chat.executeTaskComment!(input)
          }),
      }
      if (shared) return { client: current, messages: [], release: () => {} }
      const room = await chat.subscribe(target.projectId, target.issueId, 0, () => {}, undefined, {
        waitForSourceRootId: target.rootCommentId,
      })
      return { client: current, messages: room.snapshot.messages, release: room.unsubscribe }
    },
  }
}
