import Ionicons from '@expo/vector-icons/Ionicons'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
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

export interface ConfirmActionOption {
  id: string
  label: string
  description?: string
}

export interface ConfirmActionSheetProps {
  visible: boolean
  icon?: keyof typeof Ionicons.glyphMap
  tone?: 'warning' | 'neutral'
  title: string
  description: string
  scopeTitle?: string
  scopeDetailLabel?: string
  scopeDetailValue?: string
  scopeDetailIcon?: keyof typeof Ionicons.glyphMap
  optionsTitle?: string
  options?: readonly ConfirmActionOption[]
  selectedOptionId?: string
  onSelectOption?: (id: string) => void
  footnote?: string
  confirmLabel: string
  destructiveConfirm?: boolean
  cancelLabel?: string
  onConfirm: () => void
  onDismiss: () => void
  testIDPrefix?: string
}

export function ConfirmActionSheet({
  visible,
  icon = 'shield-checkmark-outline',
  tone = 'warning',
  title,
  description,
  scopeTitle,
  scopeDetailLabel,
  scopeDetailValue,
  scopeDetailIcon = 'laptop-outline',
  optionsTitle,
  options,
  selectedOptionId,
  onSelectOption,
  footnote,
  confirmLabel,
  destructiveConfirm = false,
  cancelLabel = '取消',
  onConfirm,
  onDismiss,
  testIDPrefix = 'confirm-action-sheet',
}: ConfirmActionSheetProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const [presented, setPresented] = useState(visible)
  const [reduceMotion, setReduceMotion] = useState(false)
  const progress = useRef(new Animated.Value(visible ? 1 : 0)).current
  const closing = useRef(false)
  const activeRef = useRef(visible)
  activeRef.current = visible

  useEffect(
    () => () => {
      activeRef.current = false
      progress.stopAnimation()
    },
    [progress]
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
      return
    }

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
  }, [progress, reduceMotion, visible])

  const close = useCallback(
    (afterClose?: () => void) => {
      if (closing.current || !activeRef.current) return
      closing.current = true
      progress.stopAnimation()

      const finish = () => {
        if (!activeRef.current) return
        onDismiss()
        afterClose?.()
      }

      if (reduceMotion) {
        finish()
        return
      }

      Animated.timing(progress, {
        duration: 180,
        easing: Easing.in(Easing.cubic),
        toValue: 0,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished && activeRef.current) finish()
        else closing.current = false
      })
    },
    [onDismiss, progress, reduceMotion]
  )

  const sheetTranslateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [56, 0],
  })

  const badgeBg =
    tone === 'warning'
      ? theme.dark
        ? 'rgba(255, 69, 58, 0.16)'
        : 'rgba(220, 38, 38, 0.10)'
      : tokens.compactTagBg
  const badgeColor = tone === 'warning' ? tokens.danger : theme.colors.onSurface

  return (
    <Modal
      animationType="none"
      navigationBarTranslucent
      onRequestClose={() => close()}
      presentationStyle="overFullScreen"
      statusBarTranslucent
      transparent
      visible={presented}
    >
      <View style={styles.layer}>
        <Animated.View
          pointerEvents="none"
          style={[styles.backdrop, { backgroundColor: tokens.sheetBackdrop, opacity: progress }]}
        />
        <Pressable
          accessibilityLabel={`关闭${title}`}
          accessibilityRole="button"
          onPress={() => close()}
          style={styles.dismissArea}
          testID={`${testIDPrefix}-dismiss`}
        />
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: tokens.cardSurface,
              borderColor: tokens.cardBorder,
              marginBottom: Math.max(insets.bottom, Platform.OS === 'ios' ? 12 : 10),
              transform: [{ translateY: reduceMotion ? 0 : sheetTranslateY }],
            },
          ]}
          testID={testIDPrefix}
        >
          <ScrollView
            bounces={false}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
            style={styles.scroll}
          >
            <View style={[styles.iconBadge, { backgroundColor: badgeBg }]}>
              <Ionicons color={badgeColor} name={icon} size={26} />
            </View>

            <Text style={[styles.title, { color: theme.colors.onSurface }]} variant="titleLarge">
              {title}
            </Text>
            <Text
              style={[styles.description, { color: theme.colors.onSurfaceVariant }]}
              variant="bodyMedium"
            >
              {description}
            </Text>

            {scopeTitle || scopeDetailValue ? (
              <View
                style={[
                  styles.scopeCard,
                  { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
                ]}
              >
                {scopeTitle ? (
                  <Text
                    style={[styles.scopeTitle, { color: theme.colors.onSurface }]}
                    variant="bodyMedium"
                  >
                    {scopeTitle}
                  </Text>
                ) : null}
                {scopeTitle && scopeDetailValue ? (
                  <View style={[styles.scopeDivider, { backgroundColor: tokens.separator }]} />
                ) : null}
                {scopeDetailValue ? (
                  <View style={styles.scopeMetaRow}>
                    <Ionicons
                      color={theme.colors.onSurfaceVariant}
                      name={scopeDetailIcon}
                      size={18}
                    />
                    <View style={styles.scopeMetaText}>
                      <Text
                        numberOfLines={1}
                        style={[styles.scopeMetaValue, { color: theme.colors.onSurface }]}
                        variant="bodyMedium"
                      >
                        {scopeDetailValue}
                      </Text>
                      {scopeDetailLabel ? (
                        <Text
                          numberOfLines={1}
                          style={[styles.scopeMetaLabel, { color: theme.colors.onSurfaceVariant }]}
                          variant="bodySmall"
                        >
                          {scopeDetailLabel}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}

            {options?.length ? (
              <View style={styles.optionsSection}>
                {optionsTitle ? (
                  <Text
                    style={[styles.optionsTitle, { color: theme.colors.onSurfaceVariant }]}
                    variant="labelMedium"
                  >
                    {optionsTitle}
                  </Text>
                ) : null}
                <View
                  accessibilityRole="radiogroup"
                  style={[
                    styles.optionsCard,
                    { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
                  ]}
                >
                  {options.map((option, index) => {
                    const selected = option.id === selectedOptionId
                    return (
                      <View key={option.id}>
                        {index > 0 ? (
                          <View
                            style={[styles.optionDivider, { backgroundColor: tokens.separator }]}
                          />
                        ) : null}
                        <Pressable
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected }}
                          onPress={() => {
                            if (closing.current || !activeRef.current) return
                            onSelectOption?.(option.id)
                          }}
                          style={({ pressed }) => [
                            styles.optionRow,
                            selected && {
                              backgroundColor: theme.dark
                                ? 'rgba(255,255,255,0.06)'
                                : 'rgba(15,23,42,0.04)',
                            },
                            pressed && styles.pressed,
                          ]}
                          testID={`${testIDPrefix}-option-${option.id}`}
                        >
                          <View
                            style={[
                              styles.radioOuter,
                              {
                                borderColor: selected
                                  ? option.id === 'automatic'
                                    ? tokens.danger
                                    : tokens.primaryFill
                                  : theme.colors.outline,
                              },
                            ]}
                          >
                            {selected ? (
                              <View
                                style={[
                                  styles.radioInner,
                                  {
                                    backgroundColor:
                                      option.id === 'automatic'
                                        ? tokens.danger
                                        : tokens.primaryFill,
                                  },
                                ]}
                              />
                            ) : null}
                          </View>
                          <View style={styles.optionText}>
                            <Text
                              style={[styles.optionLabel, { color: theme.colors.onSurface }]}
                              variant="bodyMedium"
                            >
                              {option.label}
                            </Text>
                            {option.description ? (
                              <Text
                                style={[
                                  styles.optionDescription,
                                  { color: theme.colors.onSurfaceVariant },
                                ]}
                                variant="bodySmall"
                              >
                                {option.description}
                              </Text>
                            ) : null}
                          </View>
                        </Pressable>
                      </View>
                    )
                  })}
                </View>
              </View>
            ) : null}

            {footnote ? (
              <Text
                style={[styles.footnote, { color: theme.colors.onSurfaceVariant }]}
                variant="bodySmall"
              >
                {footnote}
              </Text>
            ) : null}
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => close(onConfirm)}
              style={({ pressed }) => [
                styles.primaryButton,
                { backgroundColor: destructiveConfirm ? tokens.danger : tokens.primaryFill },
                pressed && styles.pressed,
              ]}
              testID={`${testIDPrefix}-confirm`}
            >
              <Text
                style={[
                  styles.primaryButtonLabel,
                  { color: destructiveConfirm ? '#ffffff' : tokens.primaryInk },
                ]}
              >
                {confirmLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => close()}
              style={({ pressed }) => [
                styles.cancelButton,
                { backgroundColor: tokens.compactTagBg },
                pressed && styles.pressed,
              ]}
              testID={`${testIDPrefix}-cancel`}
            >
              <Text style={[styles.cancelButtonLabel, { color: theme.colors.onSurface }]}>
                {cancelLabel}
              </Text>
            </Pressable>
          </View>
        </Animated.View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  layer: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', inset: 0 },
  dismissArea: { position: 'absolute', inset: 0 },
  sheet: {
    maxHeight: '86%',
    marginHorizontal: 10,
    borderRadius: 34,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 22,
    paddingTop: 28,
    paddingBottom: 18,
    alignItems: 'center',
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 26,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  scroll: { width: '100%' },
  scrollContent: { alignItems: 'center' },
  iconBadge: {
    width: 54,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  title: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    textAlign: 'center',
  },
  description: {
    marginTop: 8,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    paddingHorizontal: 6,
  },
  scopeCard: {
    width: '100%',
    marginTop: 18,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  scopeTitle: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  scopeDivider: {
    height: StyleSheet.hairlineWidth,
  },
  scopeMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
  },
  scopeMetaText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  scopeMetaValue: {
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '600',
  },
  scopeMetaLabel: {
    fontSize: 12,
    lineHeight: 16,
  },
  optionsSection: {
    width: '100%',
    marginTop: 14,
    gap: 8,
  },
  optionsTitle: {
    paddingHorizontal: 4,
    fontSize: 12,
    fontWeight: '600',
  },
  optionsCard: {
    width: '100%',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  optionDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 44,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 52,
  },
  radioOuter: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  radioInner: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  optionText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionLabel: {
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '600',
  },
  optionDescription: {
    fontSize: 12,
    lineHeight: 16,
  },
  footnote: {
    marginTop: 14,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
  },
  actions: {
    width: '100%',
    marginTop: 18,
    gap: 10,
  },
  primaryButton: {
    width: '100%',
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonLabel: {
    fontSize: 16,
    fontWeight: '600',
  },
  cancelButton: {
    width: '100%',
    height: 50,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelButtonLabel: {
    fontSize: 16,
    fontWeight: '600',
  },
  pressed: { opacity: 0.78 },
})
