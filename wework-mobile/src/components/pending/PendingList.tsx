import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, SectionList, StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { PendingEntry } from '@/domain/pendingWork'
import { mobileTokens } from '@/mobileTokens'
import { ConversationMenuNative } from '../ConversationMenuNative'
import { InterfaceIcon } from '../InterfaceIcon'
import { WorkbenchGlassButton, WorkbenchMenuGlyph } from '../WorkbenchGlassControls'
import { SearchField } from '../collaboration/FormControls'
import { Hint, Segments, scroll, styles, usePalette } from '../collaboration/controls'
import { useSearch } from '../collaboration/search'
import { ErrorNotice } from '../errors/ErrorNotice'
import { useDrawer } from '../workspaceContext'
import {
  confirmDismiss,
  formatNotificationTime,
  historyStatus,
  isApproval,
  sources,
  waitingTime,
} from './presentation'

type Source = PendingEntry['source']
type Tab = 'pending' | 'history'
interface ListProps {
  pending: PendingEntry[]
  history: PendingEntry[]
  loading: boolean
  errors: unknown[]
  busy: boolean
  refresh: () => void
  retryFailed: () => void
  open: (row: PendingEntry) => void
  dismissAll: () => void
  hasDraft: (id: string) => boolean
}

function markerFor(row: PendingEntry) {
  if (row.answeredAt != null) return historyStatus(row)
  if (row.cached) return '待同步'
  if (isApproval(row)) return '待审批'
  if (row.sharedRequest?.status === 'answering') return '待确认'
  return row.replyTarget === 'owner' ? '私密回复' : ''
}

function searchFields(row: PendingEntry) {
  return [row.title, row.question, sources[row.source].label, markerFor(row), row.answer ?? '']
}

// Both inputs are ranked. The newest result determines the first source group.
function groupEntries(rows: PendingEntry[]) {
  const bySource = new Map<Source, PendingEntry[]>()
  for (const row of rows) {
    const entries = bySource.get(row.source)
    if (entries) entries.push(row)
    else bySource.set(row.source, [row])
  }
  return Array.from(bySource, ([key, data]) => ({ key, data, count: data.length }))
}

function BulkActions({
  busy,
  count,
  dismissAll,
}: Pick<ListProps, 'busy' | 'dismissAll'> & { count: number }) {
  const { colors, dark } = usePalette()
  return (
    <ConversationMenuNative
      actions={[
        {
          id: 'pending-dismiss-all',
          title: '全部忽略',
          icon: 'minus.circle',
          destructive: true,
          disabled: busy,
          section: 'conversation',
        },
      ]}
      disabled={busy}
      title="待办操作"
      accessibilityLabel="更多待办操作"
      width={44}
      colorScheme={dark ? 'dark' : 'light'}
      testID="pending-actions"
      triggerTestID="pending-actions-trigger"
      onSelect={() => confirmDismiss(dismissAll, count)}
    >
      <WorkbenchGlassButton>
        <Ionicons name="ellipsis-horizontal" size={22} color={colors.onBackground} />
      </WorkbenchGlassButton>
    </ConversationMenuNative>
  )
}

export function PendingList({
  pending,
  history,
  loading,
  errors,
  busy,
  refresh,
  retryFailed,
  open,
  dismissAll,
  hasDraft,
}: ListProps) {
  const drawer = useDrawer()
  const { colors, dark, sub } = usePalette()
  const { top, bottom } = useSafeAreaInsets()
  const [tab, setTab] = useState<Tab>('pending')
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [folded, setFolded] = useState<Partial<Record<Source, boolean>>>({})
  const current = tab === 'pending'
  const rows = current ? pending : history
  const { hits, pending: searching, error, retry } = useSearch(rows, query, searchFields)
  const groups = useMemo(() => groupEntries(hits ?? rows), [hits, rows])
  const sections = useMemo(
    () => groups.map(group => (folded[group.key] ? { ...group, data: [] } : group)),
    [groups, folded]
  )
  const empty = hits ? '没有匹配的待办' : current ? '暂无待处理事项' : '暂无处理记录'
  const failure = current && errors.length > 0
  return (
    <View style={[styles.page, { paddingTop: top }]}>
      <View style={[styles.row, local.toolbar]}>
        <WorkbenchGlassButton label="打开侧边栏" onPress={drawer?.open} testID="pending-menu">
          <WorkbenchMenuGlyph />
        </WorkbenchGlassButton>
        <Text accessibilityRole="header" style={[styles.title, styles.fill]}>
          待办
        </Text>
        <WorkbenchGlassButton
          label={search ? '关闭搜索' : '搜索待办'}
          testID="pending-search"
          onPress={() => {
            setSearch(!search)
            setQuery('')
            setFolded({})
          }}
        >
          <InterfaceIcon name={search ? 'close' : 'search'} size={23} color={colors.onBackground} />
        </WorkbenchGlassButton>
        {current && !!pending.length && !search && (
          <BulkActions count={pending.length} busy={busy || loading} dismissAll={dismissAll} />
        )}
      </View>
      {search && (
        <View style={local.search}>
          <SearchField
            testID="pending-search-input"
            placeholder="搜索标题、问题或项目"
            autoFocus
            value={query}
            onChangeText={text => {
              setFolded({})
              setQuery(text)
            }}
          />
        </View>
      )}
      <Segments<Tab>
        id="pending-state"
        label="处理状态"
        value={tab}
        items={[
          ['pending', '待处理  ' + pending.length],
          ['history', '已处理  ' + history.length],
        ]}
        change={next => {
          setTab(next)
          setFolded({})
        }}
      />
      <SectionList<PendingEntry, { key: Source; count: number }>
        {...scroll}
        key={tab}
        style={styles.page}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: bottom + 18 }}
        scrollIndicatorInsets={{ bottom }}
        testID="pending-list"
        sections={sections}
        keyExtractor={row => row.id}
        stickySectionHeadersEnabled={false}
        refreshing={loading && rows.length > 0}
        onRefresh={refresh}
        ListHeaderComponent={
          <>
            {failure && (
              <ErrorNotice
                error={errors[0]}
                title="部分待办加载失败"
                testID="pending-error"
                onRetry={retryFailed}
              />
            )}
            {!!error && <ErrorNotice error={error} testID="pending-search-error" onRetry={retry} />}
          </>
        }
        ListEmptyComponent={
          searching || (current && loading) ? (
            <ActivityIndicator style={local.loading} />
          ) : failure || error ? null : (
            <Hint text={empty} />
          )
        }
        renderSectionHeader={({ section: { key, count } }) => {
          const source = sources[key]
          return (
            <Pressable
              testID={'pending-group-' + key}
              accessibilityRole="button"
              accessibilityState={{ expanded: !folded[key] }}
              onPress={() => setFolded(old => ({ ...old, [key]: !old[key] }))}
              style={[styles.row, local.group]}
            >
              <Ionicons name={source.icon} size={18} color={dark ? source.dark : source.light} />
              <Text variant="titleSmall">{source.label}</Text>
              <Text style={[styles.fill, { color: sub }]}>{count}</Text>
              <InterfaceIcon
                name={folded[key] ? 'chevron-forward' : 'chevron-down'}
                color={sub}
                size={15}
              />
            </Pressable>
          )
        }}
        renderItem={({ item, section, index }) => (
          <PendingRow
            row={item}
            first={index === 0}
            last={index === section.count - 1}
            draft={hasDraft(item.id)}
            open={open}
          />
        )}
      />
    </View>
  )
}

