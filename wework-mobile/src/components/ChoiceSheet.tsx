import Ionicons from '@expo/vector-icons/Ionicons'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { mobileTokens } from '@/mobileTokens'
import { LiquidGlassSurface } from './LiquidGlass'

export interface Choice {
  id: string
  label: string
  detail?: string
  wrapDetail?: boolean
  icon?: keyof typeof Ionicons.glyphMap
  sectionTitle?: string
  tone?: 'default' | 'danger'
  separatorAfter?: boolean
  selected: boolean
  disabled?: boolean
  onPress: () => void
  onAfterDismiss?: () => void
}

interface ChoiceGroup {
  title?: string
  items: Choice[]
}

function groupChoices(choices: Choice[]): ChoiceGroup[] {
  const groups: ChoiceGroup[] = []
  let current: ChoiceGroup | null = null
  for (const choice of choices) {
    if (!current || choice.sectionTitle) {
      current = { title: choice.sectionTitle, items: [] }
      groups.push(current)
    }
    current.items.push(choice)
    if (choice.separatorAfter) {
      current = null
    }
  }
  return groups
}

export function ChoiceSheet({
  choices,
  children,
  icon,
  iconTone = 'neutral',
  liquidGlass = false,
  onDismiss,
  subtitle,
  testIDPrefix,
  title,
  visible,
}: {
  choices: Choice[]
  children?: ReactNode
  icon?: keyof typeof Ionicons.glyphMap
  iconTone?: 'neutral' | 'warning'
  liquidGlass?: boolean
  onDismiss: () => void
  subtitle?: string
  testIDPrefix: string
  title: string
  visible: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const [presented, setPresented] = useState(visible)
  const [reduceMotion, setReduceMotion] = useState(false)
  const progress = useRef(new Animated.Value(visible ? 1 : 0)).current
  const closing = useRef(false)
  const pendingAfterDismiss = useRef<(() => void) | null>(null)
  const fallbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimer.current !== null) {
      clearTimeout(fallbackTimer.current)
      fallbackTimer.current = null
    }
  }, [])

  const flushAfterDismiss = useCallback(() => {
    clearFallbackTimer()
    const action = pendingAfterDismiss.current
    if (!action) return
    pendingAfterDismiss.current = null
    action()
  }, [clearFallbackTimer])

  useEffect(
    () => () => {
      clearFallbackTimer()
      pendingAfterDismiss.current = null
      progress.stopAnimation()
    },
    [clearFallbackTimer, progress]
  )

  useEffect(() => {
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion)
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion)
    return () => subscription.remove()
  }, [])

  useEffect(() => {
    if (!visible) {
      progress.stopAnimation()
      setPresented(false)
      closing.current = false
      if (pendingAfterDismiss.current) {
        if (Platform.OS === 'ios') {
          clearFallbackTimer()
          // Native Modal.onDismiss fires after UIKit finishes dismissing the modal VC;
          // the timer only acts as a safeguard when Modal.onDismiss is unavailable (e.g. mocks).
          fallbackTimer.current = setTimeout(flushAfterDismiss, 250)
        } else {
          flushAfterDismiss()
        }
      }
      return
    }

    clearFallbackTimer()
    pendingAfterDismiss.current = null
    setPresented(true)
    progress.stopAnimation()
    progress.setValue(reduceMotion ? 1 : 0)
    if (reduceMotion) return

    Animated.timing(progress, {
      duration: 240,
      easing: Easing.out(Easing.cubic),
      toValue: 1,
      useNativeDriver: true,
    }).start()
  }, [clearFallbackTimer, flushAfterDismiss, progress, reduceMotion, visible])

  const dismiss = useCallback(
    (clearPending = true) => {
      if (!visible || closing.current) return
      if (clearPending) pendingAfterDismiss.current = null
      closing.current = true
      progress.stopAnimation()

      if (reduceMotion) {
        onDismiss()
        return
      }

      Animated.timing(progress, {
        duration: 180,
        easing: Easing.in(Easing.cubic),
        toValue: 0,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) onDismiss()
        else {
          pendingAfterDismiss.current = null
          closing.current = false
        }
      })
    },
    [onDismiss, progress, reduceMotion, visible]
  )

  const backdropOpacity = progress
  const sheetTranslateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [52, 0],
  })

  const groups = groupChoices(choices)
  const badgeBg =
    iconTone === 'warning'
      ? theme.dark
        ? 'rgba(255, 69, 58, 0.16)'
        : 'rgba(220, 38, 38, 0.10)'
      : theme.dark
        ? 'rgba(255, 255, 255, 0.08)'
        : 'rgba(15, 23, 42, 0.06)'
  const badgeColor = iconTone === 'warning' ? tokens.danger : theme.colors.onSurface

  return (
    <Modal
      animationType="none"
      navigationBarTranslucent
      onDismiss={flushAfterDismiss}
      onRequestClose={() => dismiss(true)}
      presentationStyle="overFullScreen"
      statusBarTranslucent
      transparent
      visible={presented}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.sheetLayer}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.sheetBackdrop,
            {
              backgroundColor: tokens.sheetBackdrop,
              opacity: backdropOpacity,
            },
          ]}
        />
        <Pressable
          accessibilityLabel={`关闭${title}选择`}
          accessibilityRole="button"
          onPress={() => dismiss(true)}
          style={styles.sheetDismissLayer}
          testID={`${testIDPrefix}-dismiss`}
        />
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: liquidGlass ? 'transparent' : tokens.cardSurface,
              borderColor: tokens.cardBorder,
              marginBottom: Math.max(insets.bottom, Platform.OS === 'ios' ? 12 : 10),
              transform: [{ translateY: reduceMotion ? 0 : sheetTranslateY }],
            },
          ]}
        >
          {liquidGlass ? (
            <LiquidGlassSurface
              colorScheme={theme.dark ? 'dark' : 'light'}
              glassEffectStyle="regular"
              isInteractive={false}
              fallbackStyle={{
                backgroundColor: tokens.cardSurface,
                borderColor: tokens.cardBorder,
              }}
              style={styles.glass}
            >
              {null}
            </LiquidGlassSurface>
          ) : null}
          <View style={styles.sheetHeader}>
            {icon ? (
              <View style={[styles.iconBadge, { backgroundColor: badgeBg }]}>
                <Ionicons color={badgeColor} name={icon} size={24} />
              </View>
            ) : (
              <View style={[styles.sheetHandle, { backgroundColor: tokens.sheetHandle }]} />
            )}
            <Text
              style={[styles.sheetTitle, { color: theme.colors.onSurface }]}
              variant="titleLarge"
            >
              {title}
            </Text>
            {subtitle ? (
              <Text
                style={[styles.sheetSubtitle, { color: theme.colors.onSurfaceVariant }]}
                variant="bodySmall"
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          {children}
          <ScrollView
            bounces={false}
            contentContainerStyle={styles.sheetContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {groups.map((group, groupIndex) => (
              <View key={group.title ?? `group-${groupIndex}`} style={styles.groupBlock}>
                {group.title ? (
                  <Text
                    style={[styles.sectionTitle, { color: theme.colors.onSurfaceVariant }]}
                    variant="labelSmall"
                  >
                    {group.title}
                  </Text>
                ) : null}
                <View
                  style={[
                    styles.groupCard,
                    {
                      backgroundColor: tokens.compactTagBg,
                      borderColor: tokens.cardBorder,
                    },
                  ]}
                >
                  {group.items.map((choice, itemIndex) => {
                    const isDanger = choice.tone === 'danger'
                    const iconBg =
                      choice.selected && isDanger
                        ? theme.dark
                          ? 'rgba(255, 69, 58, 0.18)'
                          : 'rgba(220, 38, 38, 0.10)'
                        : choice.selected
                          ? tokens.primaryFill
                          : tokens.cardSurface
                    const iconColor =
                      choice.selected && isDanger
                        ? tokens.danger
                        : choice.selected
                          ? tokens.primaryInk
                          : isDanger
                            ? tokens.danger
                            : theme.colors.onSurfaceVariant
                    return (
                      <View key={choice.id}>
                        {itemIndex > 0 ? (
                          <View
                            style={[styles.itemDivider, { backgroundColor: tokens.separator }]}
                          />
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          disabled={choice.disabled}
                          accessibilityState={{
                            disabled: choice.disabled,
                            selected: choice.selected,
                          }}
                          onPress={() => {
                            if (!visible || closing.current) return
                            pendingAfterDismiss.current = choice.onAfterDismiss ?? null
                            choice.onPress()
                            dismiss(false)
                          }}
                          style={({ pressed }) => [
                            styles.choice,
                            choice.disabled && { opacity: 0.45 },
                            pressed && styles.pressed,
                          ]}
                          testID={`${testIDPrefix}-${choice.id}`}
                        >
                          {choice.icon ? (
                            <View style={[styles.choiceIconBadge, { backgroundColor: iconBg }]}>
                              <Ionicons color={iconColor} name={choice.icon} size={17} />
                            </View>
                          ) : null}
                          <View style={styles.choiceText}>
                            <Text
                              style={[
                                styles.choiceLabel,
                                {
                                  color:
                                    isDanger && choice.selected
                                      ? tokens.danger
                                      : theme.colors.onSurface,
                                },
                              ]}
                              variant="bodyLarge"
                            >
                              {choice.label}
                            </Text>
                            {choice.detail ? (
                              <Text
                                numberOfLines={choice.wrapDetail ? undefined : 2}
                                style={[
                                  styles.choiceDetail,
                                  {
                                    color: choice.wrapDetail
                                      ? theme.colors.tertiary
                                      : theme.colors.onSurfaceVariant,
                                  },
                                ]}
                                variant="bodySmall"
                              >
                                {choice.detail}
                              </Text>
                            ) : null}
                          </View>
                          {choice.selected ? (
                            <Ionicons
                              color={isDanger ? tokens.danger : theme.colors.onSurface}
                              name="checkmark-circle"
                              size={22}
                            />
                          ) : null}
                        </Pressable>
                      </View>
                    )
                  })}
                </View>
              </View>
            ))}
          </ScrollView>
          <View style={styles.footer}>
            <Pressable
              accessibilityLabel="关闭"
              accessibilityRole="button"
              onPress={() => dismiss(true)}
              testID={`${testIDPrefix}-close`}
              style={({ pressed }) => [
                styles.cancelButton,
                { backgroundColor: tokens.compactTagBg },
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.cancelLabel, { color: theme.colors.onSurface }]}>关闭</Text>
            </Pressable>
          </View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.65 },
  sheetLayer: { flex: 1, justifyContent: 'flex-end' },
  sheetBackdrop: { position: 'absolute', inset: 0 },
  sheetDismissLayer: { position: 'absolute', inset: 0 },
  glass: { position: 'absolute', inset: 0, borderRadius: 34 },
  sheet: {
    maxHeight: '80%',
    marginHorizontal: 12,
    borderRadius: 34,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10,
  },
  sheetHeader: {
    alignItems: 'center',
    paddingHorizontal: 22,
    paddingTop: 22,
    paddingBottom: 14,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    marginTop: -10,
    marginBottom: 14,
  },
  iconBadge: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    letterSpacing: -0.3,
    textAlign: 'center',
  },
  sheetSubtitle: {
    marginTop: 5,
    fontSize: 13.5,
    lineHeight: 19,
    textAlign: 'center',
  },
  sheetContent: { paddingHorizontal: 18, paddingBottom: 8, gap: 14 },
  groupBlock: { gap: 6 },
  sectionTitle: {
    paddingHorizontal: 6,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  groupCard: {
    borderRadius: 18,
    borderWidth: 1,
    overflow: 'hidden',
  },
  itemDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 56,
  },
  choice: {
    minHeight: 56,
    paddingVertical: 11,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  choiceIconBadge: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceText: { flex: 1, gap: 2 },
  choiceLabel: { fontSize: 15.5, lineHeight: 21, fontWeight: '600' },
  choiceDetail: { fontSize: 12.5, lineHeight: 17 },
  footer: {
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 18,
  },
  cancelButton: {
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelLabel: { fontSize: 15.5, fontWeight: '600' },
})
