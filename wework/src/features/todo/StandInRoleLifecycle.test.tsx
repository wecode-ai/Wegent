import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type {
  PersonalAssistantAccount,
  PersonalAssistantDefinitionInput,
} from '@/api/personalAssistantAccount'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { StandInRoleLifecycle } from './StandInRoleLifecycle'
import { makeAccount } from './standInConnectionFixtures'

it.each([false, true])('retries pending stops (%s)', async startPending => {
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
  const assistantLifecycle = vi.fn(async (_userId: number, deviceId: string) => {
    if (deviceId === 'previous' && assistantLifecycle.mock.calls.length === 2)
      throw new Error('Previous executor is offline')
    return { roleId: definition.roleId, stopped: true }
  })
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
  await waitFor(() =>
    expect(account.definitions[0].stoppedDeviceIds).toEqual(['offline', 'current'])
  )
  expect(account.definitions[0].stopPending).toBe(true)
  expect(account.definitions[0].activationPendingDeviceIds).toEqual(['previous'])
  view.rerender(surface())
  await waitFor(() => expect(screen.getByTestId('stand-in-role-retry_stop')).toBeEnabled())
  fireEvent.click(screen.getByTestId('stand-in-role-retry_stop'))
  await waitFor(() => expect(account.definitions[0].stopPending).toBe(false))
  expect(account.definitions[0].stoppedDeviceIds).toEqual(['offline', 'current', 'previous'])
  expect(account.definitions[0].activationPendingDeviceIds).toEqual([])
  expect(assistantLifecycle.mock.calls.map(([, deviceId]) => deviceId)).toEqual([
    'current',
    'previous',
    'previous',
  ])
})
