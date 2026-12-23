// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { apiClient } from './client'
import { isDeletionTaskIdList } from './projectDeletionContract'
import { getToken } from './user'
import {
  Task,
  PaginationParams,
  TaskStatus,
  SuccessMessage,
  TaskDetail,
  TaskRuntimeCheck,
} from '../types/api'
import { getApiBaseUrl } from '@/lib/runtime-config'

interface ProjectTaskBulkDeleteResult {
  deleted_task_ids: string[]
  failed_task_ids: string[]
  busy_task_ids?: string[]
  queued_task_ids?: string[]
}

// Task Request/Response Types
export interface CreateTaskRequest {
  title: string
  team_id: number
  git_url: string
  git_repo: string
  git_repo_id: number
  git_domain: string
  branch_name: string
  prompt: string
  task_type?: string
  batch: number
  user_id: number
  user_name: string
  model_id?: string
  force_override_bot_model?: boolean
}

export interface UpdateTaskRequest {
  title?: string
  team_id?: number
  git_url?: string
  git_repo?: string
  git_repo_id?: number
  git_domain?: string
  branch_name?: string
  prompt?: string
  status?: TaskStatus
  progress?: number
  batch?: number
  result?: Record<string, unknown>
  error_message?: string
  user_id?: number
  user_name?: string
  created_at?: string
  updated_at?: string
  completed_at?: string
}

export interface TaskListResponse {
  total: number
  items: Task[]
}

// Diff related types
export interface BranchDiffRequest {
  git_repo: string
  source_branch: string
  target_branch: string
  type: string
  git_domain: string
}

export interface GitDiffFile {
  filename: string
  status: string
  additions: number
  deletions: number
  changes: number
  patch: string
  previous_filename: string
  blob_url: string
  raw_url: string
  contents_url: string
}

export interface BranchDiffResponse {
  status: string
  ahead_by: number
  behind_by: number
  total_commits: number
  files: GitDiffFile[]
  diff_url: string
  html_url: string
  permalink_url: string
}

// Task Share Types
export interface TaskShareResponse {
  share_url: string
  share_token: string
}

export interface TaskShareInfo {
  user_id: number
  user_name: string
  task_id: number
  task_title: string
  task_type?: string // 'chat' or 'code'
  git_repo_id?: number // Original task's repository ID (for code tasks)
  git_repo?: string // Original task's repository full name (e.g., "owner/repo")
  git_domain?: string // Original task's git domain (e.g., "github.com")
  git_type?: string // Original task's git type: "github", "gitlab", "gitee"
  branch_name?: string // Original task's branch name (for code tasks)
}

export interface TaskAccessShareInfo {
  resource_type: string
  resource_id: number
  resource_name: string
  owner_user_id: number
  owner_user_name: string
  require_approval: boolean
  default_role: string
  is_expired: boolean
}

export interface JoinTaskAccessResponse {
  status: 'pending' | 'approved'
  resource_type: string
  resource_id: number
  copied_resource_id?: number | null
}

export interface JoinSharedTaskRequest {
  share_token: string
  team_id?: number // Optional: if not provided, backend will use user's first team
  model_id?: string // Model name (not database ID)
  force_override_bot_model?: boolean // Force override bot's predefined model
  force_override_bot_model_type?: string // Model type: 'public', 'user', 'group'
  // Complete repository information (for code tasks)
  git_repo_id?: number // Git repository ID
  git_url?: string // Git repository URL
  git_repo?: string // Repository full name (e.g., "owner/repo")
  git_domain?: string // Git domain (e.g., "github.com")
  branch_name?: string // Git branch name
}

export interface JoinSharedTaskResponse {
  message: string
  task_id: number // The copied task ID
}

export interface PublicContextData {
  id: number
  context_type: 'attachment' | 'knowledge_base' | 'external_knowledge' | 'conversation'
  name: string
  status: string
  // Attachment fields
  file_extension?: string
  file_size?: number
  mime_type?: string
  // Knowledge base fields
  document_count?: number
  // External knowledge fields
  external_provider?: string | null
  external_mode?: string | null
  external_id?: string | null
  external_scope?: string | null
  external_target_type?: 'knowledge_base' | 'folder' | 'document' | null
  external_node_id?: string | null
  external_document_id?: string | null
  external_parent_id?: string | null
  task_id?: number | null
  task_updated_at?: string | null
  // External web content fields
  video_count?: number
  site?: string | null
  source_url?: string | null
  cover_url?: string | null
}

