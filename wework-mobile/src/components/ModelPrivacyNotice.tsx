import { StyleSheet, View } from 'react-native'
import { Button, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import { MODEL_DATA_SHARING_NOTICE } from '@/services/privacyPolicy'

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
        {MODEL_DATA_SHARING_NOTICE}
      </Text>
      <Button
        testID={`${testID}-read`}
        onPress={onReadPolicy}
        textColor={theme.colors.onSurface}
        style={styles.link}
        contentStyle={styles.linkContent}
      >
        阅读隐私政策
      </Button>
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
  link: { alignSelf: 'flex-start', marginLeft: -12 },
  linkContent: { minHeight: 44 },
})
