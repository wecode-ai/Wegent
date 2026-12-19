import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import type { RuntimeApi } from '@/services/runtimeApi'
import { AssistantProfileForm } from './AssistantProfileForm'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native', () => ({
  Image: 'Image',
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Switch: 'Switch',
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Text: 'Text',
  useTheme: () => ({ colors: {} }),
}))
vi.mock('./errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('./WorkbenchGlassControls', () => ({ WorkbenchGlassButton: 'WorkbenchGlassButton' }))
vi.mock('./LiquidGlass', () => ({ LiquidGlassSurface: 'LiquidGlassSurface' }))
vi.mock('./assistantAvatarImages', () => ({ assistantAvatarImages: [1] }))

it('offers device models during cloud discovery and retains them after a failed refresh', async () => {
  const deviceId = 'assistant-device'
  let finishCloud!: (value: Awaited<ReturnType<RuntimeApi['listModels']>>) => void
  const cloud = new Promise<Awaited<ReturnType<RuntimeApi['listModels']>>>(resolve => {
    finishCloud = resolve
  })
  const assistantModels = vi
    .fn<RuntimeApi['assistantModels']>()
    .mockResolvedValueOnce({
      models: [
        {
          runtime: 'codex',
          provider: 'test',
          model_id: 'learning-model',
          local_model_id: 'learning-model',
          label: 'Device learning model',
          account_label: 'Test',
          is_default: false,
        },
      ],
    })
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ models: [] })
  const listModels = vi
    .fn<RuntimeApi['listModels']>()
    .mockReturnValueOnce(cloud)
    .mockResolvedValue({ data: [] })
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(
      <AssistantProfileForm
        assistant={{
          id: '@primary',
          name: 'Assistant',
          ownerId: 1,
          deviceId,
          settings: { enabled: true, prompt: '', preferences: '', selfLearningEnabled: true },
        }}
        devices={[
          {
            id: 1,
            device_id: deviceId,
            name: 'Test device',
            status: 'online',
            device_type: 'cloud',
            bind_shell: 'claudecode',
          },
        ]}
        defaultDeviceId={deviceId}
        api={{ assistantModels, listModels } as unknown as RuntimeApi}
        avatar={1}
        active
        onBack={() => {}}
        onSubmit={async () => {}}
        bottomInset={0}
        topInset={0}
      />
    )
  })
  try {
    const press = async () => {
      await act(async () =>
        renderer.root
          .findAllByProps({ testID: 'assistant-learning-model-select' })
          .find(node => String(node.type) === 'Pressable')!
          .props.onPress()
      )
    }
    const modelChoices = () =>
      renderer.root.findAll(
        node =>
          String(node.type) === 'Pressable' &&
          node.props.testID?.startsWith('assistant-learning-model-[')
      )
    await press()
    expect(assistantModels).toHaveBeenCalledWith(deviceId)
    expect(modelChoices()).toHaveLength(1)
    await act(async () => modelChoices()[0]!.props.onPress())
    expect(modelChoices()).toHaveLength(0)
    await act(async () => finishCloud({ data: [] }))
    await press()
    expect(modelChoices()).toHaveLength(1)
    await press()
    expect(modelChoices()).toHaveLength(0)
  } finally {
    await act(async () => renderer.unmount())
  }
})
