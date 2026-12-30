import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { createAsyncResource } from '../../../packages/chat-core/src/async-resource'
import { sidebarDrawerWidth } from '@/domain/drawerLayout'
import type { LocalRuntime } from '@/services/localRuntime'
import type { RuntimeApi } from '@/services/runtimeApi'
import { readCloudQuota, readPhoneQuota } from '@/services/sidebarQuota'
import { ErrorNotice } from './errors/ErrorNotice'

type Resource = ReturnType<typeof createAsyncResource<string | null>>

function QuotaRow({ label, resource }: { label: string; resource: Resource }) {
  const { dark } = useTheme()
  const { width } = useWindowDimensions()
  const compact = sidebarDrawerWidth(width) - 2 * (16 + 14) <= 225
  const secondary = dark ? styles.darkSecondary : styles.secondary
  const amount = dark ? styles.darkAmount : styles.amount
  const { status, data, error } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  if (status === 'error') {
    return (
      <ErrorNotice
        title={label + '获取失败'}
        error={error}
        testID={resource.key + '-error'}
        onRetry={resource.reload}
      />
    )
  }
  if (status === 'ready' && data === null) return null
  return (
    <View accessible style={styles.row} testID={resource.key}>
      <Text variant="bodyMedium" style={[styles.label, secondary]}>
        {label}
      </Text>
      <View style={[styles.values, compact && styles.compactValues]}>
        {data ? (
          data.split('\n').map(line => {
            const separator = line.indexOf(' ')
            const period = separator < 0 ? '' : line.slice(0, separator)
            const value = line.slice(separator + 1)
            return (
              <View key={period || 'amount'} style={[styles.pair, compact && styles.compactPair]}>
                {period ? <Text style={[styles.period, secondary]}>{period}</Text> : null}
                <Text style={[styles.value, amount]}>{value}</Text>
              </View>
            )
          })
        ) : (
          <Text style={[styles.label, secondary]}>加载中…</Text>
        )}
      </View>
    </View>
  )
}

function PhoneQuota({ phone }: { phone: LocalRuntime }) {
  const subscribe = useCallback((notify: () => void) => phone.onStatus(notify), [phone])
  const generation = useSyncExternalStore(subscribe, () =>
    phone.status.state === 'running' ? phone.status.generation : null
  )
  const accounts = useSyncExternalStore(phone.subscribeAccount, phone.accounts)
  const resource = useMemo(
    () =>
      createAsyncResource('sidebar-codex-quota', async () => {
        if (!accounts) {
          // Publishing the discovered account starts its own scoped quota read.
          await phone.readAccounts()
          return null
        }
        return readPhoneQuota(phone)
      }),
    [phone, generation, accounts]
  )
  if (generation === null || (accounts && phone.activeAccountType() !== 'chatgpt')) return null
  return <QuotaRow label="Codex 剩余" resource={resource} />
}

export function SidebarQuota({
  api,
  phone,
}: {
  api: RuntimeApi | null
  phone: LocalRuntime | null
}) {
  const cloud = useMemo(
    () =>
      api &&
      createAsyncResource('sidebar-cloud-quota', signal =>
        readCloudQuota(api.collaborationTransport(), signal)
      ),
    [api]
  )
  return (
    <ScrollView style={styles.quota} contentContainerStyle={styles.content} bounces={false}>
      {cloud && <QuotaRow label="云端剩余" resource={cloud} />}
      {phone && <PhoneQuota phone={phone} />}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  quota: { flexGrow: 0, maxHeight: '35%' },
  content: { paddingHorizontal: 14, gap: 5, paddingBottom: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    columnGap: 5,
    rowGap: 2,
    minHeight: 22,
  },
  values: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    marginLeft: 'auto',
    maxWidth: '100%',
    columnGap: 12,
  },
  compactValues: { columnGap: 8 },
  compactPair: { gap: 3 },
  pair: { flexDirection: 'row', alignItems: 'baseline', gap: 4, flexShrink: 1 },
  secondary: { color: '#63636a' },
  darkSecondary: { color: '#aaaab2' },
  amount: { color: '#41434b' },
  darkAmount: { color: '#d4d5dc' },
  label: { fontSize: 14, letterSpacing: 0 },
  period: { fontSize: 13, letterSpacing: 0 },
  value: {
    fontSize: 14,
    fontWeight: '500',
    letterSpacing: 0,
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
})
