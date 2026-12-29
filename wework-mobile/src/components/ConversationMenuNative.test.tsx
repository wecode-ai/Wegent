import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationMenuNative as AndroidMenu } from './ConversationMenuNative'
import { ConversationMenuNative as IOSMenu } from './ConversationMenuNative.ios'
import type { ConversationMenuNativeProps } from './ConversationMenuNative.types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('expo', () => ({ requireNativeView: () => 'UIKitRowMenu' }))
vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }))
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: { error: 'red' } }) }))
vi.mock('@expo/ui/swift-ui', () => ({
  Button: 'SwiftUIButton',
  Section: 'SwiftUISection',
  Host: 'SwiftUIHost',
  Menu: 'SwiftUIMenu',
  RNHostView: 'SwiftUIRNHost',
}))
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityLabel: (value: string) => ({ accessibilityLabel: value }),
  buttonStyle: (value: string) => ({ buttonStyle: value }),
  disabled: (value: boolean) => ({ disabled: value }),
}))
vi.mock('@expo/ui/jetpack-compose', async () => {
  const { createElement } = await import('react')
  const DropdownMenu = Object.assign(
    ({ children, ...props }: { children: React.ReactNode }) =>
      createElement('ComposeMenu', props, children),
    { Trigger: 'ComposeTrigger', Items: 'ComposeItems' }
  )
  const DropdownMenuItem = Object.assign(
    ({ children, ...props }: { children: React.ReactNode }) =>
      createElement('ComposeItem', props, children),
    { Text: 'ComposeItemText' }
  )
  return {
    DropdownMenu,
    DropdownMenuItem,
    HorizontalDivider: 'ComposeDivider',
    Host: 'ComposeHost',
    RNHostView: 'ComposeRNHost',
    Text: 'ComposeText',
  }
})
vi.mock('@expo/ui/jetpack-compose/modifiers', () => ({
  testID: (value: string) => ({ testID: value }),
}))

