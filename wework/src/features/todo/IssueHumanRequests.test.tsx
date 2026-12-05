import { act, cleanup, render, screen } from '@testing-library/react'
import type { IssueHumanRequest } from '@wegent/collaboration'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import '@/i18n'
import { IssueHumanRequests } from './IssueHumanRequests'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('re-enables the answer after a refresh without a live Issue notification', async () => {
  vi.useFakeTimers()
  const answering: IssueHumanRequest = {
    id: 'question',
    project_id: 'project',
    issue_id: 'issue',
    root_comment_id: 'thread',
    runtime_device_id: 'remote',
    runtime_task_id: 'task',
    item_id: 'native-question',
    question: 'Which build should ship?',
    recipient_user_id: 7,
    recipient_name: 'Owner',
    blocks_progress: false,
    status: 'answering',
    version: 2,
    created_at: '2026-12-05T01:00:00Z',
    updated_at: '2026-12-05T01:01:00Z',
    answer_message_id: 'answer',
  }
  const reopened: IssueHumanRequest = {
    ...answering,
    status: 'pending',
    version: 3,
    answer_message_id: null,
    delivery_error: 'rejected',
  }
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [answering] })
    .mockResolvedValue({
      items: [reopened],
    })
  const services = {
    issueHumanRequestsApi: { list, inbox: vi.fn(), assign: vi.fn() },
  } as unknown as WorkbenchServices
  render(
    <IssueHumanRequests
      services={services}
      projectId="project"
      issueId="issue"
      store="backend"
      userId={7}
      members={[]}
    />
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(screen.getByTestId('request-user-input-custom-question')).toHaveAttribute(
    'contenteditable',
    'false'
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000)
  })
  expect(list).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('request-user-input-custom-question')).toHaveAttribute(
    'contenteditable',
    'true'
  )
  expect(screen.getByRole('status')).toBeVisible()
})
