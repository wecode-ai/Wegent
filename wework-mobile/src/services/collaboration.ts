import {
  commentToMessage,
  type LocalCommentRecord,
} from '../../../packages/collaboration/src/issue-detail/localIssueMessage'
import { createAsyncResource } from '../../../packages/chat-core/src/async-resource'
import { mapWorkspaceTaskBindingDto } from '../../../packages/collaboration/src/dto-mappers/workspaceDtoMappers'
import { createSharedWorkspaceHttpApi } from '../../../packages/collaboration/src/http-api/createSharedWorkspaceHttpApi'
import { createRequestCache } from '../../../packages/chat-core/src/request-cache'
import { indexCommentAgents } from '../../../packages/collaboration/src/execution/projectComment'
import {
  indexIssueAttachments,
  resolveIssueAttachment,
} from '../../../packages/collaboration/src/issue-detail/resolveIssueAttachment'
import { mimeTypeForFileName } from '../../../packages/chat-core/src/workspace-file-types'
import { localRuntimeFileReference } from '@/domain/localRuntimeFiles'
import type { MobileFileRequest } from '@/types/files'
import { throwIfAborted } from './mobileAbort'
import {
  localCollaborationIssue,
  localCollaborationProject,
  type LocalLoopItemRecord,
} from '../../../packages/collaboration/src/localCollaborationRecords'
import {
  createPersonalIssuesApi,
  type PersonalIssueTransport,
  type IndependentIssueInput,
  type IssueDetailResponse,
} from '../../../packages/collaboration/src/platform/personalIssuesApi'
import type { PersonalHomeIssueSource } from '../../../packages/collaboration/src/platform/personalHomeIssuesSource'
import type { WorkspaceMyWorkItem } from '../../../packages/collaboration/src/ports/SharedWorkspaceApi'
import type {
  CollaborationAttachment,
  CollaborationIssue,
  CollaborationMember,
  CollaborationProject,
} from '../../../packages/collaboration/src/types'
import type { LocalRuntime } from './localRuntime'
import type { RuntimeApi } from './runtimeApi'
import { createPendingProjectTransport, sendLocalIssueComment } from './pendingProjectTransport'
import { createPendingAssignment, type PendingTransport } from './pendingAssignment'

export type Project = CollaborationProject
export type Issue = IssueDetailResponse
export interface IssueTarget {
  project: Project | null
  id: string
  projectId?: string
}
type IssueListener = (target: IssueTarget, updated?: Issue) => void

type Page<T> = { items: T[]; next_cursor?: string | null; errors?: string[] }
type WorkRow = Omit<WorkspaceMyWorkItem, 'task_bindings'> & { task_bindings?: object[] }
type LocalRow = Pick<
  WorkRow,
  'project_key' | 'project_name' | 'assignment_context' | 'attention_order'
> & { issue: LocalLoopItemRecord; task_bindings: object[] }
type Phone = Pick<LocalRuntime, 'request'> & {
  readonly status: Pick<LocalRuntime['status'], 'deviceId'>
}

function workPage(page: Page<WorkRow>) {
  if (page.errors?.length) throw new Error(page.errors.join('\n'))
  return {
    nextCursor: page.next_cursor ?? null,
    items: page.items.map(row => ({
      ...row,
      id: String(row.id),
      cloud_project_id: String(row.cloud_project_id),
      task_bindings: row.task_bindings?.map(binding =>
        mapWorkspaceTaskBindingDto(binding, String(row.cloud_project_id))
      ),
    })),
  }
}

function backendSource(
  client: PersonalIssueTransport,
  signal?: AbortSignal
): PersonalHomeIssueSource {
  return {
    myWork: {
      async page(input) {
        const query = new URLSearchParams({
          limit: String(input?.limit ?? 30),
          scope: input?.scope ?? 'participating',
          include_completed: String(input?.includeCompleted ?? true),
        })
        if (input?.order) query.set('order', input.order)
        if (input?.cursor) query.set('cursor', input.cursor)
        return workPage(await client.get('/v1/cloud-work-items/my-work?' + query, { signal }))
      },
    },
  }
}

