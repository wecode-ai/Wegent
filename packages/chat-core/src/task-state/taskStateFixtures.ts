import { vi } from 'vitest'
import type { TaskStateMachineDeps } from '..'
import type { TaskDetailSubtask } from '../api-types'

export function createRuntimeActions(
  overrides: Partial<TaskStateMachineDeps> = {}
): TaskStateMachineDeps {
  return {
    joinTask: vi.fn().mockResolvedValue({ subtasks: [] }),
    pullRuntime: vi.fn().mockResolvedValue({
      task_id: 42,
      task_status: 'COMPLETED',
      status_updated_at: '2026-06-01T10:00:00',
      active_stream: null,
    }),
    isConnected: vi.fn(() => true),
    ...overrides,
  }
}

export function historySubtask<T extends TaskDetailSubtask>(fields: T) {
  return {
    team_id: 1,
    bot_ids: [],
    parent_id: 1,
    prompt: '',
    executor_namespace: '',
    executor_name: '',
    batch: 0,
    error_message: '',
    user_id: 1,
    bots: [],
    ...fields,
  }
}
