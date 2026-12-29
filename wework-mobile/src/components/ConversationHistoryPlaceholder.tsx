import { StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text } from 'react-native-paper'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { ErrorNotice } from './errors/ErrorNotice'

export function ConversationHistoryPlaceholder({
  loading,
  empty,
  failure,
}: {
  loading: boolean
  empty: boolean
  failure?: MobileRuntimeState['historyFailure']
}) {
  if (loading || failure?.retrying) return <ActivityIndicator style={styles.loader} />
  if (!empty && !failure) return null
  return (
    <View style={styles.container} testID={failure ? undefined : 'conversation-empty-history'}>
      {failure ? (
        <ErrorNotice
          title="无法加载会话记录"
          error={failure.error}
          onRetry={failure.retry}
          testID="conversation-history-error"
        />
      ) : (
        <Text style={styles.muted} variant="bodyLarge">
          暂无消息
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  loader: { flex: 1 },
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40 },
  muted: { opacity: 0.52, textAlign: 'center' },
})
