import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import {
  ActivityIndicator,
  Animated,
  Easing,
  Keyboard,
  Pressable,
  StyleSheet,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { conversationListLayout as layout } from '@/domain/drawerLayout'
import { mobileTokens } from '@/mobileTokens'
import type { ConversationItem } from '@/types/runtime'
import { ConversationMenu, type ConversationMenuActions } from './ConversationMenu'
import { SwipeArchiveRow } from './SwipeArchiveRow'

export type GroupedCardPosition = 'single' | 'first' | 'middle' | 'last'

export const ConversationListRow = memo(function ConversationListRow({
  conversation,
  selected,
  conversationActions,
  open,
  swipeKey,
  setOpenSwipeKey,
  onSelect,
  cardPosition,
  showSeparator = false,
  pinned = false,
  revealIndex,
}: {
  conversation: ConversationItem
  selected: boolean
  conversationActions?: (item: ConversationItem) => ConversationMenuActions
  open: boolean
  swipeKey: string
  setOpenSwipeKey: Dispatch<SetStateAction<string | null>>
  onSelect: (conversation: ConversationItem) => void
  cardPosition?: GroupedCardPosition
  showSeparator?: boolean
  pinned?: boolean
  revealIndex?: number
}) {
  const actions = conversationActions?.(conversation)
  const onClose = () => setOpenSwipeKey(current => (current === swipeKey ? null : current))
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const isChild = conversation.projectName !== null && !pinned
  const grouped = Boolean(cardPosition)
  const shouldReveal = revealIndex !== undefined
  const [revealOpacity] = useState(() => new Animated.Value(shouldReveal ? 0 : 1))
  const [revealTranslateY] = useState(() => new Animated.Value(shouldReveal ? -12 : 0))

  useEffect(() => {
    if (revealIndex === undefined) {
      revealOpacity.setValue(1)
      revealTranslateY.setValue(0)
      return
    }
    const delay = Math.min(revealIndex, 7) * 24
    const animation = Animated.parallel([
      Animated.timing(revealOpacity, {
        toValue: 1,
        duration: 210,
        delay,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(revealTranslateY, {
        toValue: 0,
        duration: 230,
        delay,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    ])
    animation.start()
    return () => animation.stop()
  }, [revealIndex, revealOpacity, revealTranslateY])
  const styles = useMemo(
    () =>
      StyleSheet.create({
        rowOuter: {
          marginHorizontal: grouped ? 10 : 20,
          backgroundColor: 'transparent',
        },
        row: {
          minHeight: layout.rowHeight,
          borderRadius: 12,
          backgroundColor: 'transparent',
          overflow: 'hidden',
        },
        projectRow: grouped ? {} : { marginLeft: 52 },
        separator: {
          height: StyleSheet.hairlineWidth ?? 1,
          marginLeft: 42,
          marginRight: 10,
          backgroundColor: tokens.separator,
        },
        pressable: {
          borderRadius: 12,
        },
        content: {
          minHeight: layout.rowHeight,
          width: '100%',
          paddingVertical: layout.verticalPadding,
          paddingLeft: grouped ? (isChild ? 42 : 10) : 4,
          paddingRight: grouped ? 10 : 4,
          flexDirection: 'row',
          alignItems: 'center',
          gap: layout.iconGap,
        },
        iconSlot: {
          width: 22,
          alignItems: 'center',
          justifyContent: 'center',
        },
        textBlock: { flex: 1, minWidth: 0, gap: 3 },
        title: {
          color: theme.colors.onBackground,
          lineHeight: layout.titleLineHeight,
          fontWeight: isChild ? '400' : '500',
          includeFontPadding: false,
        },
        subtitle: {
          color: theme.colors.onSurfaceVariant,
          fontSize: 13,
          lineHeight: 17,
          letterSpacing: -0.1,
          includeFontPadding: false,
        },
        selected: { backgroundColor: tokens.rowHighlight },
        pressed: { backgroundColor: tokens.rowHighlight },
      }),
    [grouped, isChild, theme.colors, tokens]
  )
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
      style={({ pressed }) => [styles.pressable, pressed && styles.pressed]}
      testID={`conversation-${conversation.address.taskId}`}
    >
      <View style={styles.content}>
        {grouped && !isChild ? (
          <View style={styles.iconSlot}>
            <Ionicons
              color={theme.colors.onSurfaceVariant}
              name={pinned ? 'pin-outline' : 'time-outline'}
              size={layout.iconSize}
            />
          </View>
        ) : null}
        <View style={styles.textBlock}>
          <Text numberOfLines={1} style={styles.title} variant="bodyMedium">
            {conversation.title}
          </Text>
          {grouped && !isChild && conversation.projectName ? (
            <Text numberOfLines={1} style={styles.subtitle} variant="bodySmall">
              {conversation.projectName}
            </Text>
          ) : null}
        </View>
        {conversation.running ? <ActivityIndicator color={tokens.accentInk} size="small" /> : null}
      </View>
    </Pressable>
  )
  return (
    <Animated.View
      style={[
        styles.rowOuter,
        isChild && styles.projectRow,
        shouldReveal && {
          opacity: revealOpacity,
          transform: [{ translateY: revealTranslateY }],
        },
      ]}
    >
      {showSeparator ? <View style={styles.separator} /> : null}
      <View style={[styles.row, selected && styles.selected]}>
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
                backgroundColor={grouped ? tokens.canvasMist : undefined}
                selectedBackgroundColor={tokens.rowHighlight}
                grouped={grouped}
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
    </Animated.View>
  )
})
