import { t } from 'i18next'
import { createAppShellSession } from './appShellSession'
import { createWorkbenchIdleMaintenance } from '@/features/idle-tasks/workbenchIdleMaintenance'

vi.mock('@/features/idle-tasks/workbenchIdleMaintenance', () => ({
  createWorkbenchIdleMaintenance: vi.fn(() => ({ setReady: vi.fn(), dispose: vi.fn() })),
}))

test('a route handoff retains window maintenance and applies readiness reported between subscriptions', async () => {
  const session = createAppShellSession()
  const input = {
    ownershipKey: 'owner',
    dshContext: null,
    t,
    isDesktop: false,
    isElectron: true,
    isMainWindow: true,
    isPopoutWindow: false,
    isLoading: false,
    path: '/',
    idleMaintenanceEligible: true,
    imPresence: { enabled: false, scopeKey: 'owner' },
  }
  const leave = session.subscribe(vi.fn(), input)
  const maintenance = vi.mocked(createWorkbenchIdleMaintenance).mock.results[0].value
  session.setWorkbenchStartupReady('owner', true)
  leave()
  session.setWorkbenchStartupReady('owner', false)
  const close = session.subscribe(vi.fn(), { ...input, path: '/todo' })
  await Promise.resolve()
  expect(maintenance.dispose).not.toHaveBeenCalled()
  expect(session.getSnapshot().workbenchStartupReady).toBe(false)
  expect(maintenance.setReady).toHaveBeenLastCalledWith(false)
  close()
  await Promise.resolve()
  expect(maintenance.dispose).toHaveBeenCalledOnce()
})
