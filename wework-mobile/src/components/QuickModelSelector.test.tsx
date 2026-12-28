import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { QuickModelSelector } from './QuickModelSelector'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(async () => undefined) }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  StyleSheet: {
    absoluteFill: { position: 'absolute', inset: 0 },
    create: (styles: unknown) => styles,
  },
  View: 'View',
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  useTheme: () => ({
    dark: false,
    colors: { onSurface: '#111111', onSurfaceVariant: '#777777' },
  }),
}))
vi.mock('react-native-reanimated', () => {
  const Animated = { View: 'AnimatedView' }
  return {
    __esModule: true,
    default: Animated,
    FadeIn: { duration: () => ({}) },
    FadeInDown: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    SlideInDown: {
      springify: () => ({
        damping: () => ({ stiffness: () => ({ mass: () => ({}) }) }),
      }),
    },
    SlideOutDown: { duration: () => ({}) },
    interpolate: (_value: number, _input: number[], output: number[]) => output[0],
    interpolateColor: (_value: number, _input: number[], output: string[]) => output[0],
    useAnimatedStyle: (factory: () => object) => factory(),
    useDerivedValue: (factory: () => number) => ({ value: factory() }),
    useSharedValue: (value: number) => ({ value }),
    withRepeat: (value: number) => value,
    withSequence: (...values: number[]) => values[0] ?? 0,
    withSpring: (value: number) => value,
    withTiming: (value: number) => value,
  }
})
vi.mock('./ModelControlSurface', () => ({ ModelControlSurface: 'ModelControlSurface' }))

