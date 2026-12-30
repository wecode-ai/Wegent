import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useRuntimePermissionPreference } from '@/hooks/useRuntimePermissionPreference'
import { ConversationScreen } from './ConversationScreen'
import { runtimeProjectWorkKey } from '../../../packages/chat-core/src/runtime-project'
import {
  worktreeCapability,
  worktreeDevice,
  worktreePreflight,
  worktreeWorkspace,
} from '@/testing/worktreeFixtures'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const environment = vi.hoisted(() => ({
  focused: true,
  platform: 'android',
  backHandlers: new Set<() => boolean>(),
  composerInset: { value: 0 },
  gestureEnabled: true,
  alert: vi.fn(),
}))

const store = vi.hoisted(() => {
  const values = new Map<string, string>()
  return {
    values,
    getItemAsync: vi.fn(async (key: string) => values.get(key) ?? null),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      values.set(key, value)
    }),
  }
})
vi.mock('expo-secure-store', () => ({ ...store, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device' }))

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react')
  return {
    useIsFocused: () => environment.focused,
    useNavigation: () => ({
      setOptions: (options: { gestureEnabled?: boolean }) => {
        environment.gestureEnabled = options.gestureEnabled ?? true
      },
    }),
    useFocusEffect: (effect: () => void | (() => void)) =>
      useEffect(() => (environment.focused ? effect() : undefined), [effect, environment.focused]),
  }
})
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    addEventListener: () => ({ remove: vi.fn() }),
    isReduceMotionEnabled: async () => false,
  },
  Alert: {
    alert: (...args: unknown[]) => environment.alert(...args),
  },
  Animated: {
    Value: class {
      stopAnimation() {}
      setValue() {}
      interpolate() {
        return 0
      }
    },
    timing: () => ({
      start: (complete?: (result: { finished: boolean }) => void) => complete?.({ finished: true }),
      stop: () => {},
    }),
    View: 'AnimatedView',
  },
  Easing: { in: (value: unknown) => value, out: (value: unknown) => value, cubic: 'cubic' },
  BackHandler: {
    addEventListener: (_event: string, handler: () => boolean) => {
      environment.backHandlers.add(handler)
      return { remove: () => environment.backHandlers.delete(handler) }
    },
  },
  Keyboard: { dismiss: vi.fn() },
  Modal: 'Modal',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  TextInput: 'TextInput',
  Platform: {
    get OS() {
      return environment.platform
    },
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Text: 'Text',
  useTheme: () => ({ dark: false, colors: {} }),
}))
vi.mock('./errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 16 }),
}))
vi.mock('./ChatComposer', async () => {
  const { createElement, useState } = await import('react')
  return {
    ChatComposer: (props: { onSelectModel: () => void }) => {
      const [draft, setDraft] = useState('')
      return createElement('Composer', { ...props, draft, onChangeText: setDraft })
    },
  }
})
vi.mock('./ConversationEdgeMask', () => ({ ConversationEdgeMask: 'EdgeMask' }))
vi.mock('./ConversationChangesPill', () => ({ ConversationChangesPill: 'ChangesPill' }))
vi.mock('./ConversationAgentsPill', () => ({ ConversationAgentsPill: 'AgentsPill' }))
vi.mock('./ConversationHeader', () => ({
  ConversationHeader: 'Header',
  CONVERSATION_HEADER_HEIGHT: 44,
}))
vi.mock('./ConversationMenu', () => ({ ConversationMenu: 'ConversationMenu' }))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardGestureArea: 'KeyboardGestureArea',
  KeyboardStickyView: 'KeyboardStickyView',
}))
vi.mock('@legendapp/list/keyboard', () => ({
  useKeyboardChatComposerInset: () => ({
    contentInsetEndAdjustment: environment.composerInset,
    onComposerLayout: (event: { nativeEvent: { layout: { height: number } } }) => {
      environment.composerInset.value = event.nativeEvent.layout.height
    },
  }),
}))
vi.mock('./MessageList', async () => {
  const { createElement } = await import('react')
  return {
    MessageList: (props: { configuration?: React.ReactElement }) =>
      createElement('MessageList', props, props.configuration),
  }
})
vi.mock('./QuickModelSelector', () => ({
  QuickModelDismissLayer: 'QuickDismiss',
  QuickModelSelector: 'QuickSelector',
}))