function phoneSource(phone: Phone, signal?: AbortSignal): PersonalHomeIssueSource {
  return {
    myWork: {
      async page(input) {
        const params = {
          limit: input?.limit ?? 30,
          scope: input?.scope ?? 'participating',
          include_completed: input?.includeCompleted ?? true,
          order: input?.order,
          assignee_user_ids: (input?.viewerIds ?? [0]).map(Number),
          ...(input?.cursor ? { cursor: input.cursor } : {}),
        }
        const page = await (signal
          ? phone.request<Page<LocalRow>>('todos.my_work', params, undefined, signal)
          : phone.request<Page<LocalRow>>('todos.my_work', params))
        return workPage({
          ...page,
          items: page.items.map(({ issue, ...row }) => ({
            ...localCollaborationIssue(issue),
            ...row,
            has_active_task: row.task_bindings.length > 0,
          })),
        })
      },
    },
  }
}

function requireService<T>(service: T | null): T {
  if (!service) throw new Error('当前协作来源不可用')
  return service
}

function phoneProject(project: Pick<Project, 'project_store'> | null) {
  return project?.project_store === 'local'
}

function checkDetail(target: IssueTarget, detail: Issue) {
  const projectId = target.project?.id ?? target.projectId ?? ''
  if (
    detail.can_view_detail === false ||
    String(detail.id) !== target.id ||
    String(detail.cloud_project_id || '') !== String(projectId)
  )
    throw new Error('事项已移除或无权访问')
  return detail
}

