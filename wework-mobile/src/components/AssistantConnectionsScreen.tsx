import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, TextInput, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import { findAssistantDevice, type MobileAssistant } from '@/domain/mobileAssistant'
import { canReadAssistantDevice } from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton } from './WorkbenchGlassControls'

type Connections = Awaited<
  ReturnType<MobileRuntimeState['api']['assistantConnectionProviders']>
>['items']
interface DeviceCapabilities {
  deviceId: string
  roles: MobileAssistant[]
  providers: Connections
  plugins: { key: string; name: string; enabled: boolean }[]
  failures: unknown[]
}

async function readCapabilities(runtime: MobileRuntimeState, assistants: MobileAssistant[]) {
  const grouped = new Map<string, MobileAssistant[]>()
  for (const assistant of assistants) {
    if (
      !assistant.deviceId ||
      !canReadAssistantDevice(findAssistantDevice(runtime.devices, assistant.deviceId))
    )
      continue
    const group = grouped.get(assistant.deviceId)
    if (group) group.push(assistant)
    else grouped.set(assistant.deviceId, [assistant])
  }
  return Promise.all(
    [...grouped].map(async ([deviceId, roles]): Promise<DeviceCapabilities> => {
      const phone = isPhoneLocalDeviceId(deviceId)
      const [providers, plugins] = await Promise.allSettled([
        runtime.api.assistantConnectionProviders(deviceId),
        phone
          ? runtime.api
              .listLocalComposerApps({ deviceId, scope: 'workspace', workspacePath: null })
              .then(items => items.map(item => ({ key: item.id, name: item.name, enabled: true })))
          : runtime.api.listInstalledPlugins(deviceId).then(items =>
              items.map(item => ({
                key: item.spec.source.pluginKey,
                name: item.spec.displayName,
                enabled: item.spec.enabled,
              }))
            ),
      ])
      return {
        deviceId,
        roles,
        providers: providers.status === 'fulfilled' ? providers.value.items : [],
        plugins: plugins.status === 'fulfilled' ? plugins.value : [],
        failures: [providers, plugins].flatMap(result =>
          result.status === 'rejected' ? [result.reason] : []
        ),
      }
    })
  )
}

export function AssistantConnectionsScreen({
  runtime,
  assistants,
  onBack,
  topInset,
  bottomInset,
}: {
  runtime: MobileRuntimeState
  assistants: MobileAssistant[]
  onBack(): void
  topInset: number
  bottomInset: number
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const [query, setQuery] = useState('')
  const [revision, retry] = useState(0)
  const [results, setResults] = useState<DeviceCapabilities[] | null>(null)
  useEffect(() => {
    let cancelled = false
    void readCapabilities(runtime, assistants).then(value => {
      if (!cancelled) setResults(value)
    })
    return () => {
      cancelled = true
    }
  }, [runtime.api, assistants, revision])
  const search = query.trim().toLowerCase()
  return (
    <View
      style={[styles.page, { paddingTop: topInset, backgroundColor: tokens.canvasMist }]}
      testID="assistant-connections"
    >
      <View style={styles.header}>
        <WorkbenchGlassButton label="返回" onPress={onBack} testID="assistant-connections-back">
          <Ionicons name="close" color={colors.onBackground} size={25} />
        </WorkbenchGlassButton>
        <Text variant="titleLarge">连接与能力</Text>
        <View style={styles.spacer} />
      </View>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomInset }]}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          label="搜索连接和插件"
          value={query}
          onChangeText={setQuery}
          mode="outlined"
          outlineStyle={{ borderRadius: 16, borderColor: tokens.cardBorder }}
          style={{ backgroundColor: tokens.cardSurface }}
          testID="assistant-connections-search"
        />
        {!results && <ActivityIndicator />}
        {results?.length === 0 && <Text>创建助理并绑定执行设备后，这里会显示可用能力。</Text>}
        {results?.map(device => {
          const filteredProviders = device.providers.filter(provider =>
            provider.displayName.toLowerCase().includes(search)
          )
          const filteredPlugins = device.plugins.filter(plugin =>
            plugin.name.toLowerCase().includes(search)
          )
          return (
            <View key={device.deviceId} style={styles.section}>
              <Text
                variant="labelMedium"
                style={{ color: colors.onSurfaceVariant, paddingHorizontal: 6 }}
              >
                {findAssistantDevice(runtime.devices, device.deviceId)?.name ?? '执行设备'}
              </Text>
              {filteredProviders.length > 0 || filteredPlugins.length > 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
                  ]}
                >
                  {filteredProviders.map((provider, index) => {
                    const authorized = device.roles.filter(role =>
                      role.settings?.connections?.some(
                        connection =>
                          connection.providerId === provider.id && connection.paused !== true
                      )
                    )
                    return (
                      <View
                        key={provider.id}
                        style={[
                          styles.item,
                          index > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: tokens.separator,
                          },
                        ]}
                      >
                        <Text variant="titleMedium">{provider.displayName}</Text>
                        <Text style={{ color: colors.onSurfaceVariant }}>
                          {authorized.length
                            ? authorized.map(role => role.name).join('、')
                            : '暂无助理授权'}
                        </Text>
                        {provider.availability.accountName && (
                          <Text style={{ color: colors.onSurfaceVariant }}>
                            {provider.availability.accountName}
                          </Text>
                        )}
                      </View>
                    )
                  })}
                  {filteredPlugins.map((plugin, index) => (
                    <View
                      key={plugin.key}
                      style={[
                        styles.item,
                        (index > 0 || filteredProviders.length > 0) && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: tokens.separator,
                        },
                      ]}
                    >
                      <Text variant="titleMedium">{plugin.name}</Text>
                      <Text style={{ color: colors.onSurfaceVariant }}>
                        {plugin.enabled ? '设备已启用 · 会话权限由执行器决定' : '设备未启用'}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {device.failures.length > 0 && (
                <ErrorNotice
                  error={device.failures[0]}
                  title="部分能力无法读取"
                  onRetry={() => retry(value => value + 1)}
                />
              )}
            </View>
          )
        })}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    minHeight: 54,
  },
  spacer: { width: 44 },
  content: { paddingHorizontal: 16, paddingTop: 14, gap: 16 },
  section: { gap: 8 },
  card: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  item: {
    minHeight: 54,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 3,
  },
})
