import { act, fireEvent, render, screen } from '@testing-library/react'
import type { LoopItemChangedEvent } from '@wegent/chat-core'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { expect, test, vi } from 'vitest'
import type { StandInExecutorApi } from '@/api/standIn'
import en from '@/i18n/locales/en/common.json'
import zh from '@/i18n/locales/zh-CN/common.json'
import { ProjectCoordinationPanel } from './ProjectCoordinationPanel'

test.each([
  ['zh-CN', 9001, {}, '由你在另一台设备上处理', '当前设备'],
  [
    'en',
    9002,
    { 'internal-old-device': 'Studio Mac' },
    'Handled by another project member on Studio Mac',
    'Current device',
  ],
] as const)(
  'describes the binding and takeover destination in %s',
  async (lng, ownerId, devices, status, destination) => {
    const i18n = createInstance()
    await i18n.init({
      lng,
      resources: {
        en: { common: en },
        'zh-CN': { common: zh },
      },
    })
    const projectCoordination = vi.fn().mockResolvedValue({
      binding: {
        enabled: true,
        userId: ownerId,
        deviceId: 'internal-old-device',
        generation: 'bound',
      },
      canEnable: true,
      canStop: false,
    })

    render(
      <I18nextProvider i18n={i18n}>
        <ProjectCoordinationPanel
          api={{ projectCoordination } as unknown as StandInExecutorApi}
          userId={9001}
          deviceId="internal-current-device"
          localDeviceId="internal-current-device"
          deviceNamesById={devices}
          projectStore="local"
          projectId="project"
          groupId="group"
          onOpenIssue={vi.fn()}
        />
      </I18nextProvider>
    )

    expect(await screen.findByText(status)).toBeVisible()
    fireEvent.click(screen.getByTestId('project-coordination-enable'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(destination)
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/internal-|900[12]/)
    expect(projectCoordination).toHaveBeenCalledTimes(1)
  }
)

test('shows a dispatch failure and recovers through the existing check action', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { common: zh } } })
  const processing = {
    contextId: 'project:group',
    lastCheckAt: null,
    nextCheckAt: null,
    running: false,
    questions: {},
    error: null,
  }
  const projectProcessing = vi
    .fn()
    .mockResolvedValueOnce({ ...processing, running: true, dispatchFailed: true })
    .mockResolvedValue(processing)
  const projectCoordination = vi.fn().mockResolvedValue({
    binding: { enabled: true, userId: 9001, deviceId: 'current', generation: 'bound' },
    canEnable: true,
    canStop: true,
  })
  render(
    <I18nextProvider i18n={i18n}>
      <ProjectCoordinationPanel
        api={{ projectCoordination, projectProcessing } as unknown as StandInExecutorApi}
        userId={9001}
        deviceId="current"
        localDeviceId="current"
        deviceNamesById={{}}
        projectStore="local"
        projectId="project"
        groupId="group"
        onOpenIssue={vi.fn()}
      />
    </I18nextProvider>
  )

  expect(await screen.findByRole('alert')).toHaveTextContent('事项暂时无法派发')
  expect(screen.queryByText(/正在集中判断/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '现在查看' }))
  expect(await screen.findByText(/等待新的项目事件/)).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('refreshes only the current project on dispatch and ignores an older check response', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { common: zh } } })
  const processing = {
    contextId: 'project:group',
    lastCheckAt: null,
    nextCheckAt: null,
    running: true,
    questions: {},
    error: null,
  }
  let resolveCheck!: (value: typeof processing) => void
  const pendingCheck = new Promise<typeof processing>(resolve => {
    resolveCheck = resolve
  })
  const projectProcessing = vi
    .fn()
    .mockResolvedValueOnce(processing)
    .mockReturnValueOnce(pendingCheck)
    .mockResolvedValueOnce({ ...processing, running: false })
  const projectCoordination = vi.fn().mockResolvedValue({
    binding: { enabled: true, userId: 9001, deviceId: 'current', generation: 'bound' },
    canEnable: true,
    canStop: true,
  })
  let onItemChanged!: (event: LoopItemChangedEvent) => void
  const unsubscribe = vi.fn()
  const projectChatClient = {
    subscribeLoopItemChanges: async (listener: typeof onItemChanged) => {
      onItemChanged = listener
      return unsubscribe
    },
    dispose: vi.fn(),
  }
  const mounted = render(
    <I18nextProvider i18n={i18n}>
      <ProjectCoordinationPanel
        api={{ projectCoordination, projectProcessing } as unknown as StandInExecutorApi}
        projectChatClient={projectChatClient}
        userId={9001}
        deviceId="current"
        localDeviceId="current"
        deviceNamesById={{}}
        projectStore="cloud"
        projectId="project"
        groupId="group"
        onOpenIssue={vi.fn()}
      />
    </I18nextProvider>
  )

  expect(await screen.findByText(/正在集中判断/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '现在查看' }))
  const dispatch = {
    projectId: 'project',
    itemId: 'issue',
    version: 2,
    reason: 'project_coordination_dispatch',
  }
  act(() => onItemChanged({ ...dispatch, projectId: 'other' }))
  act(() => onItemChanged({ ...dispatch, reason: 'runtime_status' }))
  expect(projectProcessing).toHaveBeenCalledTimes(2)
  act(() => onItemChanged(dispatch))
  expect(await screen.findByText(/等待新的项目事件/)).toBeVisible()
  await act(async () => resolveCheck(processing))
  expect(screen.queryByText(/正在集中判断/)).toBeNull()

  mounted.unmount()
  act(() => onItemChanged(dispatch))
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(projectProcessing).toHaveBeenCalledTimes(3)
})