export interface PublicSubtaskData {
  id: number
  role: string
  prompt: string
  result?: unknown
  status: string
  created_at: string
  updated_at: string
  // Unified contexts field (replaces attachments)
  contexts: PublicContextData[]
  // Group chat fields
  sender_type?: string
  sender_user_id?: number
  sender_user_name?: string
  reply_to_subtask_id?: number
}

export interface PublicSharedTaskResponse {
  task_title: string
  sharer_name: string
  sharer_id: number
  subtasks: PublicSubtaskData[]
  created_at: string
}

export interface PipelineStageInfo {
  current_stage: number // 0-indexed current pipeline stage
  total_stages: number // Total number of pipeline stages
  current_stage_name: string // Name of current stage (bot name)
  is_pending_confirmation: boolean // Whether waiting for user confirmation
  stages: Array<{
    index: number
    name: string
    require_confirmation: boolean
    status: 'pending' | 'running' | 'completed' | 'failed' | 'pending_confirmation'
  }>
}

// Task Skills Types
export interface TaskSkillsResponse {
  task_id: number
  team_id: number | null
  team_namespace: string
  skills: string[]
  preload_skills: string[]
}

export interface TaskTimingCategory {
  kind: string
  duration_ms: number
  sample_count: number
  observed: boolean
}

export interface TaskTimingSpan {
  id: number
  subtask_id?: number | null
  parent_span_id: string
  span_id: string
  kind: string
  actor_id: string
  actor_type: string
  actor_label: string
  status: string
  start_at_ms?: number | null
  end_at_ms?: number | null
  duration_ms?: number | null
  clock: string
  source: string
  metadata: Record<string, unknown>
}

export interface TaskTimingResponse {
  task_id: number
  owner_user_id: number
  task_status: string
  wall_time_ms?: number | null
  observed_ms?: number | null
  unobserved_ms?: number | null
  session_start_at_ms?: number | null
  session_end_at_ms?: number | null
  triage: TaskTimingCategory[]
  coverage: TaskTimingCategory[]
  contributors?: TaskTimingContributor[]
  actors?: TaskTimingActor[]
  insights?: TaskTimingInsight[]
  spans: TaskTimingSpan[]
  has_spans?: boolean
}

export interface TaskTimingContributor {
  category: string
  label: string
  actor_id: string
  actor_type: string
  status: string
  duration_ms: number
  share_percent: number
  span_count: number
  rank: number
}

export interface TaskTimingActorCategory {
  kind: string
  duration_ms: number
  span_count: number
}

export interface TaskTimingActor {
  actor_id: string
  actor_type: string
  label: string
  role: string
  status: string
  duration_ms: number
  share_percent: number
  span_count: number
  rank: number
  categories: TaskTimingActorCategory[]
}

export interface TaskTimingInsight {
  category: string
  label: string
  detail: string
  suggestion: string
  rank: number
}

export interface GeneratePromptDraftRequest {
  model?: string
  source?: string
  current_prompt?: string
  regenerate?: boolean
}

export interface GeneratePromptDraftResponse {
  title: string
  prompt: string
  model: string
  version: number
  created_at: string
}

export interface GeneratePromptDraftStreamEvent {
  type: 'prompt_delta' | 'prompt_done' | 'title_done' | 'completed' | 'error'
  delta?: string
  prompt?: string
  title?: string
  message?: string
  data?: GeneratePromptDraftResponse
}

// Task Services

