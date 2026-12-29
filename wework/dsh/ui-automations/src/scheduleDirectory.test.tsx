import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import '@/i18n'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { notifyWorkbenchAutomationsChanged } from '@/features/workbench/workbenchCloudDataEvents'
import { AutomationsPage } from './AutomationsPage'
import { scheduleOwnerKey } from './contract'

it('isolates the same role and schedule ID on two devices when access changes during editing', async () => {
  const owner = { userId: 7, roleId: 'review' }
  const members = new Map(
    ['local', 'remote'].map(deviceId => {
      const member = { ...owner, deviceId, name: deviceId + ' reviewer' }
      return [scheduleOwnerKey(member), member] as const
    })
  )
  const calendar = (sourceDeviceId: string, name: string, userId = 7) => ({
    sourceDeviceId,
    name,
    id: 'weekly',
    enabled: true,
    prompt: 'Review open tasks',
    schedule: { type: 'cron', expression: '0 8 * * 1' },
    taskRequest: { standInOwner: { ...owner, userId }, standInCalendar: {} },
  })
  let items = [
    calendar('local', 'Local review'),
    calendar('remote', 'Remote review'),
    calendar('remote', 'Other account', 8),
  ]
  const listAutomationRuns = vi.fn().mockResolvedValue({ items: [] })
  const workbench = {
    state: { user: { id: 7 }, devices: [] },
    projectChat: { models: [] },
    services: { automationApi: { listAutomations: async () => ({ items }), listAutomationRuns } },
    refreshWorkLists: vi.fn(),
  } as unknown as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={workbench}>
      <AutomationsPage embedded scheduleDirectory={{ userId: 7, members }} />
    </WorkbenchContext.Provider>
  )
  await screen.findByText('Local review')
  expect(screen.queryByText('Other account')).toBeNull()
  const search = screen.getByTestId('automation-search-input')
  fireEvent.change(search, { target: { value: 'remote reviewer' } })
  expect(screen.queryByText('Local review')).toBeNull()
  fireEvent.click(screen.getByText('Remote review'))
  await waitFor(() =>
    expect(listAutomationRuns).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'weekly', sourceDeviceId: 'remote' })
    )
  )
  expect(screen.getByTestId('automation-schedule-owner')).toHaveTextContent('remote reviewer')
  items = items.slice(0, 1)
  await act(async () => notifyWorkbenchAutomationsChanged())
  expect(screen.queryByTestId('automation-detail-panel')).toBeNull()
  expect(screen.getByTestId('automation-detail-status')).toBeVisible()
  fireEvent.click(screen.getByTestId('automation-detail-retry'))
  expect(screen.getByTestId('automation-search-input')).toHaveValue('remote reviewer')
  fireEvent.click(screen.getByTestId('automation-clear-filters'))
  fireEvent.click(screen.getByText('Local review'))
  await waitFor(() =>
    expect(listAutomationRuns).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'weekly', sourceDeviceId: 'local' })
    )
  )
})
