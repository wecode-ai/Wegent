import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { config, mocks, resetMobileRuntimeMocks, workFor } from '@/hooks/mobileRuntimeTestFixtures'
import { useMobileRuntime, type MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { projectAssistantWork } from '@/services/assistantWorkOverview'
import type { ConversationItem } from '@/types/runtime'
import { createAssistantChat } from './AssistantSession'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@legendapp/list/keyboard', () => ({ useKeyboardChatComposerInset: () => ({}) }))
vi.mock('react-native-keyboard-controller', () => ({ KeyboardStickyView: 'KeyboardStickyView' }))
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }) }))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}))
vi.mock('./WorkbenchGlassControls', () => ({
  WorkbenchGlassButton: 'Button',
  WorkbenchGlassTitle: 'Title',
}))
vi.mock('./AssistantProfileForm', () => ({ AssistantAvatar: 'Avatar' }))
vi.mock('./ChatComposer', () => ({ ChatComposer: 'Composer' }))
vi.mock('./ConversationEdgeMask', () => ({ ConversationEdgeMask: 'EdgeMask' }))
vi.mock('./MessageList', () => ({ MessageList: 'Messages' }))

it('updates the active assistant project without restarting its transcript subscription', async () => {
  resetMobileRuntimeMocks()
  // The runtime fixture supplies AppState. Only the screen needs native layout primitives.
  vi.doMock('react-native', () => ({
    View: 'View',
    StyleSheet: { create: (styles: unknown) => styles },
  }))
  const { AssistantConversationScreen } = await import('./AssistantConversationScreen')
  const deviceId = 'app-record-11'
  const assistant = { id: '@primary', ownerId: 7, deviceId, name: 'Assistant' }
  const { draft } = createAssistantChat('chat', assistant)
  function inventory(key: string) {
    const workspace = workFor(deviceId).chats[0]!
    workspace.tasks[0]!.runtimeHandle = { origin: { initiatedBy: 'stand_in', userId: 7 } }
    const project = { key, name: key, stateDeviceId: deviceId }
    const work = {
      projects: [{ project, deviceWorkspaces: [workspace] }],
      chats: [],
      totalTasks: 1,
    }
    const item = projectAssistantWork([assistant], { work }, deviceId)[0]!.item
    return { item, work }
  }
  let runtime!: MobileRuntimeState
  function Screen(props: { item?: ConversationItem; active?: boolean; deviceAvailable?: boolean }) {
    runtime = useMobileRuntime(config, 7)
    return (
      <AssistantConversationScreen
        assistant={assistant}
        avatar={1}
        draft={draft}
        active
        deviceAvailable
        runtime={runtime}
        {...props}
        onBack={vi.fn()}
        onProfile={vi.fn()}
        onReport={vi.fn()}
        onSettings={vi.fn()}
        onModelPicker={vi.fn()}
        onAccepted={vi.fn()}
      />
    )
  }
  let renderer!: ReactTestRenderer
  const render = (screen: React.ReactElement) => act(async () => renderer.update(screen))
  await act(async () => {
    renderer = create(<Screen />)
  })
  try {
    const first = inventory('first')
    mocks.listWork.mockResolvedValue(first.work)
    await render(<Screen item={first.item} />)
    expect(runtime.selectedProject?.key).toBe('first')
    const next = inventory('next')
    mocks.listWork.mockClear().mockResolvedValue(next.work)
    await render(<Screen item={next.item} active={false} />)
    await render(<Screen item={next.item} deviceAvailable={false} />)
    expect(mocks.listWork).not.toHaveBeenCalled()
    await render(<Screen item={next.item} />)
    expect(runtime.selectedProject?.key).toBe('next')
    const latest = inventory('latest')
    mocks.listWork.mockResolvedValue(latest.work)
    await render(<Screen item={latest.item} />)
    expect(runtime.selectedProject?.key).toBe('latest')
    await render(<Screen item={first.item} />)
    expect(runtime.selectedProject?.key).toBe('latest')
    expect(mocks.listWork).toHaveBeenCalledTimes(2)
    expect(mocks.conversationSubscribe).toHaveBeenCalledOnce()
    expect(mocks.transcript).toHaveBeenCalledOnce()
  } finally {
    await act(() => renderer.unmount())
  }
})