export const taskApis = {
  getTasks: async (
    params?: PaginationParams & { status?: TaskStatus }
  ): Promise<TaskListResponse> => {
    const query = new URLSearchParams()
    if (params?.limit) query.append('limit', params.limit.toString())
    if (params?.page) query.append('page', params.page.toString())
    if (params?.status) query.append('status', params.status)
    return apiClient.get(`/tasks?${query}`)
  },

  getTasksLite: async (
    params?: PaginationParams & { status?: TaskStatus }
  ): Promise<TaskListResponse> => {
    const query = new URLSearchParams()
    if (params?.limit) query.append('limit', params.limit.toString())
    if (params?.page) query.append('page', params.page.toString())
    if (params?.status) query.append('status', params.status)
    return apiClient.get(`/tasks/lite?${query}`)
  },

  getGroupTasksLite: async (
    params?: PaginationParams & { status?: TaskStatus }
  ): Promise<TaskListResponse> => {
    const query = new URLSearchParams()
    if (params?.limit) query.append('limit', params.limit.toString())
    if (params?.page) query.append('page', params.page.toString())
    if (params?.status) query.append('status', params.status)
    return apiClient.get(`/tasks/lite/group?${query}`)
  },

  getPersonalTasksLite: async (
    params?: PaginationParams & { status?: TaskStatus; types?: string[] }
  ): Promise<TaskListResponse> => {
    const query = new URLSearchParams()
    if (params?.limit) query.append('limit', params.limit.toString())
    if (params?.page) query.append('page', params.page.toString())
    if (params?.status) query.append('status', params.status)
    if (params?.types && params.types.length > 0) {
      query.append('types', params.types.join(','))
    }
    return apiClient.get(`/tasks/lite/personal?${query}`)
  },

  searchTasks: async (title: string, params?: PaginationParams): Promise<TaskListResponse> => {
    const query = new URLSearchParams()
    query.append('title', title)
    if (params?.limit) query.append('limit', params.limit.toString())
    if (params?.page) query.append('page', params.page.toString())
    return apiClient.get(`/tasks/search?${query}`)
  },

  // Create task and return its id directly ({ task_id: number } from backend)
  createTask: async (): Promise<number> => {
    const res = await apiClient.post<{ task_id: number }>('/tasks')
    return res.task_id
  },

  updateTask: async (id: number, data: UpdateTaskRequest): Promise<Task> => {
    return apiClient.put(`/tasks/${id}`, data)
  },

  getTaskDetail: async (id: number): Promise<TaskDetail> => {
    return apiClient.get(`/tasks/${id}`)
  },

  getTaskRuntimeCheck: async (id: number): Promise<TaskRuntimeCheck> => {
    return apiClient.get(`/tasks/${id}/runtime-check`)
  },

  // Send a message. If task_id not provided, create task first, then send.
  sendTaskMessage: async (
    params: { task_id?: number; message: string } & CreateTaskRequest
  ): Promise<{ task_id: number }> => {
    let taskId = params.task_id

    if (!taskId) {
      // /tasks returns { task_id }, directly get the id; this method no longer fetches the full Task
      const newId = await taskApis.createTask()
      taskId = newId
    }

    // Send message with related info (reuse CreateTaskRequest fields)
    const { message, ...rest } = params
    await apiClient.post<SuccessMessage>(`/tasks/${taskId}`, {
      message,
      ...rest,
    })

    // Returns a mock object containing only task_id
    return { task_id: taskId }
  },

  deleteTask: async (id: number): Promise<SuccessMessage> => {
    return apiClient.delete(`/tasks/${id}`)
  },

  bulkDeleteTasks: async (taskIds: number[]): Promise<{ message: string; count: number }> => {
    return apiClient.delete('/tasks/bulk', { task_ids: taskIds })
  },

  bulkDeleteProjectTasks: async (
    projectId: number,
    taskIds: string[],
    isolateCleanupBudget = false
  ): Promise<ProjectTaskBulkDeleteResult> => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 60_000)
    try {
      const result = await apiClient.delete<ProjectTaskBulkDeleteResult>(
        '/tasks/bulk',
        {
          project_id: projectId,
          task_ids: taskIds,
          ...(isolateCleanupBudget && { isolate_cleanup_budget: true }),
        },
        { signal: controller.signal }
      )
      if (!Array.isArray(result?.deleted_task_ids) || !Array.isArray(result.failed_task_ids)) {
        throw new Error('Invalid project task deletion response')
      }
      const requested = new Set(taskIds)
      for (const ids of [
        result.deleted_task_ids,
        result.failed_task_ids,
        result.busy_task_ids,
        result.queued_task_ids,
      ]) {
        if (ids === undefined) continue
        if (!isDeletionTaskIdList(ids, taskIds.length) || ids.some(id => !requested.delete(id))) {
          throw new Error('Invalid project task deletion response')
        }
      }
      return result
    } finally {
      clearTimeout(timeout)
    }
  },

  deleteAllPersonalTasks: async (): Promise<{ message: string; count: number }> => {
    return apiClient.delete('/tasks/all')
  },

  // Cancel a running task
  cancelTask: async (id: number): Promise<SuccessMessage> => {
    return apiClient.post(`/tasks/${id}/cancel`, {})
  },

  // Get branch diff
  getBranchDiff: async (params: BranchDiffRequest): Promise<BranchDiffResponse> => {
    const query = new URLSearchParams()
    query.append('git_repo', params.git_repo)
    query.append('source_branch', params.target_branch)
    query.append('target_branch', params.source_branch)
    query.append('type', params.type)
    query.append('git_domain', params.git_domain)
    return apiClient.get(`/git/repositories/diff?${query}`)
  },

  // Share task - generate share link
  shareTask: async (taskId: number): Promise<TaskShareResponse> => {
    return apiClient.post(`/tasks/${taskId}/share`, {})
  },

  // Get task share info - doesn't require authentication
  getTaskShareInfo: async (shareToken: string): Promise<TaskShareInfo> => {
    const query = new URLSearchParams()
    query.append('share_token', shareToken)
    return apiClient.get(`/tasks/share/info?${query}`)
  },

  // Join shared task - copy task to user's task list
  joinSharedTask: async (request: JoinSharedTaskRequest): Promise<JoinSharedTaskResponse> => {
    return apiClient.post('/tasks/share/join', request)
  },

  // Approval links expose metadata only, never the public conversation reader.
  getTaskAccessShareInfo: async (token: string): Promise<TaskAccessShareInfo> => {
    const query = new URLSearchParams({ share_token: token })
    return apiClient.get(`/share/info?${query}`, { redirectOnUnauthorized: false })
  },

  joinTaskAccessShare: async (token: string): Promise<JoinTaskAccessResponse> => {
    return apiClient.post('/share/join', { share_token: token }, { redirectOnUnauthorized: false })
  },

  // Opaque links are public; legacy locators use existing session permissions.
  // Keep native fetch so access failures can be explained on the share page.
  getPublicSharedTask: async (token: string): Promise<PublicSharedTaskResponse> => {
    const query = new URLSearchParams()
    query.append('token', token)
    const sessionToken = getToken()
    const response = await fetch(`/api/tasks/share/public?${query}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
    })

    if (!response.ok) {
      const errorText = await response.text()
      let errorMsg = errorText
      try {
        const json = JSON.parse(errorText)
        if (json && typeof json.detail === 'string') {
          errorMsg = json.detail
        }
      } catch {
        // Not JSON, use original text
      }
      throw Object.assign(new Error(errorMsg), { status: response.status })
    }

    return response.json()
  },

  /**
   * Create a DOCX export download URL that works with browser-native downloads.
   *
   * Returns a URL carrying a short-lived token. Browsers such as Safari ignore
   * blob downloads with client-side filenames, so the caller should navigate to
   * this URL directly and let the server Content-Disposition name the file.
   * @param taskId - Task ID to export
   * @param messageIds - Optional array of message IDs to filter export (if not provided, exports all messages)
   */
  getTaskDocxExportUrl: async (taskId: number, messageIds?: number[]): Promise<string> => {
    const params = new URLSearchParams()
    if (messageIds && messageIds.length > 0) {
      params.set('message_ids', messageIds.join(','))
    }

    const { download_url: downloadUrl } = await apiClient.post<{
      download_url: string
      expires_in: number
    }>(`/tasks/${taskId}/export/docx/download-url${params.size > 0 ? `?${params.toString()}` : ''}`)

    return new URL(downloadUrl, window.location.origin).toString()
  },

  /**
   * Get pipeline stage information for a task
   * @param taskId - Task ID
   */
  getPipelineStageInfo: async (taskId: number): Promise<PipelineStageInfo> => {
    return apiClient.get(`/tasks/${taskId}/pipeline-stage-info`)
  },

  /**
   * Get task skills configuration
   * @param taskId - Task ID
   */
  getTaskSkills: async (taskId: number): Promise<TaskSkillsResponse> => {
    return apiClient.get(`/tasks/${taskId}/skills`)
  },

  /**
   * Get task timing triage and detailed spans
   * @param taskId - Task ID
   */
  getTaskTiming: async (taskId: number): Promise<TaskTimingResponse> => {
    return apiClient.get(`/tasks/${taskId}/timing`)
  },

  generatePromptDraft: async (
    taskId: number,
    request: GeneratePromptDraftRequest = {}
  ): Promise<GeneratePromptDraftResponse> => {
    return apiClient.post(`/tasks/${taskId}/prompt-drafts/generate`, request)
  },

  generatePromptDraftStream: async (
    taskId: number,
    request: GeneratePromptDraftRequest = {},
    handlers?: {
      onEvent?: (event: GeneratePromptDraftStreamEvent) => void
      signal?: AbortSignal
    }
  ): Promise<GeneratePromptDraftResponse> => {
    const token = getToken()
    const response = await fetch(
      `${getApiBaseUrl()}/tasks/${taskId}/prompt-drafts/generate/stream`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(request),
        signal: handlers?.signal,
      }
    )

    if (!response.ok) {
      const errorText = await response.text()
      let errorMsg = errorText
      try {
        const json = JSON.parse(errorText)
        if (json && typeof json.detail === 'string') {
          errorMsg = json.detail
        }
      } catch {
        // Keep original error text.
      }
      throw new Error(errorMsg)
    }

    const reader = response.body?.getReader()
    if (!reader) {
      throw new Error('Stream reader is not available')
    }

    const decoder = new TextDecoder()
    let buffer = ''
    let promptText = ''
    let titleText = ''
    let completed: GeneratePromptDraftResponse | null = null

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        const dataLines = part
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trim())
        if (dataLines.length === 0) continue

        const payload = dataLines.join('\n')
        if (!payload) continue

        try {
          const event = JSON.parse(payload) as GeneratePromptDraftStreamEvent
          handlers?.onEvent?.(event)

          if (event.type === 'prompt_delta' && event.delta) {
            promptText += event.delta
          } else if (event.type === 'prompt_done' && event.prompt) {
            promptText = event.prompt
          } else if (event.type === 'title_done' && event.title) {
            titleText = event.title
          } else if (event.type === 'completed' && event.data) {
            completed = event.data
          }
        } catch {
          // Ignore malformed stream payloads to keep UI resilient.
        }
      }
    }

    if (completed) return completed

    if (!promptText || !titleText) {
      throw new Error('Prompt draft stream ended without completed result')
    }

    return {
      title: titleText,
      prompt: promptText,
      model: request.model || '',
      version: 1,
      created_at: new Date().toISOString(),
    }
  },

  /**
   * Set preserve executor flag for a task
   * When set, the executor pod will not be cleaned up after task completion
   * @param taskId - Task ID
   */
  setPreserveExecutor: async (
    taskId: number
  ): Promise<{ task_id: number; preserve_executor: boolean; message: string }> => {
    return apiClient.post(`/tasks/${taskId}/preserve-executor`, {})
  },

  /**
   * Cancel preserve executor flag for a task
   * When cancelled, the executor pod will be cleaned up normally
   * @param taskId - Task ID
   */
  cancelPreserveExecutor: async (
    taskId: number
  ): Promise<{ task_id: number; preserve_executor: boolean; message: string }> => {
    return apiClient.delete(`/tasks/${taskId}/preserve-executor`)
  },
}

/**
 * Fetch task skills configuration
 * @param taskId - Task ID
 */
export const fetchTaskSkills = taskApis.getTaskSkills
