import { Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'

export function ModelPrivacyNotice({
  testID,
  onReadPolicy,
}: {
  testID: string
  onReadPolicy: () => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <View
      testID={testID}
      style={[
        styles.notice,
        { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
      ]}
    >
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, lineHeight: 19 }}>
        发送任务时，所选模型服务会处理消息、附件、相关文件和工具输出。
      </Text>
      <Pressable
        testID={testID + '-read'}
        accessibilityRole="link"
        onPress={onReadPolicy}
        style={styles.link}
      >
        <Text variant="bodyMedium" style={{ color: tokens.accentInk }}>
          阅读隐私政策
        </Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  notice: {
    gap: 2,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  link: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 48 },
})
