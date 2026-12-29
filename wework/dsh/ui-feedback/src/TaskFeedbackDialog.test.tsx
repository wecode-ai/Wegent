import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { TaskFeedbackDialog } from './TaskFeedbackDialog'
import { feedbackApi, type FeedbackDestination } from './feedbackApi'

vi.mock('./openFeedbackRepairChat', () => ({ openFeedbackRepairChat: vi.fn() }))
vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: async () => ({
    stagingId: 'stage',
    reportId: 'report',
    entries: [],
    skipped: [],
    warnings: [],
  }),
}))

test('a second click from Review cannot submit when the destination resolves between clicks', async () => {
  let resolveDestination!: (destination: FeedbackDestination) => void
  const destination = new Promise<FeedbackDestination>(resolve => {
    resolveDestination = resolve
  })
  vi.spyOn(feedbackApi, 'destination').mockReturnValue(destination)
  const submit = vi
    .spyOn(feedbackApi, 'submit')
    .mockResolvedValue({ state: 'unknown', report_id: 'report' })
  render(
    <TaskFeedbackDialog
      open
      hasActiveTask={false}
      getTaskContext={async () => ({})}
      onClose={() => {}}
    />
  )
  fireEvent.click(screen.getByTestId('task-feedback-manual-button'))
  fireEvent.change(screen.getByTestId('task-feedback-note'), {
    target: { value: 'Something broke' },
  })
  fireEvent.click(screen.getByTestId('task-feedback-export-button'), { detail: 1 })
  expect(await screen.findByTestId('task-feedback-confirm-button')).toBeEnabled()
  await act(async () => {
    resolveDestination({
      state: 'configured',
      project_id: '1',
      destination_id: 'target',
      host: 'preview.example',
      accepts_bundle: true,
    })
  })
  const send = screen.getByTestId('task-feedback-submit-button')
  fireEvent.click(send, { detail: 2 })
  expect(submit).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.click(send, { detail: 1 })
  })
  expect(submit).toHaveBeenCalledTimes(1)
})
