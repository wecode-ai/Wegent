import { ErrorNotice } from './errors/ErrorNotice'
import React from 'react'
import { Keyboard } from 'react-native'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatToolBlock, RequestUserInputPayload } from '@/types/runtime'
import { RequestUserInputCard } from './RequestUserInputCard'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const environment = vi.hoisted(() => ({ platform: 'ios' }))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native', () => ({
  AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  findNodeHandle: (node: { testID?: string } | null) =>
    node?.testID === 'request-user-input-sheet-heading' ? 2 : node ? 1 : null,
  Platform: {
    get OS() {
      return environment.platform
    },
  },
  ActivityIndicator: 'ActivityIndicator',
  Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) =>
    visible ? <>{children}</> : null,
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 393, height: 852 }),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34 }),
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  useTheme: () => ({
    dark: false,
    colors: {
      surface: '#fff',
      onSurface: '#111',
      surfaceVariant: '#eee',
      onSurfaceVariant: '#777',
      outline: '#ddd',
      outlineVariant: '#eee',
      error: '#b00',
    },
  }),
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAwareScrollView: 'KeyboardAwareScrollView',
}))
vi.mock('./ModelControlSurface', () => ({ ModelControlSurface: 'ModelControlSurface' }))

describe('native request-user-input card', () => {
  let renderer: ReactTestRenderer
  const payload: RequestUserInputPayload = {
    kind: 'request_user_input',
    requestId: 0,
    interactionScope: 'turn-one',
    questions: [
      {
        id: 'choice',
        question: 'What should we do?',
        is_other: true,
        options: [
          { label: 'One', value: 'one' },
          { label: 'Two', value: 'two', description: 'Second option' },
        ],
      },
    ],
  }
  const block: ChatToolBlock & { renderPayload: RequestUserInputPayload } = {
    id: 'question',
    subtaskId: 'turn-one',
    type: 'tool',
    toolName: 'request_user_input',
    status: 'pending',
    createdAt: 1,
    renderPayload: payload,
  }
  const find = (testID: string) =>
    renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    vi.useRealTimers()
    vi.clearAllMocks()
    environment.platform = 'ios'
  })
  async function render(
    overrides: Partial<React.ComponentProps<typeof RequestUserInputCard>> = {}
  ) {
    const props = {
      block,
      active: true,
      onRequestUserInputSubmit: vi.fn().mockResolvedValue(true),
      onRequestUserInputSkip: vi.fn().mockResolvedValue(true),
      ...overrides,
    }
    await act(() => {
      renderer = create(<RequestUserInputCard {...props} />, {
        createNodeMock: element => ({ testID: (element.props as { testID?: string }).testID }),
      })
    })
    return props
  }
  async function open() {
    await act(() => find('request-user-input-open')[0]!.props.onPress())
    expect(Keyboard.dismiss).toHaveBeenCalled()
  }

  it('opens a question sheet and selects a radio option without sending it automatically', async () => {
    const props = await render()
    await open()
    expect(find('request-user-input-sheet')).toHaveLength(1)
    expect(find('request-user-input-option-choice-0')[0]!.props.accessibilityState.checked).toBe(
      true
    )
    await act(() => find('request-user-input-option-choice-1')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).not.toHaveBeenCalled()
    await act(() => find('request-user-input-submit')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith({
      requestId: 0,
      itemId: undefined,
      interactionScope: 'turn-one',
      answers: { choice: { answers: ['two'] } },
    })
    expect(find('request-user-input-sheet')).toHaveLength(0)
  })

  it('allows selecting an option and submitting directly inside the inline card', async () => {
    const props = await render()
    expect(find('request-user-input-sheet')).toHaveLength(0)
    expect(
      find('request-user-input-inline-option-choice-0')[0]!.props.accessibilityState.checked
    ).toBe(true)
    await act(() => find('request-user-input-inline-option-choice-1')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).not.toHaveBeenCalled()
    await act(() => find('request-user-input-inline-submit')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith({
      requestId: 0,
      itemId: undefined,
      interactionScope: 'turn-one',
      answers: { choice: { answers: ['two'] } },
    })
  })

  it('shows the exact command and submits only an explicit approval decision', async () => {
    const command = "printf '%s' '$&'\n  git status --short"
    const submit = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    await render({
      onRequestUserInputSubmit: submit,
      block: {
        ...block,
        renderPayload: {
          ...payload,
          interactionKind: 'approval',
          approvalKind: 'command',
          command,
          questions: [
            {
              id: '__codex_approval',
              question: 'command',
              options: [{ label: 'allow_once' }, { label: 'decline' }],
            },
          ],
        },
      },
    })
    const text = () =>
      renderer.root.findAllByType('Text' as never).map(node => node.children.join(''))
    expect(text()).toContain(`是否允许运行此命令？\n${command}`)
    expect(text()).toContain('仅允许一次')
    expect(find('request-user-input-inline-submit')).toHaveLength(0)
    expect(find('request-user-input-open')).toHaveLength(0)
    expect(find('request-user-input-inline-skip')).toHaveLength(0)
    expect(submit).not.toHaveBeenCalled()
    await act(() => find('request-user-input-inline-option-__codex_approval-0')[0]!.props.onPress())
    expect(submit).toHaveBeenCalledWith({
      requestId: 0,
      interactionScope: 'turn-one',
      answers: { __codex_approval: { answers: ['allow_once'] } },
    })
    expect(find('request-user-input-inline-error')).toHaveLength(1)
    await act(() => find('request-user-input-inline-option-__codex_approval-1')[0]!.props.onPress())
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        answers: { __codex_approval: { answers: ['decline'] } },
      })
    )
    expect(text()).toContain('拒绝')
    expect(find('request-user-input-inline-option-__codex_approval-0')).toHaveLength(0)
  })

  it('keeps tool approvals explicit and sends the original decision value', async () => {
    const props = await render({
      block: {
        ...block,
        renderPayload: {
          ...payload,
          interaction_kind: 'mcp_form',
          toolKind: 'delete',
          toolArguments: { locations: [{ path: '/project/docs/notes.txt' }] },
          questions: [
            {
              id: '__mcp_approval',
              question: 'Tool',
              options: [
                { label: 'Allow', value: 'yes' },
                { label: 'Decline', value: 'no' },
              ],
            },
          ],
        },
      },
    })
    expect(find('request-user-input-inline-submit')).toHaveLength(0)
    expect(
      renderer.root.findAllByType('Text' as never).map(node => node.children.join(''))
    ).toContain('删除文件 /project/docs/notes.txt')
    await act(() => find('request-user-input-inline-option-__mcp_approval-1')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: { __mcp_approval: { answers: ['no'] } },
      })
    )
  })

  it('preserves a custom draft when closing and reopening the sheet without allowing hidden inline submission', async () => {
    const submit = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const props = await render({ onRequestUserInputSubmit: submit })
    for (const draft of ['Different direction', 'Revised direction']) {
      await open()
      await act(() => find('request-user-input-custom-choice')[0]!.props.onChangeText(draft))
      if (draft === 'Different direction') {
        await act(() => find('request-user-input-submit')[0]!.props.onPress())
      }
      await act(() => find('request-user-input-close')[0]!.props.onPress())
      const inlineSubmit = find('request-user-input-inline-submit')[0]!
      expect(inlineSubmit.props.disabled).toBe(true)
      expect(inlineSubmit.props.accessibilityState.disabled).toBe(true)
      const inlineText = inlineSubmit
        .findAllByType('Text' as never)
        .map(node => node.children.join(''))
      expect(inlineText).toContain('提交答案')
      expect(inlineText).not.toContain('重试提交')
      const callsBefore = submit.mock.calls.length
      await act(() => inlineSubmit.props.onPress())
      expect(submit).toHaveBeenCalledTimes(callsBefore)
      if (draft === 'Different direction') {
        await act(() => find('request-user-input-inline-option-choice-1')[0]!.props.onPress())
        expect(find('request-user-input-inline-submit')[0]!.props.disabled).toBe(false)
      }
    }
    await open()
    expect(find('request-user-input-custom-choice')[0]!.props.value).toBe('Revised direction')
    await act(() => find('request-user-input-submit')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { choice: { answers: ['Revised direction'] } } })
    )
  })

  it('re-enables inline submission after selecting a visible option following a deferred custom draft', async () => {
    const props = await render()
    await open()
    await act(() =>
      find('request-user-input-custom-choice')[0]!.props.onChangeText('Hidden custom draft')
    )
    await act(() => find('request-user-input-close')[0]!.props.onPress())
    expect(find('request-user-input-inline-submit')[0]!.props.disabled).toBe(true)
    await act(() => find('request-user-input-inline-option-choice-1')[0]!.props.onPress())
    expect(find('request-user-input-inline-submit')[0]!.props.disabled).toBe(false)
    await act(() => find('request-user-input-inline-submit')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith({
      requestId: 0,
      itemId: undefined,
      interactionScope: 'turn-one',
      answers: { choice: { answers: ['two'] } },
    })
  })

  it.each(['ios', 'android'])(
    'keeps the question form accessible while dismissing its keyboard on %s',
    async platform => {
      environment.platform = platform
      await render({
        block: {
          ...block,
          renderPayload: {
            ...payload,
            questions: [
              ...payload.questions!,
              { id: 'details', question: 'Describe the details', is_other: true },
            ],
          },
        },
      })
      await open()
      const scroll = find('request-user-input-form-scroll')[0]!
      expect(scroll.type).toBe('KeyboardAwareScrollView')
      expect(scroll.props.keyboardShouldPersistTaps).toBe('handled')
      expect(scroll.props.keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag')
      expect(scroll.props.bottomOffset).toBeGreaterThan(0)
      expect(scroll.findByProps({ testID: 'request-user-input-custom-choice' })).toBeDefined()
      expect(scroll.findByProps({ testID: 'request-user-input-custom-details' })).toBeDefined()
      expect(scroll.findByProps({ testID: 'request-user-input-submit' })).toBeDefined()
      expect(scroll.findAllByType('ScrollView' as never)).toHaveLength(0)
    }
  )

  it('keeps failed answers editable and exposes an explicit retry', async () => {
    const onRequestUserInputSubmit = vi
      .fn()
      .mockRejectedValueOnce(new Error('Device offline'))
      .mockResolvedValue(true)
    await render({ onRequestUserInputSubmit })
    await open()
    await act(() =>
      find('request-user-input-custom-choice')[0]!.props.onChangeText('Keep this answer')
    )
    await act(() => find('request-user-input-submit')[0]!.props.onPress())
    expect(renderer.root.findByType(ErrorNotice).props.error).toBe('Device offline')
    expect(find('request-user-input-custom-choice')[0]!.props.value).toBe('Keep this answer')
    await act(() => find('request-user-input-submit')[0]!.props.onPress())
    expect(onRequestUserInputSubmit).toHaveBeenCalledTimes(2)
  })

  it('keeps custom text when it matches an option value while typing', async () => {
    const props = await render()
    await open()
    await act(() => find('request-user-input-custom-choice')[0]!.props.onChangeText('one'))
    expect(find('request-user-input-custom-choice')[0]!.props.value).toBe('one')
    expect(find('request-user-input-option-choice-0')[0]!.props.accessibilityState.checked).toBe(
      false
    )
    await act(() =>
      find('request-user-input-custom-choice')[0]!.props.onChangeText('one more detail')
    )
    await act(() => find('request-user-input-submit')[0]!.props.onPress())
    expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { choice: { answers: ['one more detail'] } } })
    )
  })

  it.each(['adjustment', 'implement'] as const)(
    'submits only the active %s question for an implementation plan',
    async activeQuestion => {
      const props = await render({
        block: {
          ...block,
          renderPayload: {
            ...payload,
            questions: [
              {
                id: 'implement',
                question: 'Implement this plan?',
                options: [{ label: 'Yes', value: 'yes' }],
              },
              { id: 'adjustment', question: 'What should change?', is_other: true },
            ],
          },
        },
      })
      await open()
      await act(() =>
        find('request-user-input-custom-adjustment')[0]!.props.onChangeText('Change it first')
      )
      if (activeQuestion === 'implement')
        await act(() => find('request-user-input-option-implement-0')[0]!.props.onPress())
      await act(() => find('request-user-input-submit')[0]!.props.onPress())
      expect(props.onRequestUserInputSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          answers: {
            [activeQuestion]: {
              answers: [activeQuestion === 'implement' ? 'yes' : 'Change it first'],
            },
          },
        })
      )
    }
  )

  it('moves screen-reader focus into the sheet and restores it after closing', async () => {
    const { Modal, AccessibilityInfo } = await import('react-native')
    await render()
    await open()
    await act(() => renderer.root.findByType(Modal).props.onShow())
    expect(AccessibilityInfo.setAccessibilityFocus).toHaveBeenLastCalledWith(2)
    await act(() => find('request-user-input-close')[0]!.props.onPress())
    await act(() => renderer.root.findByType(Modal).props.onDismiss())
    expect(AccessibilityInfo.setAccessibilityFocus).toHaveBeenLastCalledWith(1)
  })

  it('disables repeated sends while awaiting acknowledgement', async () => {
    let resolve!: (accepted: boolean) => void
    const submit = vi.fn(
      () =>
        new Promise<boolean>(done => {
          resolve = done
        })
    )
    await render({ onRequestUserInputSubmit: submit })
    await open()
    await act(() => {
      find('request-user-input-submit')[0]!.props.onPress()
    })
    expect(find('request-user-input-submit')[0]!.props.disabled).toBe(true)
    expect(find('request-user-input-option-choice-0')[0]!.props.disabled).toBe(true)
    await act(async () => {
      resolve(true)
    })
  })

  it('sends skip through its cancellation callback without manufacturing an answer', async () => {
    const props = await render()
    await open()
    await act(() => find('request-user-input-skip')[0]!.props.onPress())
    expect(props.onRequestUserInputSkip).toHaveBeenCalledWith(payload)
    expect(props.onRequestUserInputSubmit).not.toHaveBeenCalled()
  })

  it.each(['historical', 'answered', 'expired'] as const)(
    'shows %s requests as read-only summaries',
    async state => {
      await render({
        active: state !== 'historical',
        block: {
          ...block,
          renderPayload: {
            ...payload,
            ...(state === 'answered'
              ? { response: { requestId: 0, answers: { choice: { answers: ['One'] } } } }
              : state === 'expired'
                ? { expiresAtUnixMs: 1 }
                : {}),
          },
        },
      })
      expect(find('request-user-input-card')).toHaveLength(1)
      expect(find('request-user-input-open')).toHaveLength(0)
    }
  )

  it('retires an open question when its deadline expires', async () => {
    vi.useFakeTimers()
    await render({
      block: { ...block, renderPayload: { ...payload, expiresAtUnixMs: Date.now() + 1000 } },
    })
    await open()
    await act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(find('request-user-input-sheet')).toHaveLength(0)
    expect(find('request-user-input-open')).toHaveLength(0)
  })
})