const PendingRow = memo(function PendingRow({
  row,
  first,
  last,
  draft,
  open,
}: {
  row: PendingEntry
  first: boolean
  last: boolean
  draft: boolean
  open: ListProps['open']
}) {
  const { dark, sub } = usePalette()
  const tokens = mobileTokens(dark)
  const history = row.answeredAt != null
  const questionFirst = row.projectItem || history || row.source === 'stand_in'
  const title = questionFirst ? row.question || row.title : row.title || row.question
  const summary = questionFirst ? row.title : row.question
  const time = formatNotificationTime(row.answeredAt ?? row.timestamp)
  const marker = markerFor(row)
  const tone = dark ? 'dark' : 'light'
  let color = sub
  if (history && !row.dismissed && !row.closure) color = tokens.additions
  if (!history && !row.cached)
    color = row.replyTarget === 'owner' ? sources.stand_in[tone] : sources.project[tone]
  const subtitle = [summary !== title && summary, waitingTime(row)].filter(Boolean).join(' · ')
  return (
    <Pressable
      onPress={() => open(row)}
      accessibilityRole="button"
      testID={'pending-row-' + row.id}
      style={({ pressed }) => [
        local.item,
        first && local.first,
        last && local.last,
        {
          backgroundColor: pressed
            ? tokens.rowHighlight
            : dark
              ? tokens.cardSurface
              : tokens.inactivePillBg,
        },
      ]}
    >
      <View
        style={[
          local.inner,
          !first && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: tokens.separator },
        ]}
      >
        <View style={[styles.row, local.line]}>
          <Text
            numberOfLines={row.source === 'stand_in' ? 2 : 1}
            style={[styles.fill, local.title]}
          >
            {title}
          </Text>
          {!!time && <Text style={[styles.caption, { color: sub }]}>{time}</Text>}
          <InterfaceIcon name="chevron-forward" size={13} color={sub} />
        </View>
        {!!(marker || draft || subtitle) && (
          <View style={[styles.row, local.line]}>
            {!!marker && <Text style={[styles.caption, { color }]}>{marker}</Text>}
            {draft && <Text style={[styles.caption, { color: tokens.accentInk }]}>草稿</Text>}
            {!!subtitle && (
              <Text numberOfLines={1} style={[styles.fill, styles.caption, { color: sub }]}>
                {subtitle}
              </Text>
            )}
          </View>
        )}
      </View>
    </Pressable>
  )
})

const local = StyleSheet.create({
  toolbar: { paddingHorizontal: 16, paddingVertical: 8 },
  search: { marginHorizontal: 16, marginBottom: 6 },
  group: { minHeight: 48, gap: 7, paddingHorizontal: 5, paddingTop: 4 },
  loading: { marginTop: 30 },
  item: { paddingLeft: 15 },
  inner: { minHeight: 48, paddingRight: 14, paddingVertical: 13, gap: 5 },
  title: { fontSize: 16.5, fontWeight: '500', lineHeight: 22 },
  line: { gap: 7 },
  first: { borderTopLeftRadius: 18, borderTopRightRadius: 18 },
  last: { borderBottomLeftRadius: 18, borderBottomRightRadius: 18 },
})
