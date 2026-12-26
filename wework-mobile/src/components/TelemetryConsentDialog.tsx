import { useState } from 'react'
import { ActivityIndicator, StyleSheet } from 'react-native'
import { Button, Dialog, Portal, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { MobileTelemetrySnapshot } from '@/telemetry/mobileTelemetry'

export function TelemetryConsentDialog({
  snapshot,
  onChoose,
}: {
  snapshot: MobileTelemetrySnapshot
  onChoose: (enabled: boolean) => Promise<void>
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const [failure, setFailure] = useState(false)
  const choose = async (enabled: boolean) => {
    setFailure(false)
    try {
      await onChoose(enabled)
    } catch {
      setFailure(true)
    }
  }
  return (
    <Portal>
      <Dialog
        visible
        dismissable={false}
        style={[
          styles.dialog,
          { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
        ]}
      >
        <Dialog.Title style={styles.title}>帮助改进 WeWork</Dialog.Title>
        <Dialog.Content style={styles.content}>
          <Text variant="bodyMedium">
            是否允许发送匿名的安装、使用时长、启动与卡顿、任务结果和助手输出复制类型？这些数据用于了解使用情况和改进稳定性。
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            不会采集聊天、提示词、模型回复、代码、文件名、文件路径、终端内容或凭据。你可以随时在设置中修改。
          </Text>
          {failure && (
            <Text variant="bodySmall" style={{ color: tokens.danger }}>
              选择尚未保存，请稍后重试。
            </Text>
          )}
          {snapshot.saving && <ActivityIndicator style={styles.pending} />}
        </Dialog.Content>
        <Dialog.Actions style={styles.actions}>
          <Button
            testID="telemetry-consent-decline"
            mode="contained-tonal"
            buttonColor={tokens.compactTagBg}
            textColor={theme.colors.onSurface}
            disabled={snapshot.saving}
            onPress={() => void choose(false)}
            contentStyle={styles.action}
            style={styles.button}
          >
            不共享
          </Button>
          <Button
            testID="telemetry-consent-accept"
            mode="contained"
            buttonColor={tokens.primaryFill}
            textColor={tokens.primaryInk}
            disabled={snapshot.saving}
            onPress={() => void choose(true)}
            contentStyle={styles.action}
            style={styles.button}
          >
            允许共享
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  )
}

const styles = StyleSheet.create({
  dialog: {
    marginHorizontal: 20,
    borderRadius: 28,
    borderWidth: StyleSheet.hairlineWidth,
  },
  title: { fontWeight: '700' },
  content: { gap: 14 },
  pending: { alignSelf: 'center' },
  actions: { gap: 8, paddingBottom: 16, paddingHorizontal: 20 },
  button: { borderRadius: 24 },
  action: { minHeight: 46, paddingHorizontal: 10 },
})
