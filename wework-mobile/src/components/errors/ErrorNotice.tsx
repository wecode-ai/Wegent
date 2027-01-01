import Ionicons from '@expo/vector-icons/Ionicons'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { describeMobileError } from '@/domain/errorPresentation'
import { mobileTokens } from '@/mobileTokens'
import { copyErrorDetails, showErrorAlert } from '@/services/errorAlerts'

export function ErrorNotice({
  error,
  title,
  testID = 'error-notice',
  retryTestID = `${testID}-retry`,
  detailsTestID = `${testID}-copy-details`,
  copyMessage,
  onRetry,
  dismiss,
}: {
  error: unknown
  title?: string
  testID?: string
  retryTestID?: string
  detailsTestID?: string
  copyMessage?: boolean
  onRetry?: () => void | Promise<unknown>
  dismiss?: { message: string; onPress: () => void }
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const presentation = describeMobileError(error, title, copyMessage || Boolean(dismiss))
  const [copied, setCopied] = useState<string>()
  const details = presentation.details
  return (
    <View
      testID={testID}
      style={[
        styles.notice,
        { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
      ]}
    >
      <View style={[styles.iconBadge, { backgroundColor: tokens.compactTagBg }]}>
        <Ionicons
          accessible={false}
          importantForAccessibility="no"
          name="alert-circle-outline"
          size={18}
          color={tokens.danger}
        />
      </View>
      <View style={styles.content}>
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={styles.textGroup}
        >
          <Text variant="labelLarge" style={{ color: theme.colors.onSurface, fontWeight: '600' }}>
            {presentation.title}
          </Text>
          <Text variant="bodyMedium" style={{ color: theme.colors.onSurfaceVariant }}>
            {dismiss?.message ?? presentation.message}
          </Text>
        </View>
        {(onRetry || dismiss || details) && (
          <View style={styles.actions}>
            {onRetry && (
              <Pressable
                accessibilityRole="button"
                testID={retryTestID}
                style={{ ...styles.primaryAction, backgroundColor: tokens.primaryFill }}
                onPress={() =>
                  Promise.resolve()
                    .then(onRetry)
                    .catch(cause => {
                      showErrorAlert(cause, { title, onRetry })
                    })
                }
              >
                <Text variant="labelLarge" style={{ color: tokens.primaryInk, fontWeight: '600' }}>
                  重试
                </Text>
              </Pressable>
            )}
            {dismiss && (
              <Pressable
                accessibilityRole="button"
                testID={`${testID}-dismiss`}
                style={{ ...styles.primaryAction, backgroundColor: tokens.primaryFill }}
                onPress={dismiss.onPress}
              >
                <Text variant="labelLarge" style={{ color: tokens.primaryInk, fontWeight: '600' }}>
                  知道了
                </Text>
              </Pressable>
            )}
            {details && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  copied === details ? '已复制错误详情，再次复制' : '复制错误详情'
                }
                accessibilityLiveRegion="polite"
                testID={detailsTestID}
                style={{ ...styles.secondaryAction, backgroundColor: tokens.compactTagBg }}
                onPress={async () =>
                  setCopied((await copyErrorDetails(details)) ? details : undefined)
                }
              >
                <Text variant="labelLarge" style={{ color: theme.colors.onSurfaceVariant }}>
                  {copied === details ? '已复制' : '复制详情'}
                </Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  notice: {
    alignSelf: 'stretch',
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    padding: 14,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  iconBadge: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: { flex: 1, minWidth: 0, gap: 10 },
  textGroup: { gap: 3 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  primaryAction: {
    minWidth: 48,
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryAction: {
    minWidth: 48,
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
