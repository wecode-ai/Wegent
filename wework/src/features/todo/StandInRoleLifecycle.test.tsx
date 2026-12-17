import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type {
  PersonalAssistantAccount,
  PersonalAssistantDefinitionInput,
} from '@/api/personalAssistantAccount'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { StandInRoleLifecycle } from './StandInRoleLifecycle'
import { makeAccount } from './standInConnectionFixtures'

it.each([false, true])(
  'reconciles offline devices on start without asking for a second stop (%s)',
  async startPending => {
    const initial = makeAccount('current', '0')
    const definition = {
      ...initial.definitions[0],
      executionDeviceHistory: ['previous', 'offline'],
      stoppedDeviceIds: ['offline'],
      activationPendingDeviceIds: ['previous'],
      startPending,
    }
    let account: PersonalAssistantAccount = { ...initial, definitions: [definition] }
    const updateDefinitions = vi.fn(
      async (revision: string, definitions: PersonalAssistantDefinitionInput[]) => {
        expect(revision).toBe(account.revision)
        account = {
          ...account,
          revision: String(Number(account.revision) + 1),
          definitions: [{ ...account.definitions[0], ...definitions[0] }],
        }
        return account
      }
    )
    let finishStop!: () => void
    const stopReceipt = new Promise<void>(resolve => {
      finishStop = resolve
    })
    const assistantLifecycle = vi.fn(
      async (_userId: number, deviceId: string, _roleId: string, operation: string) => {
        if (deviceId === 'current' && assistantLifecycle.mock.calls.length === 1) {
          await stopReceipt
          throw new Error('Current executor is offline')
        }
        return { roleId: definition.roleId, stopped: operation === 'stopAssistant' }
      }
    )
    const services = {
      personalAssistantAccountApi: { get: async () => account, updateDefinitions },
      standInApi: { assistantLifecycle },
    } as unknown as WorkbenchServices
    const surface = () => (
      <StandInRoleLifecycle
        definition={account.definitions[0]}
        userId={1}
        localDeviceId="local"
        devices={[]}
        services={services}
        publishAccount={() => {}}
      />
    )

    const view = render(surface())
    if (startPending) expect(screen.getByTestId('stand-in-role-retry_start')).toBeEnabled()
    fireEvent.click(screen.getByTestId('stand-in-role-stop'))
    fireEvent.click(screen.getByTestId('stand-in-role-stop-confirm'))
    await waitFor(() => expect(account.definitions[0].stopped).toBe(true))
    expect(account.definitions[0].stopPending).toBe(true)
    view.unmount()
    render(surface())
    expect(screen.queryByTestId('stand-in-role-retry_stop')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(await screen.findByTestId('stand-in-role-start'))
    finishStop()
    await waitFor(() => expect(account.definitions[0].stopped).toBe(false))
    await waitFor(() => expect(account.definitions[0].activationPendingDeviceIds).toEqual([]))
    expect(account.definitions[0].startPending).toBe(false)
    expect(account.definitions[0].stopPending).toBe(false)
    expect(account.definitions[0].stoppedDeviceIds).toEqual(['offline', 'previous'])
    expect(assistantLifecycle.mock.calls.map(([, deviceId, , op]) => [deviceId, op])).toEqual([
      ['current', 'stopAssistant'],
      ['previous', 'stopAssistant'],
      ['current', 'stopAssistant'],
      ['current', 'startAssistant'],
    ])
  }
)