describe('native conversation menus', () => {
  let renderer: ReactTestRenderer
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })
  const props = (): ConversationMenuNativeProps => ({
    actions: [
      {
        id: 'conversation-archive',
        title: '归档',
        icon: 'archivebox',
        disabled: false,
        destructive: true,
        section: 'conversation',
      },
      {
        id: 'conversation-files',
        title: '文件',
        icon: 'folder',
        disabled: true,
        section: 'workspace',
      },
    ],
    children: React.createElement('Icon'),
    colorScheme: 'dark',
    disabled: false,
    onSelect: vi.fn(),
    title: 'Review project',
    width: 54,
  })

  it('uses SwiftUI presentation and action roles without a JavaScript visibility lifecycle', async () => {
    const options = props()
    await act(() => {
      renderer = create(<IOSMenu {...options} />)
    })
    const host = renderer.root.findByType('SwiftUIHost' as never)
    const menu = renderer.root.findByType('SwiftUIMenu' as never)
    expect(host.props.style).toEqual({ width: 54, height: 44 })
    expect(host.props.colorScheme).toBe('dark')
    expect(menu.props.testID).toBe('more-actions')
    expect(menu.props.onPrimaryAction).toBeUndefined()
    expect(menu.props.onOpenMenu).toBeUndefined()
    expect(menu.props.onCloseMenu).toBeUndefined()
    const buttons = renderer.root.findAllByType('SwiftUIButton' as never)
    expect(buttons[0]!.props.role).toBe('destructive')
    expect(buttons[0]!.props.testID).toBe('conversation-archive')
    expect(buttons[1]!.props.modifiers).toContainEqual({ disabled: true })
    await act(() => buttons[0]!.props.onPress())
    expect(options.onSelect).toHaveBeenCalledWith('conversation-archive')
  })

  it('disables the SwiftUI trigger while a mutation or dialog owns the menu', async () => {
    await act(() => {
      renderer = create(<IOSMenu {...props()} disabled width={44} />)
    })
    expect(renderer.root.findByType('SwiftUIMenu' as never).props.modifiers).toContainEqual({
      disabled: true,
    })
    expect(renderer.root.findByType('SwiftUIHost' as never).props.style).toEqual({
      width: 44,
      height: 44,
    })
  })

  it('preserves the conversation title in a system section without turning it into an action', async () => {
    await act(() => {
      renderer = create(<IOSMenu {...props()} />)
    })
    const sections = renderer.root.findAllByType('SwiftUISection' as never)
    expect(sections[0]!.props.title).toBe('Review project')
    expect(sections[0]!.findAllByType('SwiftUIButton' as never)).toHaveLength(1)
    expect(sections[1]!.props.title).toBeUndefined()
    await act(() => renderer.update(<IOSMenu {...props()} title="Updated title" />))
    expect(renderer.root.findAllByType('SwiftUISection' as never)[0]!.props.title).toBe(
      'Updated title'
    )
  })

  it('lets the Compose popup dismiss on back or outside tap, and reopen without stale state', async () => {
    await act(() => {
      renderer = create(<AndroidMenu {...props()} />)
    })
    const menu = () => renderer.root.findByType('ComposeMenu' as never)
    const trigger = renderer.root.findByType('Pressable' as never)
    expect(menu().props.expanded).toBe(false)
    await act(() => trigger.props.onPress())
    expect(menu().props.expanded).toBe(true)
    await act(() => menu().props.onDismissRequest())
    expect(menu().props.expanded).toBe(false)
    await act(() => trigger.props.onPress())
    expect(menu().props.expanded).toBe(true)
  })

  it('closes the Compose popup when dispatching an action and preserves disabled items and IDs', async () => {
    const options = props()
    await act(() => {
      renderer = create(<AndroidMenu {...options} />)
    })
    await act(() => renderer.root.findByType('Pressable' as never).props.onPress())
    const items = renderer.root.findAllByType('ComposeItem' as never)
    expect(items[0]!.props.modifiers).toEqual([{ testID: 'conversation-archive' }])
    expect(items[0]!.props.elementColors).toEqual({ textColor: 'red' })
    expect(items[1]!.props.enabled).toBe(false)
    await act(() => items[0]!.props.onClick())
    expect(renderer.root.findByType('ComposeMenu' as never).props.expanded).toBe(false)
    expect(options.onSelect).toHaveBeenCalledWith('conversation-archive')
  })
  it('keeps iOS row content mounted without eager SwiftUI menus and rejects stale choices', async () => {
    const options = props()
    const row = (disabled = false, actions = options.actions) => (
      <IOSMenu
        {...options}
        actions={actions}
        disabled={disabled}
        trigger="longPress"
        width={undefined}
        testID="row-menu"
        triggerTestID="row-trigger"
      >
        {input => React.createElement('ConversationRow', input)}
      </IOSMenu>
    )
    await act(() => {
      renderer = create(row())
    })
    const host = () => renderer.root.findByType('UIKitRowMenu' as never)
    const select = (id: string, label: string) =>
      host().props.onMenuAction({ nativeEvent: { id, label } })
    const content = host().findByType('ConversationRow' as never)
    expect(renderer.root.findAllByType('SwiftUIHost' as never)).toHaveLength(0)
    expect(renderer.root.findAllByType('SwiftUIButton' as never)).toHaveLength(0)
    expect(host().props.style).toEqual({ width: '100%', minHeight: 36 })
    expect(host().props.testID).toBe('row-menu')
    expect(host().findByProps({ testID: 'row-trigger' })).toBeDefined()
    expect(host().props.menu).toEqual({
      title: options.title,
      disabled: false,
      actions: options.actions,
    })
    expect(content.props.onLongPress).toBeUndefined()
    select('conversation-files', '文件')
    select('conversation-settings', '连接设置')
    const pin = {
      id: 'conversation-pin',
      title: '置顶',
      icon: 'pin',
      disabled: false,
      section: 'conversation',
    } as const
    await act(() => renderer.update(row(false, [pin])))
    await act(() => renderer.update(row(false, [{ ...pin, title: '取消置顶' }])))
    select(pin.id, pin.title)
    await act(() => renderer.update(row(true)))
    expect(host().props.menu.disabled).toBe(true)
    expect(content.props.disabled).toBe(true)
    select('conversation-archive', '归档')
    await act(() => renderer.update(row(false, [options.actions[1]!])))
    select('conversation-archive', '归档')
    expect(options.onSelect).not.toHaveBeenCalled()
    await act(() => renderer.update(row()))
    expect(host().findByType('ConversationRow' as never)).toBe(content)
    select('conversation-archive', '归档')
    expect(options.onSelect).toHaveBeenCalledExactlyOnceWith('conversation-archive')
    await act(() => renderer.update(row(false, [pin])))
    select(pin.id, pin.title)
    expect(options.onSelect).toHaveBeenLastCalledWith(pin.id)
  })

  it('opens the Android native popup only on a row hold while keeping its tap independent', async () => {
    const options = props()
    const navigate = vi.fn()
    await act(() => {
      renderer = create(
        <AndroidMenu {...options} trigger="longPress" width={undefined}>
          {input => React.createElement('ConversationRow', { ...input, onPress: navigate })}
        </AndroidMenu>
      )
    })
    const row = () => renderer.root.findByType('ConversationRow' as never)
    const menu = () => renderer.root.findByType('ComposeMenu' as never)
    expect(renderer.root.findByType('ComposeHost' as never).props.style).toEqual({
      width: '100%',
      minHeight: 36,
    })
    await act(() => row().props.onPress())
    expect(navigate).toHaveBeenCalledOnce()
    expect(menu().props.expanded).toBe(false)
    await act(() => row().props.onLongPress())
    expect(menu().props.expanded).toBe(true)
    expect(options.onSelect).not.toHaveBeenCalled()
    await act(() => menu().props.onDismissRequest())
    expect(menu().props.expanded).toBe(false)
  })
})