export function createCollaboration(
  client: PendingTransport | null,
  phone: Phone | null,
  userId: number,
  userName: string,
  api?: Pick<RuntimeApi, 'projectChat' | 'sameRuntimeDevice'>
) {
  const personal = client ? createPersonalIssuesApi<Project>(client) : null
  const issueListeners = new Set<IssueListener>()
  const workspace = client ? createSharedWorkspaceHttpApi(client) : null
  const mentionIndexes = createRequestCache()
  const backendSources = client ? [backendSource(client)] : []
  const phoneSources = phone ? [phoneSource(phone)] : []
  const createCloudProjects = () =>
    createAsyncResource<Project[]>('cloud-projects', async signal => {
      const page = await requireService(client).get<Page<Project>>('/v1/cloud-projects', { signal })
      return page.items.map(project => ({
        ...project,
        id: String(project.id),
        project_store: 'backend' as const,
      }))
    })
  const createLocalProjects = () =>
    createAsyncResource<Project[]>('local-projects', async signal => {
      const records = await requireService(phone).request<LocalLoopItemRecord[]>(
        'projects.list',
        {},
        undefined,
        signal
      )
      return records
        .filter(record => record.metadata.project_store !== 'backend')
        .map(localCollaborationProject)
    })
  let cloudProjects = createCloudProjects()
  let localProjects = createLocalProjects()
  const agents = createAsyncResource(
    'agents',
    async () =>
      (await requireService(workspace).resources.list({ market: true, discovery: true })).agents,
    { refreshOnSubscribe: true }
  )
  return {
    backendSources,
    phoneSources,
    changed: (target: IssueTarget, updated?: Issue) =>
      issueListeners.forEach(listener => listener(target, updated)),
    onChange(listener: IssueListener) {
      issueListeners.add(listener)
      return () => {
        issueListeners.delete(listener)
      }
    },
    pending: createPendingProjectTransport(client, phone, userId, userName, api),
    assignPending: createPendingAssignment(client, phone, userId),
    pendingWork(store: 'local' | 'backend', signal: AbortSignal) {
      const source =
        store === 'local'
          ? phoneSource(requireService(phone), signal)
          : backendSource(requireService(client), signal)
      return requireService(source.myWork?.page ?? null)
    },
    personal,
    get cloudProjects() {
      return cloudProjects
    },
    get localProjects() {
      return localProjects
    },
    invalidateProjects(store: 'local' | 'backend') {
      if (store === 'local') localProjects = createLocalProjects()
      else cloudProjects = createCloudProjects()
    },
    agents,
    userId,
    hasPhone: !!phone,
    agentOffers(team: number) {
      return requireService(client).get<
        import('../../../packages/collaboration/src/platform/issueResources').IssueAgentOffers
      >('/v1/collaboration-agents/' + team + '/routing', { cache: 'no-store' })
    },
    async delegateAgents(project: Project | null) {
      if (phoneProject(project)) throw new Error('本机项目不读取云端智能体')
      return (
        await requireService(workspace).resources.list({ market: true, projectId: project?.id })
      ).agents
    },
    async projectAgentMentions(projectId: string, text: string) {
      const lookup = await mentionIndexes.get(projectId, async () =>
        indexCommentAgents(await requireService(workspace).agents.list(projectId))
      )
      return lookup(text)
    },
    async issues(project: Project, signal: AbortSignal): Promise<CollaborationIssue[]> {
      if (!phoneProject(project))
        return requireService(workspace).issues.list(project.id, { signal })
      const rows = await requireService(phone).request<LocalLoopItemRecord[]>(
        'todos.list',
        { project_id: project.id },
        undefined,
        signal
      )
      return rows.map(row => localCollaborationIssue(row, project))
    },
    async detail(target: IssueTarget, signal: AbortSignal) {
      if (!phoneProject(target.project))
        return checkDetail(
          target,
          await requireService(client).get('/v1/loop-items/' + encodeURIComponent(target.id), {
            signal,
          })
        )
      const row = await requireService(phone).request<LocalLoopItemRecord>(
        'todos.get',
        { project_id: target.project!.id, task_id: target.id, include_related_issues: true },
        undefined,
        signal
      )
      return checkDetail(target, localCollaborationIssue(row))
    },
    async change(
      target: IssueTarget,
      version: number,
      fields: { status: string } | { assignee_user_id: number }
    ) {
      const todo = { version, ...fields }
      if (!phoneProject(target.project))
        return checkDetail(
          target,
          await requireService(client).patch(
            '/v1/loop-items/' + encodeURIComponent(target.id),
            todo
          )
        )
      const row = await requireService(phone).request<LocalLoopItemRecord>('todos.update', {
        project_id: target.project!.id,
        task_id: target.id,
        todo,
      })
      return checkDetail(target, localCollaborationIssue(row))
    },
    members(project: Pick<Project, 'id' | 'project_store'>, signal: AbortSignal) {
      if (phoneProject(project)) throw new Error('本机项目不读取云端成员')
      return requireService(client).get<CollaborationMember[]>(
        '/v1/cloud-projects/' + encodeURIComponent(project.id) + '/members',
        { signal }
      )
    },
    async create(
      input: IndependentIssueInput,
      project: Project | null,
      status: string,
      requestId: string
    ): Promise<IssueTarget> {
      if (!project)
        return {
          project,
          id: (await requireService(personal).create({ ...input, request_id: requestId })).id,
        }
      if (!phoneProject(project)) {
        const row = await requireService(personal).createInProject(
          input,
          project.id,
          status,
          requestId
        )
        return { project, id: String(row.issue_id) }
      }
      const row = await requireService(phone).request<LocalLoopItemRecord>('todos.create', {
        project_id: project.id,
        todo: {
          request_id: requestId,
          title: input.title,
          description: input.description,
          status,
          priority: 'none',
          assignee_user_id: input.assignee_id,
          parent_id: null,
          tags: [],
        },
      })
      return { project, id: row.id }
    },
    async comments({ project, projectId, id }: IssueTarget, signal: AbortSignal) {
      if (!phoneProject(project)) {
        if (project || projectId) throw new Error('云端项目讨论需要项目连接')
        return requireService(personal).comments(id)
      }
      const rows = await requireService(phone).request<LocalCommentRecord[]>(
        'todos.comment.list',
        {
          project_id: project!.id,
          task_id: id,
          after_sequence: 0,
        },
        undefined,
        signal
      )
      const viewer = new Set([String(userId)])
      return rows
        .filter(row => row.project_id === project!.id && row.task_id === id)
        .map(row => commentToMessage(row, viewer))
    },
    async markRead(target: IssueTarget, sequence: number, revision: number) {
      const progress = { activity_sequence: sequence, content_revision: revision }
      if (!phoneProject(target.project)) {
        return checkDetail(
          target,
          await requireService(client).post(
            '/v1/loop-items/' + encodeURIComponent(target.id) + '/read',
            progress
          )
        )
      }
      const row = await requireService(phone).request<LocalLoopItemRecord>('todos.mark_read', {
        project_id: target.project!.id,
        task_id: target.id,
        ...progress,
      })
      return checkDetail(target, localCollaborationIssue(row))
    },
    attachments({ project, id }: IssueTarget) {
      const local = phoneProject(project) ? requireService(phone) : null
      const cache = createRequestCache(() => local?.status.deviceId)
      const scope = { project_id: project?.id, item_id: id }
      let controller: AbortController | undefined
      async function load() {
        controller ??= new AbortController()
        const { signal } = controller
        const rows = local
          ? await local.request<CollaborationAttachment[]>(
              'attachments.list',
              scope,
              undefined,
              signal
            )
          : await requireService(client).get<CollaborationAttachment[]>(
              '/v1/loop-items/' + encodeURIComponent(id) + '/attachments',
              { signal }
            )
        throwIfAborted(signal)
        if (rows.some(row => String(row.loop_item_id) !== id)) throw new Error('附件不属于当前事项')
        return indexIssueAttachments(rows)
      }
      async function open(
        href: string,
        label: string | undefined,
        signal: AbortSignal
      ): Promise<MobileFileRequest> {
        const deviceId = local?.status.deviceId
        const file = await resolveIssueAttachment(
          () => cache.get(id, load, Infinity, signal),
          href,
          label
        ).catch(error => {
          if (!signal.aborted) cache.invalidateKey(id)
          throw error
        })
        throwIfAborted(signal)
        if (!local)
          return {
            kind: 'issue-attachment',
            issueId: id,
            id: file.id,
            name: file.display_name,
            mimeType: file.content_type || mimeTypeForFileName(file.display_name),
          }
        if (!deviceId || deviceId !== local.status.deviceId) throw new Error('本机执行环境不可用')
        const access = await local.request<{ path: string }>(
          'attachments.access',
          { ...scope, attachment_id: file.id },
          undefined,
          signal
        )
        throwIfAborted(signal)
        const ref = localRuntimeFileReference(deviceId, access.path)
        return { kind: 'workspace', target: { deviceId, path: ref.workspace_path }, path: ref.path }
      }
      return {
        open,
        invalidate: () => cache.invalidateKey(id),
        dispose() {
          controller?.abort()
          controller = undefined
          cache.invalidateKey(id)
        },
      }
    },
    async comment(
      { project, projectId, id }: IssueTarget,
      body: string,
      clientMessageId: string,
      replyTo?: string
    ) {
      if (phoneProject(project)) {
        await sendLocalIssueComment(requireService(phone), userId, userName, {
          projectId: project!.id,
          taskId: id,
          clientMessageId,
          text: body,
          replyToMessageId: replyTo,
        })
      } else {
        if (project || projectId) throw new Error('云端项目讨论需要项目连接')
        await requireService(personal).comment(id, body)
      }
    },
    async bindings({ project, id }: IssueTarget, signal: AbortSignal) {
      if (!project) return []
      const rows = phoneProject(project)
        ? await requireService(phone).request<object[]>(
            'todos.bindings',
            { task_id: id },
            undefined,
            signal
          )
        : await requireService(client).get<object[]>(
            '/v1/loop-items/' + encodeURIComponent(id) + '/tasks',
            { signal }
          )
      return rows.map(row => mapWorkspaceTaskBindingDto(row, project.id))
    },
  }
}

export type Collaboration = ReturnType<typeof createCollaboration>

export type IssueFiles = ReturnType<Collaboration['attachments']>