describe('QuickModelSelector', () => {
  let renderer: ReactTestRenderer

  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })

  const element = (testID: string) =>
    renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)[0]!

  async function render(overrides: Partial<React.ComponentProps<typeof QuickModelSelector>> = {}) {
    const props = {
      effort: 'medium',
      efforts: ['low', 'medium', 'high'],
      label: 'GPT-6.1-Sol',
      onOpenAdvanced: vi.fn(),
      onSelectEffort: vi.fn(),
      sourceLabel: '设备模型',
      ...overrides,
    }
    await act(() => {
      renderer = create(<QuickModelSelector {...props} />)
    })
    return props
  }

  it('renders one visual step per model level', async () => {
    const props = await render()
    const dots = () =>
      renderer.root.findAll(
        node =>
          typeof node.props.testID === 'string' && node.props.testID.startsWith('quick-visual-dot-')
      )

    expect(dots()).toHaveLength(3)

    await act(() =>
      renderer.update(
        <QuickModelSelector
          {...props}
          effort="high"
          efforts={['low', 'medium', 'high', 'xhigh', 'max']}
        />
      )
    )
    expect(dots()).toHaveLength(5)
  })

  it('shows the full model name with the selected reasoning level', async () => {
    await render({ effort: 'high', label: '公网:DeepSeek-V4.1-Flash' })

    expect(element('quick-model-name').props.children).toBe('公网:DeepSeek-V4.1-Flash')
    expect(element('quick-model-effort').props.children).toBe('高')
  })

  it('shows the current reasoning level and selects a new level by dragging', async () => {
    const props = await render()
    expect(element('quick-model-advanced').props.accessibilityLabel).toContain('中')
    await act(() =>
      element('quick-reasoning-slider').props.onLayout({
        nativeEvent: { layout: { width: 300 } },
      })
    )
    await act(() =>
      element('quick-reasoning-slider').props.onResponderGrant({
        nativeEvent: { locationX: 268, pageX: 268 },
      })
    )
    expect(props.onSelectEffort).toHaveBeenCalledWith('high')
    await act(() => element('quick-reasoning-slider').props.onResponderRelease())
    expect(props.onSelectEffort).toHaveBeenCalledOnce()
  })

  it('adjusts between the highest fixed effort and persistent mode without wrapping', async () => {
    const onTogglePersistent = vi.fn()
    const props = await render({
      effort: 'ultra',
      efforts: ['low', 'ultra'],
      supportsPersistent: true,
      onTogglePersistent,
    })
    const slider = () => element('quick-reasoning-slider').props
    const adjust = (actionName: string) =>
      act(() => slider().onAccessibilityAction({ nativeEvent: { actionName } }))
    for (const cycle of [1, 2]) {
      expect(slider().accessibilityValue).toMatchObject({ now: 2, max: 3 })
      await adjust('increment')
      expect(onTogglePersistent).toHaveBeenCalledTimes(cycle)
      await act(() => renderer.update(<QuickModelSelector {...props} effort="persistent" />))
      expect(slider().accessibilityValue).toMatchObject({ now: 3, max: 3, text: '持续' })
      await adjust('increment')
      expect(onTogglePersistent).toHaveBeenCalledTimes(cycle)
      expect(props.onSelectEffort).toHaveBeenCalledTimes(cycle - 1)
      await adjust('decrement')
      expect(props.onSelectEffort).toHaveBeenLastCalledWith('ultra')
      await act(() => renderer.update(<QuickModelSelector {...props} />))
    }
    await act(() => renderer.update(<QuickModelSelector {...props} supportsPersistent={false} />))
    expect(slider().accessibilityValue).toMatchObject({ now: 2, max: 2 })
    await adjust('increment')
    expect(onTogglePersistent).toHaveBeenCalledTimes(2)
    expect(props.onSelectEffort).toHaveBeenCalledTimes(2)
  })

  it('discards interrupted exit swipes and commits exactly once in either release order', async () => {
    const onTogglePersistent = vi.fn()
    await render({
      effort: 'persistent',
      efforts: ['low', 'ultra'],
      supportsPersistent: true,
      onTogglePersistent,
    })
    const toggle = element('quick-persistent-toggle').props
    for (const first of ['cancel', 'press', 'end']) {
      const before = onTogglePersistent.mock.calls.length
      await act(() => toggle.onTouchStart({ nativeEvent: { pageX: 100 } }))
      await act(() => toggle.onTouchMove({ nativeEvent: { pageX: 40 } }))
      expect(onTogglePersistent).toHaveBeenCalledTimes(before)
      if (first === 'cancel') {
        await act(() => toggle.onTouchCancel())
        expect(onTogglePersistent).not.toHaveBeenCalled()
        continue
      }
      if (first === 'press') await act(() => toggle.onPress())
      await act(() => toggle.onTouchEnd())
      if (first === 'end') await act(() => toggle.onPress())
      expect(onTogglePersistent).toHaveBeenCalledTimes(before + 1)
    }
  })

  it('toggles persistent mode and exits persistent mode when selecting an effort on the slider', async () => {
    const onTogglePersistent = vi.fn()
    const props = await render({
      effort: 'ultra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'],
      label: 'GPT-6.3-Astra',
      supportsPersistent: true,
      onTogglePersistent,
    })
    expect(element('quick-model-effort').props.children).toBe('Ultra')
    await act(() => element('quick-persistent-toggle').props.onPress())
    expect(onTogglePersistent).toHaveBeenCalledOnce()

    await act(() =>
      renderer.update(
        <QuickModelSelector
          {...props}
          effort="persistent"
          efforts={['low', 'medium', 'high', 'xhigh', 'ultra']}
          supportsPersistent
          onTogglePersistent={onTogglePersistent}
        />
      )
    )
    expect(element('quick-model-effort').props.children).toBe('持续')
    await act(() =>
      element('quick-reasoning-slider').props.onLayout({
        nativeEvent: { layout: { width: 300 } },
      })
    )
    await act(() =>
      element('quick-reasoning-slider').props.onResponderGrant({
        nativeEvent: { locationX: 268, pageX: 268 },
      })
    )
    expect(props.onSelectEffort).not.toHaveBeenCalled()
    await act(() => element('quick-reasoning-slider').props.onResponderRelease())
    expect(props.onSelectEffort).toHaveBeenCalledWith('ultra')
  })

  it('activates persistent mode by dragging right past Ultra onto ∞ and releasing', async () => {
    const onTogglePersistent = vi.fn()
    const props = await render({
      effort: 'ultra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'],
      label: 'GPT-6.3-Astra',
      supportsPersistent: true,
      onTogglePersistent,
    })
    await act(() =>
      element('quick-reasoning-slider').props.onLayout({
        nativeEvent: { layout: { width: 260 } },
      })
    )
    for (const cancel of [true, true, false]) {
      await act(() =>
        element('quick-reasoning-slider').props.onResponderGrant({
          nativeEvent: { locationX: 230, pageX: 250 },
        })
      )
      await act(() =>
        element('quick-reasoning-slider').props.onResponderMove({
          nativeEvent: { pageX: 315 },
        })
      )
      expect(element('quick-model-effort').props.children).toBe('持续')
      expect(element('quick-persistent-hint').props.children).toBe('松开以开启持续模式')
      if (cancel) {
        await act(() => element('quick-reasoning-slider').props.onResponderTerminate())
        expect(element('quick-model-effort').props.children).toBe('Ultra')
        expect(onTogglePersistent).not.toHaveBeenCalled()
        expect(props.onSelectEffort).not.toHaveBeenCalled()
      }
    }
    await act(() => element('quick-reasoning-slider').props.onResponderRelease())
    expect(onTogglePersistent).toHaveBeenCalledOnce()
    expect(props.onSelectEffort).not.toHaveBeenCalled()
  })
})
