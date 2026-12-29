import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DeviceInfo } from '@/types/runtime'
import { ProjectDialog } from './ProjectDialog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const environment = vi.hoisted(() => ({ platform: 'ios' }))

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@legendapp/list/react-native', () => ({
  LegendList: ({
    data,
    renderItem,
    keyExtractor,
  }: {
    data: unknown[]
    renderItem: (p: { item: unknown; index: number }) => React.ReactNode
    keyExtractor: (item: unknown) => string
  }) =>
    data.map((item, index) => (
      <React.Fragment key={keyExtractor(item)}>{renderItem({ item, index })}</React.Fragment>
    )),
}))
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return environment.platform
    },
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAwareScrollView: 'KeyboardAwareScrollView',
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34 }),
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Portal: 'Portal',
  Text: 'Text',
  useTheme: () => ({
    dark: false,
    colors: { elevation: { level3: '#fff' }, onSurface: '#111', error: '#b00' },
  }),
}))
vi.mock('./LiquidGlass', () => ({
  LiquidGlassButton: 'LiquidGlassButton',
  LiquidGlassSurface: 'LiquidGlassSurface',
}))

describe('project form keyboard layout', () => {
  let renderer: ReactTestRenderer | undefined
  const device: DeviceInfo = {
    id: 1,
    device_id: 'remote-device',
    name: 'Remote executor',
    status: 'online',
    device_type: 'remote',
    bind_shell: 'claudecode',
  }
  const find = (testID: string) => renderer!.root.findByProps({ testID })

  afterEach(async () => {
    if (renderer) await act(() => renderer!.unmount())
    renderer = undefined
    environment.platform = 'ios'
  })

  async function render(onCreate = vi.fn().mockResolvedValue(undefined)) {
    const props = {
      visible: true,
      devices: [device],
      selectedDeviceId: device.device_id,
      onCreate,
      onDismiss: vi.fn(),
    }
    await act(() => {
      renderer = create(<ProjectDialog {...props} />)
    })
    return props
  }

  it.each(['ios', 'android'])(
    'scrolls the whole form and dismisses its keyboard on %s',
    async platform => {
      environment.platform = platform
      await render()
      const scroll = find('project-form-scroll')
      expect(scroll.type).toBe('KeyboardAwareScrollView')
      expect(scroll.props.keyboardShouldPersistTaps).toBe('handled')
      expect(scroll.props.keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag')
      expect(scroll.props.bottomOffset).toBeGreaterThan(0)
      for (const testID of ['project-name', 'project-workspace-path', 'project-create-submit']) {
        expect(scroll.findByProps({ testID })).toBeDefined()
      }
      const nestedScrolls = scroll.findAllByType('ScrollView' as never)
      expect(nestedScrolls).toHaveLength(1)
      expect(nestedScrolls[0]!.props.horizontal).toBe(true)
      expect(nestedScrolls[0]!.props.keyboardShouldPersistTaps).toBe('handled')
    }
  )

  it('submits the selected remote device and edited fields through the scrollable actions', async () => {
    const props = await render()
    await act(() => find('project-name').props.onChangeText('Remote project'))
    await act(() => find('project-workspace-path').props.onChangeText('/workspace/project'))
    await act(() => find('project-create-submit').props.onPress())
    expect(props.onCreate).toHaveBeenCalledWith({
      deviceId: device.device_id,
      name: 'Remote project',
      workspacePath: '/workspace/project',
    })
    expect(props.onDismiss).toHaveBeenCalledOnce()
  })

  it('retains entered fields and allows retry after creation fails', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Device offline'))
      .mockResolvedValue(undefined)
    const props = await render(onCreate)
    await act(() => find('project-name').props.onChangeText('Retained name'))
    await act(() => find('project-workspace-path').props.onChangeText('/workspace/retry'))
    await act(() => find('project-create-submit').props.onPress())
    expect(find('project-name').props.value).toBe('Retained name')
    expect(find('project-workspace-path').props.value).toBe('/workspace/retry')
    expect(props.onDismiss).not.toHaveBeenCalled()
    expect(find('project-create-submit').props.disabled).toBe(false)
    await act(() => find('project-create-submit').props.onPress())
    expect(props.onDismiss).toHaveBeenCalledOnce()
  })

  it('browses directories on the selected device and fills path and default name on selection', async () => {
    const onBrowseDirectories = vi
      .fn()
      .mockResolvedValueOnce({
        homePath: '/Users/dev',
        path: '/Users/dev',
        parentPath: null,
        entries: [{ name: 'github', path: '/Users/dev/github' }],
        truncated: false,
      })
      .mockResolvedValueOnce({
        homePath: '/Users/dev',
        path: '/Users/dev/github',
        parentPath: '/Users/dev',
        entries: [
          { name: 'my-app', path: '/Users/dev/github/my-app' },
          { name: 'my-app ', path: '/Users/dev/github/my-app ' },
        ],
        truncated: false,
      })
    await act(() => {
      renderer = create(
        <ProjectDialog
          visible
          devices={[device]}
          selectedDeviceId={device.device_id}
          onBrowseDirectories={onBrowseDirectories}
          onCreate={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn()}
        />
      )
    })

    await act(() => find('project-browse-toggle').props.onPress())
    expect(onBrowseDirectories).toHaveBeenCalledWith(device.device_id, undefined)
    // Re-tapping the already-selected device pill must keep the active listing intact.
    await act(() => find(`project-device-${device.device_id}`).props.onPress())
    expect(find('project-browse-entry-github')).toBeDefined()
    await act(() => find('project-browse-entry-github').props.onPress())
    expect(onBrowseDirectories).toHaveBeenCalledWith(device.device_id, '/Users/dev/github')
    // Parent re-render with a fresh callback identity must not reset the browsed subdirectory.
    const nextBrowse = vi.fn()
    await act(() => {
      renderer!.update(
        <ProjectDialog
          visible
          devices={[device]}
          selectedDeviceId={device.device_id}
          onBrowseDirectories={nextBrowse}
          onCreate={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn()}
        />
      )
    })
    expect(nextBrowse).not.toHaveBeenCalled()
    await act(() => find('project-browse-select-my-app ').props.onPress())
    expect(find('project-workspace-path').props.value).toBe('')
    expect(find('project-create-error')).toBeDefined()
    await act(() => find('project-browse-select-my-app').props.onPress())
    expect(find('project-workspace-path').props.value).toBe('/Users/dev/github/my-app')
    expect(find('project-name').props.value).toBe('my-app')
    const next = { ...device, device_id: 'second', id: 2 }
    await act(() =>
      renderer!.update(
        <ProjectDialog
          visible
          devices={[next]}
          selectedDeviceId="second"
          onBrowseDirectories={nextBrowse}
          onCreate={vi.fn()}
          onDismiss={vi.fn()}
        />
      )
    )
    expect(find('project-name').props.value).toBe('')
  })

  it('clears the chosen path on manual and automatic device changes', async () => {
    const b = { ...device, id: 2, device_id: 'second' }
    const props = await render()
    const devices = [device, b]
    await act(() => renderer!.update(<ProjectDialog {...props} devices={devices} />))
    for (const automatic of [false, true]) {
      await act(() => find('project-workspace-path').props.onChangeText('/home/first/project'))
      if (automatic) await act(() => renderer!.update(<ProjectDialog {...props} devices={[b]} />))
      else await act(() => find('project-device-second').props.onPress())
      expect(find('project-workspace-path').props.value).toBe('')
      await act(() => find('project-create-submit').props.onPress())
      expect(props.onCreate).not.toHaveBeenCalled()
      if (!automatic) await act(() => find('project-device-remote-device').props.onPress())
    }
    await act(() => find('project-workspace-path').props.onChangeText('/home/second/project'))
    await act(() => find('project-create-submit').props.onPress())
    expect(props.onCreate).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'second',
      workspacePath: '/home/second/project',
      name: '',
    })
  })

  it('ignores stale in-flight directory responses after collapsing and switching devices', async () => {
    const secondDevice: DeviceInfo = {
      ...device,
      id: 2,
      device_id: 'remote-device-2',
      name: 'Second executor',
    }
    let resolveFirst!: (value: {
      homePath: string
      path: string
      parentPath: string | null
      entries: Array<{ name: string; path: string }>
      truncated: boolean
    }) => void
    const firstPromise = new Promise<{
      homePath: string
      path: string
      parentPath: string | null
      entries: Array<{ name: string; path: string }>
      truncated: boolean
    }>(resolve => {
      resolveFirst = resolve
    })
    const onBrowseDirectories = vi
      .fn()
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        homePath: '/Users/dev2',
        path: '/Users/dev2',
        parentPath: null,
        entries: [{ name: 'device-two-folder', path: '/Users/dev2/device-two-folder' }],
        truncated: false,
      })

    await act(() => {
      renderer = create(
        <ProjectDialog
          visible
          devices={[device, secondDevice]}
          selectedDeviceId={device.device_id}
          onBrowseDirectories={onBrowseDirectories}
          onCreate={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn()}
        />
      )
    })

    // Start browse on device 1, collapse before it settles, then switch to device 2.
    await act(() => find('project-browse-toggle').props.onPress())
    await act(() => find('project-browse-toggle').props.onPress())
    await act(() => find('project-device-remote-device-2').props.onPress())

    // Late resolution from device 1 must be discarded.
    await act(async () => {
      resolveFirst({
        homePath: '/Users/dev1',
        path: '/Users/dev1',
        parentPath: null,
        entries: [{ name: 'device-one-stale', path: '/Users/dev1/device-one-stale' }],
        truncated: false,
      })
      await firstPromise
    })

    await act(() => find('project-browse-toggle').props.onPress())
    expect(
      renderer!.root.findAllByProps({ testID: 'project-browse-entry-device-one-stale' })
    ).toHaveLength(0)
    expect(find('project-browse-entry-device-two-folder')).toBeDefined()
  })
})
