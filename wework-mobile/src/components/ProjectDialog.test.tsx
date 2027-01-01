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
  Keyboard: { dismiss: vi.fn(), addListener: () => ({ remove: vi.fn() }) },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'NativeText',
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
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
vi.mock('./ChoiceSheet', () => ({ ChoiceSheet: 'ChoiceSheet' }))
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
  const press = (testID: string) => act(() => find(testID).props.onPress())

  async function chooseDevice(id: string) {
    await press('project-device-picker')
    const sheet = renderer!.root.findByType('ChoiceSheet' as never)
    expect(sheet.props.visible).toBe(true)
    const device = sheet.props.choices.find((choice: { id: string }) => choice.id === id)
    await act(() => {
      device.onPress()
      sheet.props.onDismiss()
    })
  }

  afterEach(async () => {
    if (renderer) await act(() => renderer!.unmount())
    renderer = undefined
    environment.platform = 'ios'
  })

  async function render(
    onCreate = vi.fn().mockResolvedValue(undefined),
    onBrowseDirectories?: React.ComponentProps<typeof ProjectDialog>['onBrowseDirectories'],
    target: DeviceInfo = device
  ) {
    const props = {
      visible: true,
      devices: [target],
      selectedDeviceId: target.execution_target_id ?? target.device_id,
      onCreate,
      onBrowseDirectories,
      onDismiss: vi.fn(),
    }
    await act(() => {
      renderer = create(<ProjectDialog {...props} />)
    })
    return props
  }

  it.each(['ios', 'android'])(
    'keeps actions outside the scrolling fields and dismisses the keyboard on %s',
    async platform => {
      environment.platform = platform
      const { onCreate } = await render()
      const scroll = find('project-form-scroll')
      const keyboard = find('project-keyboard-layer')
      expect(keyboard.type).toBe('KeyboardAvoidingView')
      expect(keyboard.props.behavior).toBe('height')
      expect(scroll.type).toBe('ScrollView')
      expect(scroll.props.keyboardShouldPersistTaps).toBe('handled')
      expect(scroll.props.keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag')
      for (const testID of ['project-name', 'project-workspace-path', 'project-device-picker']) {
        expect(scroll.findByProps({ testID })).toBeDefined()
      }
      expect(find('project-workspace-path').props.multiline).toBe(true)
      for (const testID of ['project-create-cancel', 'project-create-submit']) {
        expect(keyboard.findByProps({ testID })).toBeDefined()
        expect(scroll.findAllByProps({ testID })).toHaveLength(0)
      }

      const nameField = () => find('project-name').findByType('TextInput' as never)
      await act(() => {
        const edit = nameField().props.onChangeText
        for (const text of ['T', 'Test', 'Test2026', 'Test2', 'Test2abc']) edit(text)
      })
      await act(() => find('project-workspace-path').props.onChangeText('/workspace/draft'))
      await press('project-device-picker')
      expect(keyboard.props.pointerEvents).toBe('none')
      expect(keyboard.props.accessibilityElementsHidden).toBe(true)
      expect(keyboard.props.importantForAccessibility).toBe('no-hide-descendants')
      await act(() => renderer!.root.findByType('ChoiceSheet' as never).props.onDismiss())
      expect(keyboard.props.pointerEvents).toBe('auto')
      expect(keyboard.props.accessibilityElementsHidden).toBe(false)
      expect(keyboard.props.importantForAccessibility).toBe('auto')
      expect(find('project-workspace-path').props.value).toBe('/workspace/draft')
      expect(nameField().props.value ?? nameField().props.defaultValue).toBe('Test2abc')
      await press('project-create-submit')
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Test2abc' }))
    }
  )

  it('submits the selected remote device and edited fields through the scrollable actions', async () => {
    const props = await render()
    const workspacePath =
      '/Volumes/External Drive/projects/a very long project directory/selected-folder'
    await act(() => find('project-name').props.onChangeText('Remote project'))
    await act(() => find('project-workspace-path').props.onChangeText(workspacePath))
    await act(() => find('project-create-submit').props.onPress())
    expect(props.onCreate).toHaveBeenCalledWith({
      deviceId: device.device_id,
      name: 'Remote project',
      workspacePath,
    })
    expect(props.onDismiss).toHaveBeenCalledOnce()
  })

  it.each(['ios', 'android'])(
    'flattens pasted names without changing the path on %s',
    async platform => {
      environment.platform = platform
      const { onCreate } = await render()
      const field = () => find('project-name').findByType('TextInput' as never)
      const workspacePath = '/workspace/Line\nBreak'
      const name = 'Alpha  Beta 测试  🚀 Gamma Delta'
      const paste = 'Alpha  Beta\r\n测试\n\n🚀\rGamma\u2028Delta'
      await act(() => field().props.onChangeText(paste))
      expect(field().props.value ?? field().props.defaultValue).toBe(name)
      await act(() => field().props.onChangeText(paste))
      expect(field().props.value).toBe(name)
      await act(() => field().props.onChangeText(name + '2'))
      if (platform === 'ios') expect(field().props.value).toBeUndefined()
      await act(() => find('project-workspace-path').props.onChangeText(workspacePath))
      await press('project-create-submit')
      expect(onCreate).toHaveBeenCalledExactlyOnceWith({
        deviceId: device.device_id,
        workspacePath,
        name: name + '2',
      })
    }
  )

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
    expect(renderer!.root.findAllByProps({ testID: 'project-browse-root-/' })).toHaveLength(0)
    // Re-tapping the already-selected device must keep the active listing intact.
    await chooseDevice(device.device_id)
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
    const previousEdit = find('project-workspace-path').props.onChangeText
    await act(() => find('project-browse-select-my-app').props.onPress())
    await act(() => previousEdit('/late-draft'))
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

  it('opens the device root from outside home and submits an external volume project', async () => {
    const homePath = '/Users/dev'
    const volume = '/Volumes/External SSD'
    const browse = vi.fn(async (_id: string, path = homePath, showHidden = false) => {
      const base = { homePath, rootPaths: ['/'], path, truncated: false, entries: [] }
      switch (path) {
        case homePath:
          return { ...base, parentPath: '/Users' }
        case '/Users':
          return { ...base, parentPath: '/' }
        case '/':
          return { ...base, parentPath: null, entries: [{ name: 'Volumes', path: '/Volumes' }] }
        case '/Volumes':
          return { ...base, parentPath: '/', entries: [{ name: 'External SSD', path: volume }] }
        case volume:
          return {
            ...base,
            parentPath: '/Volumes',
            entries: showHidden ? [{ name: '.repo', path: `${volume}/.repo` }] : [],
          }
        default:
          throw new Error('Unexpected path')
      }
    })
    const { onCreate } = await render(undefined, browse, {
      ...device,
      device_type: 'app',
      execution_target_id: 'desktop-target',
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: true, taskCreation: true },
      },
    })
    await press('project-browse-toggle')
    await press('project-browse-up')
    expect(browse).toHaveBeenLastCalledWith('desktop-target', '/Users')
    await press('project-browse-root-/')
    expect(renderer!.root.findAllByProps({ testID: 'project-browse-up' })).toHaveLength(0)
    await press('project-browse-entry-Volumes')
    await press('project-browse-entry-External SSD')
    for (const checked of [true, false, true, false, true]) {
      await press('project-browse-hidden')
      expect(find('project-browse-hidden').props.accessibilityState.checked).toBe(checked)
      expect(renderer!.root.findAllByProps({ testID: 'project-browse-select-.repo' })).toHaveLength(
        checked ? 1 : 0
      )
    }
    await press('project-browse-select-.repo')
    await press('project-create-submit')
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'desktop-target',
      workspacePath: `${volume}/.repo`,
      name: '.repo',
    })
  })

  it('keeps the device root available when the home mount is unavailable', async () => {
    const browse = vi
      .fn()
      .mockResolvedValueOnce({
        path: null,
        homePath: null,
        rootPaths: ['/'],
        homeError: { code: 'invalid_workspace_path', message: 'Home directory is unavailable' },
      })
      .mockResolvedValueOnce({
        homePath: null,
        rootPaths: ['/'],
        path: '/',
        parentPath: null,
        entries: [{ name: 'mnt', path: '/mnt' }],
        truncated: false,
      })
    await render(undefined, browse)
    await press('project-browse-toggle')
    expect(find('project-browse-error')).toBeDefined()
    expect(renderer!.root.findAllByProps({ testID: 'project-browse-use-current' })).toHaveLength(0)
    await press('project-browse-root-/')
    expect(browse).toHaveBeenLastCalledWith(device.device_id, '/')
    await press('project-browse-select-mnt')
    expect(find('project-workspace-path').props.value).toBe('/mnt')
  })

  it('shares pending navigation within one session and shows only the latest destination', async () => {
    const home = {
      homePath: '/home/dev',
      rootPaths: ['/'],
      path: '/home/dev',
      parentPath: '/home',
      entries: [],
      truncated: false,
    }
    const root = { ...home, path: '/', parentPath: null }
    const first = Promise.withResolvers<typeof root>()
    const back = Promise.withResolvers<typeof home>()
    const browse = vi.fn(async (_id: string, path?: string) => {
      if (path === '/') return first.promise
      if (path === home.homePath) return back.promise
      return home
    })
    await render(undefined, browse)
    await press('project-browse-toggle')
    for (let i = 0; i < 6; i++) await press('project-browse-root-/')
    expect(browse).toHaveBeenCalledTimes(2)
    await press('project-browse-home')
    await press('project-browse-root-/')
    expect(browse).toHaveBeenCalledTimes(3)
    await act(() => first.resolve(root))
    expect(find('project-browse-root-/').props.accessibilityState.selected).toBe(true)
    await press('project-browse-toggle')
    await press('project-browse-toggle')
    await act(() => back.reject(new Error('Device offline')))
    expect(find('project-browse-home').props.accessibilityState.selected).toBe(true)
    expect(browse).toHaveBeenCalledTimes(4)
  })

  it('keeps drive navigation and retries the failed location without selecting it', async () => {
    const home = {
      homePath: 'C:\\Users\\dev',
      rootPaths: ['C:\\', 'D:\\'],
      path: 'C:\\Users\\dev',
      parentPath: 'C:\\Users',
      entries: [],
      truncated: false,
    }
    const drive = { ...home, path: 'D:\\', parentPath: null }
    const browse = vi
      .fn()
      .mockResolvedValueOnce(home)
      .mockResolvedValueOnce(drive)
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce(drive)
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce(home)
    await render(undefined, browse)
    await press('project-browse-toggle')
    await press('project-browse-root-D:\\')
    expect(browse).toHaveBeenLastCalledWith(device.device_id, drive.path)
    await press('project-browse-home')
    expect(renderer!.root.findAllByProps({ testID: 'project-browse-use-current' })).toHaveLength(0)
    expect(find('project-workspace-path').props.value).toBe('')
    await press('project-browse-up')
    expect(browse).toHaveBeenLastCalledWith(device.device_id, drive.path)
    await press('project-browse-home')
    await press('project-browse-error-retry')
    expect(browse).toHaveBeenLastCalledWith(device.device_id, home.path)
    await press('project-browse-use-current')
    expect(find('project-workspace-path').props.value).toBe(home.path)
  })

  it('clears the chosen path on manual and automatic device changes', async () => {
    const b = { ...device, id: 2, device_id: 'second' }
    const props = await render()
    const devices = [device, b]
    await act(() => renderer!.update(<ProjectDialog {...props} devices={devices} />))
    const firstEdit = find('project-workspace-path').props.onChangeText
    for (const automatic of [false, true]) {
      await act(() => find('project-workspace-path').props.onChangeText('/home/first/project'))
      if (automatic) await act(() => renderer!.update(<ProjectDialog {...props} devices={[b]} />))
      else await chooseDevice('second')
      expect(find('project-workspace-path').props.value).toBe('')
      await act(() => find('project-create-submit').props.onPress())
      expect(props.onCreate).not.toHaveBeenCalled()
      if (!automatic) {
        await chooseDevice('remote-device')
        await act(() => firstEdit('/late-draft'))
        expect(find('project-workspace-path').props.value).toBe('')
      }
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
    await chooseDevice('remote-device-2')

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