describe('conversation keyboard layout and model navigation', () => {
  let renderer: ReactTestRenderer
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    store.values.clear()
    vi.clearAllMocks()
    environment.focused = true
    environment.platform = 'android'
    environment.backHandlers.clear()
    environment.composerInset.value = 0
    environment.gestureEnabled = true
  })

  const props = (): React.ComponentProps<typeof ConversationScreen> => ({
    api: {
      getSubagentTranscript: vi.fn(),
      getWorktreeCapabilities: vi.fn(async ({ deviceId }) => ({
        success: true,
        deviceId,
        runtimeWorktrees: worktreeCapability,
      })),
      preflightWorkspace: vi.fn(async ({ deviceId }) => worktreePreflight({ deviceId })),
      listWorkspaceGitBranches: vi.fn(async () => ['main', 'feature/mobile']),
    },
    onComposerFocusHandled: vi.fn(),
    currentAddress: null,
    currentTitle: '',
    devices: [],
    entryRevision: 0,
    beforeCursor: null,
    historyLoaded: false,
    isNew: true,
    loading: false,
    loadingMoreMessagesBefore: false,
    messages: [],
    model: null,
    modelOptions: {},
    permissionMode: 'workspace-write',
    selectedDeviceId: null,
    selectedProjectName: null,
    selectedProjectId: null,
    backendSession: 'backend-a',
    selectedWorkspace: null,
    running: false,
    sending: false,
    stopping: false,
    workspaces: [],
    onBack: vi.fn(),
    onLoadApps: vi.fn(),
    onLoadMoreMessagesBefore: vi.fn(),
    onRefreshConversation: vi.fn(),
    refreshingConversation: false,
    conversationActions: {
      threadId: null,
      canPin: false,
      pinned: false,
      onPin: vi.fn(),
      onRename: vi.fn(),
      onArchive: vi.fn(),
      onSettings: vi.fn(),
    },
    onNewConversation: vi.fn(),
    onOpenAdvancedModel: vi.fn(),
    onSelectDevice: vi.fn(),
    onSelectModel: vi.fn(),
    onSelectPermissionMode: vi.fn(),
    onSelectWorkspace: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onUploadAttachment: vi.fn(),
  })
  const composer = () => renderer.root.findByType('Composer' as never)
  const quick = () => renderer.root.findAllByType('QuickSelector' as never)

  const projectProps = () => ({
    ...props(),
    devices: [worktreeDevice],
    selectedDeviceId: 'cloud',
    selectedWorkspace: { ...worktreeWorkspace, id: 22 },
    selectedProjectId: 7,
    selectedProjectName: 'Repository',
  })

  it('waits for workspace confirmation before offering a new conversation on another device', async () => {
    const current = {
      ...projectProps(),
      isNew: false,
      selectedWorkspace: null,
      selectedProjectId: null,
      selectedProjectName: null,
    }
    await act(() => {
      renderer = create(<ConversationScreen {...current} workspacePending />)
    })
    const header = () => renderer.root.findByType('Header' as never)
    expect(header().props.canCreateConversation).toBe(false)
    await act(() => renderer.update(<ConversationScreen {...projectProps()} isNew={false} />))
    expect(header().props.canCreateConversation).toBe(true)
  })

  it('selects only the current project when two projects share a directory', async () => {
    const handlers = projectProps()
    const workspaces = [6, 7].map(id => ({
      projectName: 'Project ' + id,
      projectWork: {
        project: { id: 7, key: 'project-' + id, name: 'Project ' + id },
        deviceWorkspaces: [handlers.selectedWorkspace],
      },
      workspace: handlers.selectedWorkspace,
    }))
    await act(() => {
      renderer = create(
        <ConversationScreen
          {...handlers}
          selectedProjectWorkKey={runtimeProjectWorkKey(workspaces[1]!.projectWork)}
          workspaces={workspaces}
        />
      )
    })
    await press('new-chat-project')
    const rows = renderer.root.findAll(
      item =>
        item.props.accessibilityRole === 'button' &&
        item.props.testID?.startsWith('new-chat-choice-') &&
        item.props.testID !== 'new-chat-choice-standalone-chat' &&
        item.props.accessibilityState?.selected !== undefined
    )
    expect(rows.map(row => row.props.accessibilityState.selected)).toEqual([false, true])
    await act(() => rows[1]!.props.onPress())
    expect(handlers.onSelectWorkspace).toHaveBeenCalledWith(
      handlers.selectedWorkspace,
      workspaces[1]!.projectWork.project
    )
  })

  it('keeps worktree checks scoped to a focused workspace while switching project preferences', async () => {
    const handlers = projectProps()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    for (const id of [7, 8, 7, 8, 7]) {
      await act(() => renderer.update(<ConversationScreen {...handlers} selectedProjectId={id} />))
    }
    expect(handlers.api.getWorktreeCapabilities).toHaveBeenCalledOnce()
    expect(handlers.api.preflightWorkspace).toHaveBeenCalledOnce()
    environment.focused = false
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    let complete!: (value: ReturnType<typeof worktreePreflight>) => void
    vi.mocked(handlers.api.preflightWorkspace).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          complete = resolve
        })
    )
    environment.focused = true
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    expect(handlers.api.preflightWorkspace).toHaveBeenCalledTimes(2)
    const branch = () => renderer.root.findByProps({ testID: 'new-chat-branch' }).props.label
    expect(branch()).toBe('main')
    await act(() => complete(worktreePreflight({ currentBranch: 'release' })))
    expect(branch()).toBe('release')
    await act(() => renderer.update(<ConversationScreen {...handlers} backendSession="another" />))
    expect(handlers.api.preflightWorkspace).toHaveBeenCalledTimes(3)
  })

  it('shows the original failed worktree check in its selector and permits an explicit retry', async () => {
    const handlers = projectProps()
    const failure = new Error('Remote control is disabled for this app device')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(handlers.api.getWorktreeCapabilities).mockRejectedValueOnce(failure)
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    const notice = renderer.root.findByProps({ testID: 'work-mode-worktree-error' })
    expect(notice.props.error).toBe(failure)
    await act(() => notice.props.onRetry())
    expect(handlers.api.getWorktreeCapabilities).toHaveBeenCalledTimes(2)
    expect(renderer.root.findAllByProps({ testID: 'work-mode-worktree-error' })).toHaveLength(0)
    expect(renderer.root.findByProps({ testID: 'new-chat-choice-worktree' }).props.disabled).toBe(
      false
    )
    log.mockRestore()
  })
  const press = async (testID: string) => {
    await act(() => renderer.root.findByProps({ testID }).props.onPress())
  }

  it('creates a worktree from a searched starting branch and resets configuration when the workspace changes', async () => {
    const handlers = projectProps()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    expect(handlers.api.listWorkspaceGitBranches).toHaveBeenCalledExactlyOnceWith(
      'cloud',
      '/workspace/repo'
    )
    await act(() =>
      renderer.root.findByProps({ testID: 'new-chat-branch-search' }).props.onChangeText('ftmb')
    )
    expect(renderer.root.findAllByProps({ testID: 'new-chat-branch-choice-main' })).toHaveLength(0)
    await press('new-chat-branch-choice-feature/mobile')
    expect(handlers.api.preflightWorkspace).toHaveBeenLastCalledWith({
      deviceId: 'cloud',
      sourcePath: '/workspace/repo',
      ref: 'feature/mobile',
    })
    const options = { attachmentIds: [], attachments: [], pursueGoal: false }
    await act(() => composer().props.onSend('Inspect changes', options))
    expect(handlers.onSend).toHaveBeenLastCalledWith('Inspect changes', {
      ...options,
      executionMode: 'git_worktree',
      worktreeBranch: 'feature/mobile',
    })
    await act(() =>
      renderer.update(
        <ConversationScreen
          {...handlers}
          selectedWorkspace={{ ...worktreeWorkspace, workspacePath: '/workspace/other' }}
        />
      )
    )
    expect(renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label).toBe(
      '在本地工作'
    )
    await act(() => composer().props.onSend('Use other repository', options))
    expect(handlers.onSend).toHaveBeenLastCalledWith('Use other repository', {
      ...options,
      executionMode: 'current_workspace',
    })
  })

  it('restores a saved branch only for its account, project and workspace after remount', async () => {
    const handlers = projectProps()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    await press('new-chat-branch-choice-feature/mobile')
    await act(() => renderer.unmount())
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} backendSession="backend-b" />)
    })
    const mode = () => renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label
    const branch = () => renderer.root.findByProps({ testID: 'new-chat-branch' }).props.label
    expect(mode()).toBe('在本地工作')
    await act(() => renderer.update(<ConversationScreen {...handlers} selectedProjectId={8} />))
    expect(mode()).toBe('在本地工作')
    await act(() =>
      renderer.update(
        <ConversationScreen
          {...handlers}
          selectedWorkspace={{ ...handlers.selectedWorkspace, id: 23 }}
        />
      )
    )
    expect(mode()).toBe('在本地工作')
    vi.mocked(handlers.api.preflightWorkspace).mockClear()
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    expect(mode()).toBe('新建工作树')
    expect(branch()).toBe('feature/mobile')
    expect(handlers.api.preflightWorkspace).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'cloud',
      sourcePath: '/workspace/repo',
      ref: 'feature/mobile',
    })
    expect(handlers.api.listWorkspaceGitBranches).toHaveBeenCalledTimes(1)
    await press('new-chat-work-mode')
    await press('new-chat-choice-local')
    expect(branch()).toBe('main')
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    expect(branch()).toBe('feature/mobile')
  })

  it('ignores a late restore from a different project and cannot send with an unresolved mode', async () => {
    const handlers = projectProps()
    let resolve!: (value: string) => void
    store.getItemAsync.mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    expect(handlers.api.preflightWorkspace).not.toHaveBeenCalled()
    await act(() => composer().props.onSend('Wait for the choice', {}))
    expect(handlers.onSend).not.toHaveBeenCalled()
    await act(() => renderer.update(<ConversationScreen {...handlers} selectedProjectId={8} />))
    await act(() =>
      resolve(JSON.stringify({ executionMode: 'git_worktree', worktreeBranch: 'other' }))
    )
    expect(renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label).toBe(
      '在本地工作'
    )
    expect(handlers.api.preflightWorkspace).toHaveBeenCalledTimes(1)
  })

  it('keeps an explicit choice after a save failure and permits retrying the current selection', async () => {
    const handlers = projectProps()
    store.getItemAsync.mockResolvedValueOnce('invalid')
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await act(() => composer().props.onSend('No implicit fallback', {}))
    expect(handlers.onSend).not.toHaveBeenCalled()
    const failure = new Error('Storage unavailable')
    store.setItemAsync.mockRejectedValueOnce(failure)
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    const notice = renderer.root.findByProps({ testID: 'new-chat-preference-error' })
    expect(notice.props.error).toBe(failure)
    expect(renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label).toBe(
      '新建工作树'
    )
    await act(() => notice.props.onRetry())
    expect(renderer.root.findAllByProps({ testID: 'new-chat-preference-error' })).toHaveLength(0)
    expect(JSON.parse([...store.values.values()][0])).toEqual({
      executionMode: 'git_worktree',
      worktreeBranch: null,
    })
  })

  it('restores the latest choice while the first write is pending and skips superseded writes', async () => {
    const handlers = projectProps()
    let finish!: () => void
    store.setItemAsync.mockImplementationOnce(
      () =>
        new Promise(done => {
          finish = done
        })
    )
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    await press('new-chat-branch-choice-feature/mobile')
    await press('new-chat-work-mode')
    await press('new-chat-choice-local')
    await act(() => renderer.unmount())
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    expect(store.getItemAsync).toHaveBeenCalledTimes(1)
    expect(renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label).toBe(
      '在本地工作'
    )
    await act(() => finish())
    expect(store.setItemAsync).toHaveBeenCalledTimes(2)
    expect(JSON.parse([...store.values.values()][0])).toEqual({
      executionMode: 'current_workspace',
      worktreeBranch: 'feature/mobile',
    })
  })

  it('keeps worktree mode separate from an optional current-branch override', async () => {
    const handlers = projectProps()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    await press('new-chat-branch-choice-main')
    const options = { attachmentIds: [], attachments: [], pursueGoal: false }
    await act(() => composer().props.onSend('Use HEAD', options))
    expect(handlers.onSend).toHaveBeenCalledExactlyOnceWith('Use HEAD', {
      ...options,
      executionMode: 'git_worktree',
    })
    await act(() => renderer.update(<ConversationScreen {...handlers} entryRevision={1} />))
    expect(renderer.root.findByProps({ testID: 'new-chat-work-mode' }).props.label).toBe(
      '新建工作树'
    )
    expect(renderer.root.findByProps({ testID: 'new-chat-branch' }).props.label).toBe('main')
  })

  it('allows selecting another branch after a previously listed starting ref becomes invalid', async () => {
    const handlers = projectProps()
    vi.mocked(handlers.api.preflightWorkspace).mockImplementation(async input =>
      worktreePreflight(
        input.ref === 'feature/mobile'
          ? {
              errorCode: 'worktree_ref_not_found',
              error: 'Git ref was not found',
              refValid: false,
              writable: false,
            }
          : {}
      )
    )
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    await press('new-chat-branch-choice-feature/mobile')
    expect(renderer.root.findByProps({ testID: 'new-chat-branch' }).props.disabled).toBe(false)
    expect(
      renderer.root.findByProps({ testID: 'new-chat-worktree-error' }).props.error.errorCode
    ).toBe('worktree_ref_not_found')
    await act(() =>
      composer().props.onSend('Use removed ref', {
        attachmentIds: [],
        attachments: [],
        pursueGoal: false,
      })
    )
    expect(handlers.onSend).not.toHaveBeenCalled()
    await press('new-chat-branch')
    await press('new-chat-branch-choice-main')
    await act(() =>
      composer().props.onSend('Use current ref', {
        attachmentIds: [],
        attachments: [],
        pursueGoal: false,
      })
    )
    expect(handlers.onSend).toHaveBeenCalledWith(
      'Use current ref',
      expect.objectContaining({ executionMode: 'git_worktree' })
    )
  })

  it('offers worktree mode when preflight succeeds without a named current branch', async () => {
    const handlers = projectProps()
    vi.mocked(handlers.api.preflightWorkspace).mockResolvedValue(
      worktreePreflight({ currentBranch: null })
    )
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    expect(renderer.root.findByProps({ testID: 'new-chat-choice-worktree' }).props.disabled).toBe(
      false
    )
    await press('new-chat-choice-worktree')
    expect(renderer.root.findByProps({ testID: 'new-chat-branch' }).props.label).toBe('选择分支')
    await act(() =>
      composer().props.onSend('Use HEAD', { attachmentIds: [], attachments: [], pursueGoal: false })
    )
    expect(handlers.onSend).toHaveBeenCalledWith(
      'Use HEAD',
      expect.objectContaining({ executionMode: 'git_worktree' })
    )
  })

  it('keeps branch failures in the selector and permits explicit retry and an empty search', async () => {
    const handlers = projectProps()
    const failure = new Error('Branch read failed')
    vi.mocked(handlers.api.listWorkspaceGitBranches).mockRejectedValueOnce(failure)
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    await press('new-chat-choice-worktree')
    await press('new-chat-branch')
    const notice = renderer.root.findByProps({ testID: 'new-chat-branches-error' })
    expect(notice.props.error).toBe(failure)
    expect(handlers.onSend).not.toHaveBeenCalled()
    await act(() => notice.props.onRetry())
    expect(renderer.root.findAllByProps({ testID: 'new-chat-branches-error' })).toHaveLength(0)
    await act(() =>
      renderer.root
        .findByProps({ testID: 'new-chat-branch-search' })
        .props.onChangeText('no-matching-branch')
    )
    expect(renderer.root.findByProps({ testID: 'new-chat-branches-empty' })).toBeDefined()
  })

  it('shows the preflight reason while leaving current-workspace execution available', async () => {
    const handlers = projectProps()
    vi.mocked(handlers.api.preflightWorkspace).mockResolvedValue(
      worktreePreflight({ gitRepository: false })
    )
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await press('new-chat-work-mode')
    const worktree = renderer.root.findByProps({ testID: 'new-chat-choice-worktree' })
    expect(worktree.props.disabled).toBe(true)
    expect(
      worktree
        .findAllByType('Text' as never)
        .some(node => node.props.children === '当前工作区不是 Git 仓库。')
    ).toBe(true)
    await act(() =>
      composer().props.onSend('Use workspace', {
        attachmentIds: [],
        attachments: [],
        pursueGoal: false,
      })
    )
    expect(handlers.onSend).toHaveBeenCalledWith(
      'Use workspace',
      expect.objectContaining({ executionMode: 'current_workspace' })
    )
  })

  it('permits composer focus only on the active page with no covering selector', async () => {
    const handlers = props()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    expect(composer().props.active).toBe(true)
    expect(composer().props.onFocusRequestHandled).toBe(handlers.onComposerFocusHandled)
    environment.focused = false
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    expect(composer().props.active).toBe(false)
    environment.focused = true
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    await act(() => composer().props.onSelectModel())
    expect(composer().props.active).toBe(false)
    await act(() => renderer.root.findByType('QuickDismiss' as never).props.onDismiss())
    expect(composer().props.active).toBe(true)
    await act(() => renderer.root.findByProps({ testID: 'new-chat-device' }).props.onPress())
    expect(composer().props.active).toBe(false)
  })

  it('disables the native back gesture only while the quick model selector is open', async () => {
    const handlers = props()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    expect(environment.gestureEnabled).toBe(true)

    await act(() => composer().props.onSelectModel())
    expect(environment.gestureEnabled).toBe(false)

    await act(() => renderer.root.findByType('QuickDismiss' as never).props.onDismiss())
    expect(environment.gestureEnabled).toBe(true)
  })

  it('consumes back to close only the quick layer and keeps the composer draft mounted', async () => {
    const handlers = props()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    expect(environment.backHandlers.size).toBe(0)
    await act(() => composer().props.onChangeText('Keep this draft'))
    await act(() => composer().props.onSelectModel())
    expect(quick()).toHaveLength(1)
    let consumed = false
    await act(() => {
      consumed = [...environment.backHandlers][0]!()
    })
    expect(consumed).toBe(true)
    expect(quick()).toHaveLength(0)
    expect(composer().props.draft).toBe('Keep this draft')
    expect(handlers.onBack).not.toHaveBeenCalled()
    expect(environment.backHandlers.size).toBe(0)
  })

  it('does not intercept back for an unfocused screen or the advanced navigation modal', async () => {
    const handlers = props()
    await act(() => {
      renderer = create(<ConversationScreen {...handlers} />)
    })
    await act(() => composer().props.onSelectModel())
    expect(environment.backHandlers.size).toBe(1)
    environment.focused = false
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    expect(environment.backHandlers.size).toBe(0)
    environment.focused = true
    await act(() => renderer.update(<ConversationScreen {...handlers} />))
    expect(environment.backHandlers.size).toBe(1)
    await act(() => quick()[0]!.props.onOpenAdvanced())
    expect(handlers.onOpenAdvancedModel).toHaveBeenCalledOnce()
    expect(environment.backHandlers.size).toBe(0)
  })

  it('does not register Android handlers on iOS', async () => {
    environment.platform = 'ios'
    await act(() => {
      renderer = create(<ConversationScreen {...props()} />)
    })
    await act(() => composer().props.onSelectModel())
    expect(quick()).toHaveLength(1)
    expect(environment.backHandlers.size).toBe(0)
  })

  async function measureComposer(height: number) {
    const dock = renderer.root.findByProps({ testID: 'conversation-composer-dock' })
    const list = renderer.root.findByType('MessageList' as never)
    const gesture = renderer.root.findByType('KeyboardGestureArea' as never)
    await act(() => dock.props.onLayout({ nativeEvent: { layout: { height } } }))
    expect(list.props.contentInsetEndAdjustment.value).toBe(height)
    expect(dock.props.offset.opened).toBe(list.props.keyboardOffset)
    if (environment.platform === 'ios') {
      expect(gesture.props.textInputNativeID).toBeUndefined()
      expect(gesture.props.offset).toBeUndefined()
    } else {
      expect(gesture.props.offset).toBe(height)
    }
  }

  it.each(['ios', 'android'])('reserves the measured composer once on %s', async platform => {
    environment.platform = platform
    await act(() => {
      renderer = create(<ConversationScreen {...props()} isNew={false} />)
    })
    const dock = renderer.root.findByProps({ testID: 'conversation-composer-dock' })
    const list = renderer.root.findByType('MessageList' as never)
    const header = renderer.root.findByType('Header' as never)
    const topMask = renderer.root.findByProps({ edge: 'top' })
    const previousInset = list.props.topInset
    await act(() => header.props.onLayout({ nativeEvent: { layout: { height: 68 } } }))
    expect(list.props.topInset - previousInset).toBe(24)
    expect(topMask.props.height).toBe(list.props.topInset)
    expect(list.props.keyboardOffset).toBe(16)
    expect(dock.props.offset).toEqual({ opened: 16 })
    expect(list.props.contentInsetEndAdjustment).toBe(environment.composerInset)
    await measureComposer(124)
    const mask = () => dock.findByType('EdgeMask' as never).props
    const initialFadeHeight = mask().height
    expect(mask().edge).toBe('bottom')
    await measureComposer(188)
    expect(mask().height - initialFadeHeight).toBe(64)
    await measureComposer(124)
    expect(mask().height).toBe(initialFadeHeight)
    expect(list.props.bottomInset).toBeUndefined()
  })

  it('changes the list data key on re-entry without remounting the list or losing the draft', async () => {
    const screenProps = { ...props(), isNew: false }
    await act(() => {
      renderer = create(<ConversationScreen {...screenProps} />)
    })
    const previousList = renderer.root.findByType('MessageList' as never)
    const previousDataKey = previousList.props.dataKey
    await act(() => composer().props.onChangeText('Keep this draft'))
    await act(() => renderer.update(<ConversationScreen {...screenProps} entryRevision={1} />))
    const currentList = renderer.root.findByType('MessageList' as never)
    expect(currentList).toBe(previousList)
    expect(currentList.props.dataKey).not.toBe(previousDataKey)
    expect(composer().props.draft).toBe('Keep this draft')
  })

  it('keeps one list through creating a conversation and loading another conversation', async () => {
    const screenProps = props()
    await act(() => {
      renderer = create(<ConversationScreen {...screenProps} />)
    })
    const list = renderer.root.findByType('MessageList' as never)
    const newConversationDataKey = list.props.dataKey
    expect(list.props.configuration.props.testID).toBe('new-chat-configuration')
    await act(() => composer().props.onChangeText('Keep this draft'))

    const existingProps = {
      ...screenProps,
      isNew: false,
      currentAddress: { deviceId: 'remote-executor', taskId: 'created-task' },
      messages: [
        {
          id: 'user-1',
          role: 'user' as const,
          content: 'Hello',
          status: 'completed' as const,
          createdAt: 1,
        },
      ],
    }
    await act(() => renderer.update(<ConversationScreen {...existingProps} />))
    expect(renderer.root.findByType('MessageList' as never)).toBe(list)
    expect(list.props.dataKey).not.toBe(newConversationDataKey)
    expect(list.props.configuration).toBeUndefined()

    await act(() =>
      renderer.update(
        <ConversationScreen
          {...existingProps}
          currentAddress={{ deviceId: 'remote-executor', taskId: 'other-task' }}
          loading
          messages={[]}
        />
      )
    )
    expect(renderer.root.findByType('MessageList' as never)).toBe(list)
    expect(list.props.loading).toBe(true)
    expect(list.props.messages).toEqual([])
    expect(composer().props.draft).toBe('Keep this draft')
  })

  it.each(['ios', 'android'])('keeps new chat settings in one list item on %s', async platform => {
    environment.platform = platform
    const screenProps = props()
    screenProps.devices = [
      {
        id: 1,
        device_id: 'remote-executor',
        name: 'Remote executor',
        status: 'online',
        device_type: 'remote',
        bind_shell: 'claudecode',
      },
    ]
    screenProps.selectedDeviceId = 'remote-executor'
    screenProps.selectedProjectName = 'Cloud project'
    screenProps.selectedWorkspace = {
      deviceId: 'remote-executor',
      deviceName: 'Remote executor',
      deviceStatus: 'online',
      available: true,
      workspacePath: '/workspace/project',
      tasks: [],
    }
    await act(() => {
      renderer = create(<ConversationScreen {...screenProps} />)
    })
    const list = renderer.root.findByType('MessageList' as never)
    const configuration = list.findByProps({ testID: 'new-chat-configuration' })
    expect(configuration.props.style.position).toBeUndefined()
    expect(configuration.findAllByType('ScrollView' as never)).toHaveLength(0)
    expect(configuration.findAllByType('KeyboardStickyView' as never)).toHaveLength(0)
    expect(renderer.root.findAllByType('EdgeMask' as never)).toHaveLength(0)
    for (const testID of [
      'new-chat-device',
      'new-chat-project',
      'new-chat-work-mode',
      'new-chat-branch',
    ]) {
      expect(configuration.findByProps({ testID })).toBeDefined()
    }
    for (const height of [108, 122, 240, 108]) {
      await measureComposer(height)
      expect(list.findByProps({ testID: 'new-chat-configuration' })).toBe(configuration)
    }
  })
  it('mounts the native menu in the header and scopes its dialogs to the current conversation', async () => {
    const screenProps = props()
    await act(() => {
      renderer = create(<ConversationScreen {...screenProps} />)
    })
    const header = () => renderer.root.findByType('Header' as never)
    const initialMenu = header().props.menu
    expect(initialMenu.type).toBe('ConversationMenu')
    expect(initialMenu.props.compact).toBe(true)
    expect(initialMenu.props.onSettings).toBe(screenProps.conversationActions.onSettings)
    expect(header().props.menuExpanded).toBeUndefined()
    expect(header().props.onMore).toBeUndefined()
    const address = { deviceId: 'device', taskId: 'task' }
    await act(() =>
      renderer.update(
        <ConversationScreen {...screenProps} currentAddress={address} isNew={false} />
      )
    )
    expect(header().props.menu.props.address).toBe(address)
    expect(header().props.menu.props.compact).toBe(false)
    expect(header().props.menu.key).not.toBe(initialMenu.key)
  })

  it('requires post-dismiss floating confirmation sheet before enabling full-access on remote devices including existing standalone chats', async () => {
    environment.platform = 'ios'
    const onSelectPermissionMode = vi.fn()
    const screenProps = {
      ...props(),
      isNew: false,
      currentAddress: { deviceId: 'remote-pc', taskId: 'task-1' },
      selectedDeviceId: null,
      selectedWorkspace: null,
      permissionMode: 'workspace-write' as const,
      onSelectPermissionMode,
      devices: [
        {
          id: 1,
          device_id: 'mobile-local:phone',
          name: '这台手机',
          status: 'online' as const,
          device_type: 'local' as const,
          bind_shell: 'claudecode' as const,
        },
        {
          id: 2,
          device_id: 'remote-pc',
          name: 'MacBook Pro',
          status: 'online' as const,
          device_type: 'remote' as const,
          bind_shell: 'claudecode' as const,
        },
      ],
    }
    await act(() => {
      renderer = create(<ConversationScreen {...screenProps} />)
    })

    const confirmModal = () => renderer.root.findAllByType('Modal' as never).at(-1)!
    const choiceModal = () => renderer.root.findAllByType('Modal' as never).at(-2)!
    expect(confirmModal().props.visible).toBe(false)

    const openPermission = () => composer().props.secondaryLeadingAction.props.onPress()
    await act(() => openPermission())
    const fullAccessOption = renderer.root.findByProps({
      testID: 'conversation-choice-full-access',
    })
    await act(() => {
      fullAccessOption.props.onPress()
      renderer.root.findByProps({ testID: 'conversation-choice-dismiss' }).props.onPress()
    })

    // Must not switch immediately or open the confirmation sheet while ChoiceSheet is still dismissing.
    expect(onSelectPermissionMode).not.toHaveBeenCalled()
    expect(confirmModal().props.visible).toBe(false)
    expect(environment.alert).not.toHaveBeenCalled()

    await act(() => choiceModal().props.onDismiss())
    expect(confirmModal().props.visible).toBe(true)
    const confirmTexts = renderer.root
      .findByProps({ testID: 'full-access-confirm' })
      .findAllByType('Text' as never)
      .map(node => node.props.children)
    expect(confirmTexts).toContain('MacBook Pro')

    // Cancel closes the sheet without enabling full-access.
    await act(() =>
      renderer.root.findByProps({ testID: 'full-access-confirm-cancel' }).props.onPress()
    )
    expect(confirmModal().props.visible).toBe(false)
    expect(onSelectPermissionMode).not.toHaveBeenCalled()

    // Re-open and confirm enables full-access.
    await act(() => openPermission())
    await act(() =>
      renderer.root.findByProps({ testID: 'conversation-choice-full-access' }).props.onPress()
    )
    await act(() => choiceModal().props.onDismiss())
    expect(confirmModal().props.visible).toBe(true)
    await act(() =>
      renderer.root.findByProps({ testID: 'full-access-confirm-confirm' }).props.onPress()
    )
    expect(confirmModal().props.visible).toBe(false)
    expect(onSelectPermissionMode).toHaveBeenCalledExactlyOnceWith('full-access')
  })

  it('skips full-access confirmation sheet on phone-local devices or when already full-access', async () => {
    const onSelectPermissionMode = vi.fn()
    const localProps = {
      ...props(),
      isNew: false,
      currentAddress: { deviceId: 'mobile-local:phone', taskId: 'local-1' },
      selectedDeviceId: 'remote-pc',
      selectedWorkspace: null,
      permissionMode: 'workspace-write' as const,
      onSelectPermissionMode,
      devices: [
        {
          id: 1,
          device_id: 'remote-pc',
          name: 'MacBook Pro',
          status: 'online' as const,
          device_type: 'remote' as const,
          bind_shell: 'claudecode' as const,
        },
        {
          id: 2,
          device_id: 'mobile-local:phone',
          name: '这台手机',
          status: 'online' as const,
          device_type: 'local' as const,
          bind_shell: 'claudecode' as const,
        },
      ],
    }
    await act(() => {
      renderer = create(<ConversationScreen {...localProps} />)
    })
    const confirmModal = () => renderer.root.findAllByType('Modal' as never).at(-1)!
    await act(() => composer().props.secondaryLeadingAction.props.onPress())
    await act(() =>
      renderer.root.findByProps({ testID: 'conversation-choice-full-access' }).props.onPress()
    )
    expect(confirmModal().props.visible).toBe(false)
    expect(onSelectPermissionMode).toHaveBeenCalledExactlyOnceWith('full-access')

    onSelectPermissionMode.mockClear()
    await act(() =>
      renderer.update(
        <ConversationScreen
          {...localProps}
          currentAddress={{ deviceId: 'remote-pc', taskId: 'remote-1' }}
          permissionMode="full-access"
        />
      )
    )
    await act(() => composer().props.secondaryLeadingAction.props.onPress())
    await act(() =>
      renderer.root.findByProps({ testID: 'conversation-choice-full-access' }).props.onPress()
    )
    expect(confirmModal().props.visible).toBe(false)
    expect(onSelectPermissionMode).toHaveBeenCalledExactlyOnceWith('full-access')
  })

  it('drops pending full-access confirmation when conversation switches before modal dismiss completes', async () => {
    environment.platform = 'ios'
    const onSelectPermissionMode = vi.fn()
    const baseProps = {
      ...props(),
      isNew: false,
      currentAddress: { deviceId: 'remote-pc', taskId: 'task-1' },
      selectedDeviceId: 'remote-pc',
      selectedWorkspace: null,
      permissionMode: 'workspace-write' as const,
      onSelectPermissionMode,
      devices: [
        {
          id: 1,
          device_id: 'remote-pc',
          name: 'MacBook Pro',
          status: 'online' as const,
          device_type: 'remote' as const,
          bind_shell: 'claudecode' as const,
        },
      ],
    }
    await act(() => {
      renderer = create(<ConversationScreen {...baseProps} />)
    })

    const confirmModal = () => renderer.root.findAllByType('Modal' as never).at(-1)!
    const choiceModal = () => renderer.root.findAllByType('Modal' as never).at(-2)!
    await act(() => composer().props.secondaryLeadingAction.props.onPress())
    await act(() =>
      renderer.root.findByProps({ testID: 'conversation-choice-full-access' }).props.onPress()
    )

    // Switch conversation before ChoiceSheet's native Modal.onDismiss fires.
    await act(() =>
      renderer.update(
        <ConversationScreen
          {...baseProps}
          currentAddress={{ deviceId: 'remote-pc', taskId: 'task-2' }}
        />
      )
    )
    await act(() => choiceModal().props.onDismiss())
    expect(confirmModal().props.visible).toBe(false)
    expect(onSelectPermissionMode).not.toHaveBeenCalled()
  })

  it('shows command approval radio choices in full-access confirmation and in the full-access permission menu', async () => {
    environment.platform = 'ios'
    let preference!: ReturnType<typeof useRuntimePermissionPreference>
    function Harness() {
      preference = useRuntimePermissionPreference('account/device')
      return (
        <ConversationScreen
          {...baseProps}
          permissionMode={preference.permissionMode}
          commandApproval={preference.commandApproval}
          onSelectPermissionMode={preference.selectPermissionMode}
          onSelectCommandApproval={preference.selectCommandApproval}
        />
      )
    }
    const baseProps = {
      ...props(),
      isNew: false,
      currentAddress: { deviceId: 'remote-pc', taskId: 'task-1' },
      selectedDeviceId: 'remote-pc',
      selectedWorkspace: null,
      devices: [
        {
          id: 1,
          device_id: 'remote-pc',
          name: 'MacBook Pro',
          status: 'online' as const,
          device_type: 'remote' as const,
          bind_shell: 'claudecode' as const,
        },
      ],
    }
    await act(() => {
      renderer = create(<Harness />)
    })
    await act(() => preference.selectCommandApproval('automatic'))
    await act(() => preference.selectPermissionMode('workspace-write'))

    const confirmModal = () => renderer.root.findAllByType('Modal' as never).at(-1)!
    const choiceModal = () => renderer.root.findAllByType('Modal' as never).at(-2)!

    // Selecting full-access opens confirmation sheet with all 3 command approval options.
    await act(() => composer().props.secondaryLeadingAction.props.onPress())
    await act(() =>
      renderer.root.findByProps({ testID: 'conversation-choice-full-access' }).props.onPress()
    )
    await act(() => choiceModal().props.onDismiss())
    expect(confirmModal().props.visible).toBe(true)
    expect(renderer.root.findByProps({ testID: 'full-access-confirm-option-manual' })).toBeTruthy()
    expect(renderer.root.findByProps({ testID: 'full-access-confirm-option-ai' })).toBeTruthy()
    expect(
      renderer.root.findByProps({ testID: 'full-access-confirm-option-automatic' })
    ).toBeTruthy()

    await act(() =>
      renderer.root.findByProps({ testID: 'full-access-confirm-option-manual' }).props.onPress()
    )
    let writes = 0
    await store.setItemAsync.withImplementation(
      async (key, value) => {
        if (++writes > 1) throw new Error('second write interrupted')
        store.values.set(key, value)
      },
      async () => {
        await act(() =>
          renderer.root.findByProps({ testID: 'full-access-confirm-confirm' }).props.onPress()
        )
      }
    )
    await act(() => renderer.update(<Harness key="restart" />))
    expect(preference.permissionMode).toBe('full-access')
    expect(preference.commandApproval).toBe('manual')
    expect(writes).toBe(1)
    store.setItemAsync.mockClear()

    // Once full-access is active, the permission sheet lists all 3 command approval options,
    // and switching to automatic requires confirmation.
    await act(() => composer().props.secondaryLeadingAction.props.onPress())
    await act(() => {
      renderer.root
        .findByProps({ testID: 'conversation-choice-command-approval-automatic' })
        .props.onPress()
      renderer.root.findByProps({ testID: 'conversation-choice-close' }).props.onPress()
    })
    await act(() => choiceModal().props.onRequestClose())
    expect(preference.commandApproval).toBe('manual')
    expect(store.setItemAsync).not.toHaveBeenCalled()
    await act(() => choiceModal().props.onDismiss())
    expect(confirmModal().props.visible).toBe(true)
    await act(() =>
      renderer.root.findByProps({ testID: 'full-access-confirm-confirm' }).props.onPress()
    )
    expect(preference.commandApproval).toBe('automatic')
    expect(store.setItemAsync).toHaveBeenCalledOnce()
  })
})
