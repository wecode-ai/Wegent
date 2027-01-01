// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { Task } from '@/types/api'

jest.mock('@/utils/notification', () => ({
  notifyTaskCompletion: jest.fn(),
}))

jest.mock('@/utils/taskViewStatus', () => ({
  markTaskAsViewed: jest.fn(),
  getUnreadCount: jest.fn(() => 0),
  markAllTasksAsViewed: jest.fn(),
  initializeTaskViewStatus: jest.fn(),
  getTaskViewStatus: jest.fn(),
}))

export const runtimeTask = (id: number, overrides: Partial<Task> = {}): Task => ({
  id,
  title: 'Runtime task',
  team_id: 1,
  git_url: '',
  git_repo: '',
  git_repo_id: 0,
  git_domain: '',
  branch_name: '',
  prompt: '',
  status: 'RUNNING',
  task_type: 'chat',
  progress: 20,
  batch: 0,
  result: {},
  error_message: '',
  user_id: 1,
  user_name: 'user',
  created_at: '2026-05-31T09:00:00.000Z',
  updated_at: '2026-05-31T09:00:00.000Z',
  completed_at: '',
  is_group_chat: false,
  ...overrides,
})

export const taskListResponse = (items: Task[]) => ({
  total: items.length,
  items,
})
