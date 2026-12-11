import { renderHook, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { CloudLoopItem } from '@/api/deliveries'
import { useIssueActivityHistory } from './useIssueActivityHistory'

test('reuses authoritative empty history and reads missing history for a summary', async () => {
  const detail = {
    id: 'issue',
    version: 1,
    detail_loaded: true,
    status_history: [],
    assignment_history: [],
  } as CloudLoopItem
  const history = [
    {
      from_status: 'pending',
      to_status: 'completed',
      trigger: 'user_update',
      at: '2026-12-01T00:00:00Z',
    },
  ] as NonNullable<CloudLoopItem['status_history']>
  const getLoopItem = vi.fn(async () => ({ ...detail, status_history: history }))
  const api = { getLoopItem }
  const { result, rerender, unmount } = renderHook(
    ({ task }) => useIssueActivityHistory(task, task.status_history ?? [], true, api),
    { initialProps: { task: detail } }
  )
  try {
    expect(result.current.statusHistory).toEqual([])
    expect(result.current.loading).toBe(false)
    expect(getLoopItem).not.toHaveBeenCalled()

    rerender({ task: { ...detail, version: 2, detail_loaded: false } })
    await waitFor(() => expect(result.current.statusHistory).toEqual(history))
    expect(getLoopItem).toHaveBeenCalledExactlyOnceWith('issue')

    rerender({ task: { ...detail, version: 2 } })
    expect(result.current.statusHistory).toEqual([])
    expect(getLoopItem).toHaveBeenCalledTimes(1)
  } finally {
    unmount()
  }
})
