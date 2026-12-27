import { Pressable, StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import { useLocalColors } from './LocalSettingsUI'

export function ModelPrivacyNotice({
  testID,
  onReadPolicy,
}: {
  testID: string
  onReadPolicy: () => void
}) {
  const c = useLocalColors()
  return (
    <View testID={testID} style={styles.notice}>
      <Text variant="bodySmall" style={{ color: c.muted, lineHeight: 19 }}>
        发送任务时，所选模型服务会处理消息、附件、相关文件和工具输出。
      </Text>
      <Pressable
        testID={testID + '-read'}
        accessibilityRole="link"
        onPress={onReadPolicy}
        style={styles.link}
      >
        <Text variant="bodyMedium" style={{ color: c.link }}>
          阅读隐私政策
        </Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  notice: { paddingHorizontal: 12 },
  link: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 48 },
})
