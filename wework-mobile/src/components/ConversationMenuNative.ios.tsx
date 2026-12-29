import { Button, Host, Menu, RNHostView, Section } from '@expo/ui/swift-ui'
import { accessibilityLabel, buttonStyle, disabled } from '@expo/ui/swift-ui/modifiers'
import { requireNativeView } from 'expo'
import { View, type NativeSyntheticEvent, type ViewProps } from 'react-native'
import { conversationListLayout as layout } from '@/domain/drawerLayout'
import type { ConversationMenuNativeProps } from './ConversationMenuNative.types'

interface RowMenuProps extends ViewProps {
  menu: Pick<ConversationMenuNativeProps, 'title' | 'disabled' | 'actions'>
  dark: boolean
  onMenuAction: (event: NativeSyntheticEvent<{ id: string; label: string }>) => void
}

const RowMenu = requireNativeView<RowMenuProps>('WeworkRowMenu')

export function ConversationMenuNative(props: ConversationMenuNativeProps) {
  const children =
    typeof props.children === 'function'
      ? props.children({ disabled: props.disabled })
      : props.children
  const testID = props.testID ?? 'conversation-menu'
  if (props.trigger === 'longPress') {
    return (
      <RowMenu
        menu={{ title: props.title, disabled: props.disabled, actions: props.actions }}
        dark={props.colorScheme === 'dark'}
        onMenuAction={({ nativeEvent: { id, label } }) => {
          // Pin and unpin share an ID. Ignore a queued choice if the displayed command changed.
          if (
            !props.disabled &&
            props.actions.some(
              action => action.id === id && action.title === label && !action.disabled
            )
          )
            props.onSelect(id)
        }}
        style={{ width: '100%', minHeight: layout.rowHeight }}
        testID={testID}
      >
        <View testID={props.triggerTestID}>{children}</View>
      </RowMenu>
    )
  }

  const items = [...new Set(props.actions.map(action => action.section))].map(section => (
    <Section key={section} title={section === 'conversation' ? props.title : undefined}>
      {props.actions
        .filter(action => action.section === section)
        .map(action => (
          <Button
            key={action.id}
            label={action.title}
            modifiers={[disabled(action.disabled)]}
            onPress={() => {
              if (!props.disabled && !action.disabled) props.onSelect(action.id)
            }}
            role={action.destructive ? 'destructive' : undefined}
            systemImage={action.icon}
            testID={action.id}
          />
        ))}
    </Section>
  ))
  return (
    <Host
      colorScheme={props.colorScheme}
      ignoreSafeArea="all"
      matchContents
      style={{ width: props.width, height: props.height ?? 44 }}
      testID={testID}
    >
      <Menu
        label={<RNHostView matchContents>{children}</RNHostView>}
        modifiers={[
          buttonStyle('plain'),
          accessibilityLabel(props.accessibilityLabel ?? '更多'),
          disabled(props.disabled),
        ]}
        testID={props.triggerTestID ?? 'more-actions'}
      >
        {items}
      </Menu>
    </Host>
  )
}
