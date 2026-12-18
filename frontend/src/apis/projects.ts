// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { apiClient } from './client'
import {
  Project,
  ProjectConfig,
  ProjectListResponse,
  ProjectTask,
  ProjectTaskListResponse,
  ProjectWithTasks,
  SuccessMessage,
} from '../types/api'

// Project Request Types
export interface CreateProjectRequest {
  name: string
  description?: string
  color?: string
  config?: ProjectConfig | null
}

export interface UpdateProjectRequest {
  name?: string
  description?: string
  color?: string
  sort_order?: number
  is_expanded?: boolean
  config?: ProjectConfig | null
}

export interface AddTaskToProjectRequest {
  task_id: number
}

export interface AddTaskToProjectResponse {
  message: string
  project_task: ProjectTask
}

export interface RemoveTaskFromProjectResponse {
  message: string
}

export interface CreateProjectConversationRequest {
  prompt: string
  title?: string
  new_session?: boolean
}

export interface CreateProjectConversationResponse {
  task_id: number
  project_id: number
  task: unknown
}

// Project API Services
export const projectApis = {
  /**
   * Get all projects for the current user
   * @param includeTasks - Whether to include tasks in the response
   */
  getProjects: async (
    includeTasks = true,
    options?: { includeTaskCount?: boolean }
  ): Promise<ProjectListResponse> => {
    const query = new URLSearchParams()
    query.append('include_tasks', includeTasks.toString())
    if (options?.includeTaskCount === false) query.set('include_task_count', 'false')
    return apiClient.get(`/projects?${query}`)
  },

  /**
   * Get a single project by ID with its tasks
   * @param projectId - Project ID
   */
  getProject: async (projectId: number): Promise<ProjectWithTasks> => {
    return apiClient.get(`/projects/${projectId}`)
  },

  /** Get one page of tasks without loading the rest of the project. */
  getProjectTasks: async (
    projectId: number,
    limit: number = 50,
    cursor?: string,
    options?: { title?: string; includeTotal?: boolean }
  ): Promise<ProjectTaskListResponse> => {
    const query = new URLSearchParams({ limit: String(limit) })
    if (cursor) query.set('cursor', cursor)
    if (options?.title) query.set('title', options.title)
    if (options?.includeTotal === false) query.set('include_total', 'false')
    return apiClient.get(`/projects/${projectId}/tasks?${query}`)
  },

  getTaskDeletionCount: async (
    projectId: number,
    signal: AbortSignal
  ): Promise<{ count: number; has_pending_cleanup?: boolean }> => {
    return apiClient.get(`/projects/${projectId}/tasks?deletion_scope=count`, {
      signal,
      cache: 'no-store',
    })
  },

  getTaskDeletionScope: async (projectId: number) => {
    const scope = await apiClient.get<{
      task_ids: string[]
      count: number
      has_more_tasks?: boolean
    }>(`/projects/${projectId}/tasks?deletion_scope=ids`, {
      cache: 'no-store',
    })
    if (scope.task_ids.length !== scope.count) {
      throw new Error('Incomplete project task deletion scope')
    }
    return scope
  },

  getDeletedProjectTaskIds: async (projectId: number, taskIds: string[], signal: AbortSignal) => {
    const query = new URLSearchParams({ deletion_scope: 'status' })
    for (const id of taskIds) query.append('task_id', id)
    const result = await apiClient.get<{ deleted_task_ids: string[] }>(
      `/projects/${projectId}/tasks?${query}`,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), cache: 'no-store' }
    )
    return result.deleted_task_ids
  },

  /**
   * Create a new project
   * @param data - Project creation data
   */
  createProject: async (data: CreateProjectRequest): Promise<Project> => {
    return apiClient.post('/projects', data)
  },

  /**
   * Update a project
   * @param projectId - Project ID
   * @param data - Update data
   */
  updateProject: async (projectId: number, data: UpdateProjectRequest): Promise<Project> => {
    return apiClient.put(`/projects/${projectId}`, data)
  },

  /**
   * Delete a project (soft delete)
   * @param projectId - Project ID
   */
  deleteProject: async (projectId: number, requireEmpty = false): Promise<SuccessMessage> => {
    return apiClient.delete(`/projects/${projectId}${requireEmpty ? '?require_empty=true' : ''}`)
  },

  /**
   * Add a task to a project
   * @param projectId - Project ID
   * @param taskId - Task ID to add
   */
  addTaskToProject: async (
    projectId: number,
    taskId: number
  ): Promise<AddTaskToProjectResponse> => {
    return apiClient.post(`/projects/${projectId}/tasks`, { task_id: taskId })
  },

  /**
   * Remove a task from a project
   * @param projectId - Project ID
   * @param taskId - Task ID to remove
   */
  removeTaskFromProject: async (
    projectId: number,
    taskId: number
  ): Promise<RemoveTaskFromProjectResponse> => {
    return apiClient.delete(`/projects/${projectId}/tasks/${taskId}`)
  },

  /**
   * Create a new conversation under a workspace project.
   */
  createConversation: async (
    projectId: number,
    data: CreateProjectConversationRequest
  ): Promise<CreateProjectConversationResponse> => {
    return apiClient.post(`/projects/${projectId}/conversations`, data)
  },
}
