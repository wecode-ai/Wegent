import { useState } from 'react'
import { StyleSheet, Switch, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import { mobileTelemetry } from '@/telemetry/mobileTelemetry'
import { useMobileTelemetryState } from '@/telemetry/useMobileTelemetry'
import { ErrorNotice } from './errors/ErrorNotice'

export function TelemetryPrivacySettings() {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const telemetry = useMobileTelemetryState()
  const [error, setError] = useState<unknown>(null)
  const [failedChoice, setFailedChoice] = useState<boolean | null>(null)
  if (!telemetry.available && telemetry.error == null) return null
  const change = async (enabled: boolean) => {
    setError(null)
    try {
      await mobileTelemetry.choose(enabled)
      setFailedChoice(null)
    } catch (cause) {
      setFailedChoice(enabled)
      setError(cause)
    }
  }
  return (
    <View style={styles.wrapper}>
      <View
        style={[
          styles.card,
          { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
        ]}
      >
        <View style={styles.row}>
          <Text variant="bodyLarge" style={styles.label}>
            帮助改进 WeWork
          </Text>
          <Switch
            testID="settings-telemetry-toggle"
            accessibilityLabel="共享匿名使用数据"
            value={telemetry.enabled}
            disabled={!telemetry.available || !telemetry.ready || telemetry.saving}
            onValueChange={value => {
              void change(value)
            }}
          />
        </View>
        <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
          发送匿名的安装、使用时长、启动与卡顿、任务结果和助手输出复制类型。不会采集聊天、代码、文件路径、终端内容或凭据。
        </Text>
      </View>
      {(error != null || telemetry.error != null) && (
        <ErrorNotice
          error={error ?? telemetry.error}
          onRetry={() => {
            if (failedChoice !== null) void change(failedChoice)
            else void mobileTelemetry.retry()
          }}
          testID="settings-telemetry-error"
        />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  wrapper: { paddingHorizontal: 16, paddingVertical: 6, gap: 10 },
  card: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 12 },
  label: { flex: 1 },
})
