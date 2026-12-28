import { memo, type Dispatch, type SetStateAction } from 'react'
import { ActivityIndicator, Keyboard, Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { conversationListLayout as layout } from '@/domain/drawerLayout'
import type { ConversationItem } from '@/types/runtime'
import { ConversationMenu, type ConversationMenuActions } from './ConversationMenu'
import { SwipeArchiveRow } from './SwipeArchiveRow'

export const ConversationListRow = memo(function ConversationListRow({
  conversation,
  selected,
  conversationActions,
  open,
  swipeKey,
  setOpenSwipeKey,
  onSelect,
}: {
  conversation: ConversationItem
  selected: boolean
  conversationActions?: (item: ConversationItem) => ConversationMenuActions
  open: boolean
  swipeKey: string
  setOpenSwipeKey: Dispatch<SetStateAction<string | null>>
  onSelect: (conversation: ConversationItem) => void
}) {
  const actions = conversationActions?.(conversation)
  const onClose = () => setOpenSwipeKey(current => (current === swipeKey ? null : current))
  const { colors } = useTheme()
  const highlight = { backgroundColor: colors.surfaceVariant }
  const openConversation = () => onSelect(conversation)
  const renderPressable = (
    onPress: () => void,
    onLongPress?: () => void,
    disabled = false,
    onArchive?: () => void
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={conversation.title}
      accessibilityState={{ selected, disabled }}
      accessibilityValue={conversation.running ? { text: '运行中' } : undefined}
      accessibilityActions={onArchive ? [{ name: 'archive', label: '归档' }] : undefined}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'archive' && !disabled) onArchive?.()
      }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      style={({ pressed }) => [styles.content, pressed && highlight]}
      testID={`conversation-${conversation.address.taskId}`}
    >
      <Text
        numberOfLines={1}
        style={[styles.title, { color: colors.onBackground }]}
        variant="bodyMedium"
      >
        {conversation.title}
      </Text>
      {conversation.running ? (
        <ActivityIndicator color={colors.onSurfaceVariant} size="small" />
      ) : null}
    </Pressable>
  )
  return (
    <View
      style={[
        styles.row,
        !conversation.pinned && conversation.projectName !== null && styles.projectRow,
        selected && highlight,
      ]}
    >
      {actions ? (
        <ConversationMenu
          {...actions}
          address={conversation.address}
          title={conversation.title}
          listItem
          onAction={onClose}
          testID={`conversation-menu-${conversation.address.deviceId}-${conversation.address.taskId}`}
          renderRow={({ disabled, onLongPress, onArchive }) => (
            <SwipeArchiveRow
              open={open}
              disabled={disabled}
              selected={selected}
              onOpen={() => setOpenSwipeKey(swipeKey)}
              onClose={onClose}
              onSwipeStart={() => {
                Keyboard.dismiss()
                setOpenSwipeKey(current => (current === swipeKey ? current : null))
              }}
              onPress={openConversation}
              onArchive={onArchive}
              testID={`conversation-swipe-${conversation.address.deviceId}-${conversation.address.taskId}`}
            >
              {onPress => renderPressable(onPress, onLongPress, disabled, onArchive)}
            </SwipeArchiveRow>
          )}
        />
      ) : (
        renderPressable(openConversation)
      )}
    </View>
  )
})

const styles = StyleSheet.create({
  row: { marginHorizontal: layout.gutter, borderRadius: 10, overflow: 'hidden' },
  projectRow: { marginLeft: layout.nestedGutter },
  content: {
    minHeight: layout.rowHeight,
    width: '100%',
    paddingHorizontal: layout.horizontalPadding,
    paddingVertical: layout.verticalPadding,
    flexDirection: 'row',
    alignItems: 'center',
    gap: layout.iconGap,
  },
  title: { flex: 1, lineHeight: layout.titleLineHeight },
})
