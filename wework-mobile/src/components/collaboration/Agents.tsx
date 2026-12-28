import { useFloatingHeader } from './FloatingHeader'
import { InterfaceIcon } from '../InterfaceIcon'
import { useMemo, useState } from 'react'
import { FlatList, View } from 'react-native'
import { Text } from 'react-native-paper'
import {
  buildAgentMarket,
  agentMarketMessages,
} from '../../../../packages/collaboration/src/platform/agentMarketModel'
import { useAgentSearch } from '../../../../packages/collaboration/src/platform/agentSearch'
import { useCollaboration, useResource, type Navigation } from './context'
import { Action, Hint, ResourceState, Segments, styles, usePalette, listScroll } from './controls'

const scopes = [
  ['all', '发现'],
  ['shared', '共享给我'],
  ['mine', '我的'],
] as const

export function Agents({
  query,
  navigation,
  toolbar,
  bottomInset,
}: {
  query: string
  navigation: Navigation
  toolbar: React.ReactNode
  bottomInset: number
}) {
  const { service, userId, onLogin } = useCollaboration()
  const state = useResource(service.agents, !!service.personal)
  const [scope, setScope] = useState<(typeof scopes)[number][0]>('all')
  const { sub, colors, accent } = usePalette()
  const market = useMemo(
    () => buildAgentMarket(state.data ?? [], [], agentMarketMessages['zh-CN'], userId),
    [state.data, userId]
  )
  const search = useAgentSearch(market.search, query)
  const result = useMemo(
    () => market.filter(scope, { device: false, model: false, query }, '', search.data),
    [market, scope, query, search.data]
  )
  const { header, top } = useFloatingHeader(
    <>
      {toolbar}
      {service.personal && (
        <Segments
          label="智能体范围"
          id="agent-scope"
          items={scopes}
          value={scope}
          change={setScope}
        />
      )}
    </>
  )
  if (!service.personal)
    return (
      <View style={styles.page}>
        {header}
        <View style={[styles.body, { paddingTop: top }]}>
          <Hint text="登录后即可查看和委托智能体" />
          <Action id="agents-login" label="登录 Wegent" onPress={onLogin} />
        </View>
      </View>
    )
  return (
    <View style={styles.page}>
      {header}
      <FlatList
        {...listScroll(top, bottomInset)}
        key={scope}
        ListHeaderComponent={
          <>
            <ResourceState state={state} retry={service.agents.reload} id="agents" />
            {!!query && (
              <ResourceState state={search} retry={market.search.reload} id="agent-search" />
            )}
          </>
        }
        data={result.items}
        keyExtractor={item => item.agent.id}
        refreshing={state.status === 'loading' && state.settled}
        onRefresh={service.agents.reload}
        ListEmptyComponent={
          state.status === 'ready' && (!query || search.status === 'ready') ? (
            <Hint text={query ? '未找到匹配的智能体' : '暂无智能体'} />
          ) : null
        }
        renderItem={({ item }) => (
          <View style={[styles.item, { borderColor: colors.outlineVariant }]}>
            <InterfaceIcon name="sparkles-outline" size={22} color={accent} />
            <View style={[styles.fill, { gap: 4 }]}>
              <Text style={styles.label}>{item.name}</Text>
              <Text style={[styles.caption, { color: sub }]} numberOfLines={2}>
                {item.description || item.categoryName}
              </Text>
              {!!item.owner && <Text style={[styles.caption, { color: sub }]}>{item.owner}</Text>}
            </View>
            {item.permissions.delegate && (
              <Action
                id={'delegate-' + item.agent.id}
                label="委托"
                onPress={() =>
                  navigation.navigate('compose', {
                    agent: { id: item.agent.team_id!, name: item.name },
                  })
                }
              />
            )}
          </View>
        )}
      />
    </View>
  )
}
