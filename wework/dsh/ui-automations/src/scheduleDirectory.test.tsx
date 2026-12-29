import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import '@/i18n'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { notifyWorkbenchAutomationsChanged } from '@/features/workbench/workbenchCloudDataEvents'
import { AutomationsPage } from './AutomationsPage'
import { scheduleOwnerKey } from './contract'

const owner = { userId: 7, roleId: 'review' }
const calendar = (sourceDeviceId: string, name: string, userId = 7) => ({
  sourceDeviceId,
  name,
  id: 'weekly',
  enabled: true,
  prompt: 'Review open tasks',
  schedule: { type: 'cron', expression: '0 8 * * 1' },
  taskRequest: { standInOwner: { ...owner, userId }, standInCalendar: {} },
})

it('isolates the same role and schedule ID on two devices when access changes during editing', async () => {
  const members = new Map(
    ['local', 'remote'].map(deviceId => {
      const member = { ...owner, deviceId, name: deviceId + ' reviewer' }
      return [scheduleOwnerKey(member), member] as const
    })
  )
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
  const view = (incomplete: boolean) => (
    <WorkbenchContext.Provider value={workbench}>
      <AutomationsPage
        embedded
        scheduleDirectory={{
          userId: 7,
          members: incomplete ? new Map() : members,
          deviceIds: incomplete ? [] : ['local', 'remote'],
        }}
        directoryIncomplete={incomplete}
      />
    </WorkbenchContext.Provider>
  )
  const { rerender } = render(view(true))
  await waitFor(() => expect(screen.queryByTestId('automations-loading')).toBeNull())
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByTestId('automation-suggestions')).toBeNull()
  rerender(view(false))
  await screen.findByText('Local review')
  expect(screen.queryByText('Other account')).toBeNull()
  fireEvent.click(screen.getByTestId('automation-owner-filter'))
  fireEvent.click(await screen.findByTestId('automation-owner-option-1'))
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
  rerender(view(true))
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(view(false))
  expect(screen.getByTestId('automation-schedule-owner')).toHaveTextContent('remote reviewer')
  items = items.slice(0, 1)
  await act(async () => notifyWorkbenchAutomationsChanged())
  expect(screen.queryByTestId('automation-detail-panel')).toBeNull()
  expect(screen.getByTestId('automation-detail-status')).toBeVisible()
  fireEvent.click(screen.getByTestId('automation-detail-retry'))
  expect(screen.getByTestId('automation-owner-filter')).toHaveTextContent('remote reviewer')
  expect(screen.getByTestId('automation-search-input')).toHaveValue('remote reviewer')
  fireEvent.click(screen.getByTestId('automation-clear-filters'))
  fireEvent.click(screen.getByText('Local review'))
  await waitFor(() =>
    expect(listAutomationRuns).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'weekly', sourceDeviceId: 'local' })
    )
  )
})

it('dismisses only the current failed calendar read and lets an empty calendar retry', async () => {
  const listAutomations = vi.fn().mockResolvedValue({ items: [], failed: true })
  const workbench = {
    state: { user: { id: 7 }, devices: [] },
    projectChat: { models: [] },
    services: { automationApi: { listAutomations } },
  } as unknown as WorkbenchContextValue
  render(
    <WorkbenchContext.Provider value={workbench}>
      <AutomationsPage
        embedded
        standInOwner={owner}
        standInDeviceId="remote"
        scheduleOwnerName="Reviewer"
      />
    </WorkbenchContext.Provider>
  )
  await screen.findByRole('alert')
  fireEvent.click(screen.getByTestId('automation-error-close'))
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => notifyWorkbenchAutomationsChanged())
  listAutomations.mockResolvedValue({ items: [calendar('remote', 'Recovered schedule')] })
  fireEvent.click(await screen.findByTestId('automation-error'))
  expect(await screen.findByText('Recovered schedule')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})
