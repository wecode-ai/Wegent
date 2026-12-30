import { runProjectDeletionBatches } from '@/features/projects/projectDeletionBatches'

describe('runProjectDeletionBatches', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('keeps a running Chat out of later rounds while retrying other tasks', async () => {
    jest.useFakeTimers()
    const deleteBatch = jest
      .fn()
      .mockResolvedValueOnce({
        deleted_task_ids: ['2'],
        failed_task_ids: ['3'],
        retained_chat_task_ids: ['1'],
      })
      .mockResolvedValueOnce({ deleted_task_ids: ['3'], failed_task_ids: [] })
    const onDeleted = jest.fn()
    const operation = runProjectDeletionBatches({
      taskIds: ['1', '2', '3'],
      stop: new AbortController().signal,
      isCurrent: () => true,
      deleteBatch,
      checkDeleted: jest.fn().mockResolvedValue([]),
      onDeleted,
      onProgress: jest.fn(),
    })

    await jest.advanceTimersByTimeAsync(5_000)
    await expect(operation).resolves.toMatchObject({
      deleted: 2,
      remaining: 1,
      retainedChat: 1,
      retrying: 0,
    })
    expect(deleteBatch.mock.calls).toEqual([
      [['1', '2', '3'], false],
      [['3'], false],
    ])
    expect(onDeleted.mock.calls).toEqual([[['2']], [['3']]])
  })
})
