import { InlineBack } from './InlineBack'
import { ErrorNotice } from './errors/ErrorNotice'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import {
  getSubagentName,
  getSubagentPreview,
  getSubagentStatus,
} from '../../../packages/collaboration/src/conversation/blocks/subagentPresentation'
import { chatReducer } from '@/domain/chatReducer'
import { runtimeAddressThreadId } from '@/domain/conversationActions'
import { runtimeTranscriptKey } from '@/domain/runtimeTaskLifecycle'
import { liveMessages } from '@/domain/transcriptRows'
import {
  mobileSubagentActive,
  mobileSubagentDetail,
  mobileSubagentId,
  mobileSubagentOverview,
  mobileSubagentPreviewSource,
  mobileSubagentSummary,
} from '@/domain/mobileSubagents'
import { mobileTokens } from '@/mobileTokens'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { ChatMessage, ChatSubagentBlock, RuntimeTaskAddress } from '@/types/runtime'
import { AssistantMarkdown } from './AssistantMarkdown'
import { conversationMetaColor } from './conversationLayout'
import { LiquidGlassButton } from './LiquidGlass'
import { SheetFilePreview } from './files/FilePreviewPresentation'
import { FileChangesSummary } from './FileChangesSummary'
import { ProcessingTimeline } from './ProcessingTimeline'
import { renderItems } from './TimelineItems'

const messages: Record<string, string> = {
  'subagent.agent': '智能体',
  'subagent.no_output': '暂无输出',
  'subagent.working': '正在工作…',
  'subagent.status_interrupted': '已中断',
  'subagent.status_failed': '失败',
  'subagent.status_done': '已完成',
  'subagent.status_working': '进行中',
}
const translate = (key: string) => messages[key] ?? key

interface ConversationAgentsPillProps {
  messages: ChatMessage[]
  address: RuntimeTaskAddress | null
  api: Pick<RuntimeApi, 'getSubagentTranscript'>
  running?: boolean
}

function mainAgentState(messages: ChatMessage[], running?: boolean) {
  if (running) return { label: '进行中', active: true, failed: false }
  let latestAssistant: ChatMessage | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const candidate = messages[index]
    if (candidate?.role === 'assistant') {
      latestAssistant = candidate
      break
    }
  }
  if (latestAssistant?.runtimeStatus === 'cancelled') {
    return { label: '已中断', active: false, failed: false }
  }
  if (latestAssistant?.status === 'streaming' || latestAssistant?.status === 'pending') {
    return { label: '进行中', active: true, failed: false }
  }
  if (latestAssistant?.status === 'failed') {
    return { label: '失败', active: false, failed: true }
  }
  return { label: '已完成', active: false, failed: false }
}

function agentMenuKey(address: RuntimeTaskAddress) {
  // The handle also contains growing turn history. Only parent scope changes retire the child view.
  const { runtimeHandle } = address
  const runtime = address.runtime ?? runtimeHandle?.runtime
  return JSON.stringify([
    runtimeTranscriptKey(address),
    typeof runtime === 'string' ? runtime : undefined,
    address.workspacePath,
    address.workspaceKind,
    address.worktreeId,
    address.threadId,
    runtimeAddressThreadId({ runtimeHandle }),
  ])
}

export function ConversationAgentsPill(props: ConversationAgentsPillProps) {
  if (!props.address) return null
  const summary = mobileSubagentSummary(liveMessages(props.messages))
  if (!summary.owners.size) return null
  // A cleared transcript must also retire the sheet and its selected child.
  return (
    <AgentMenu
      key={agentMenuKey(props.address)}
      {...props}
      address={props.address}
      summary={summary}
    />
  )
}

function AgentMenu({
  messages,
  address,
  api,
  running,
  summary,
}: ConversationAgentsPillProps & {
  address: RuntimeTaskAddress
  summary: ReturnType<typeof mobileSubagentSummary>
}) {
  const theme = useTheme()
  const { width, fontScale } = useWindowDimensions()
  const compact = width < 380 || fontScale > 1.1
  const labelColor = conversationMetaColor(theme)
  const tokens = mobileTokens(theme.dark)
  const [open, setOpen] = useState(false)
  const [presented, setPresented] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const { owners, active } = summary
  // iOS keeps the native sheet mounted until the closing animation finishes.
  const mounted = open || presented
  const selected = mounted && selectedId !== null ? owners.latest(selectedId) : undefined
  const mainState = mainAgentState(mounted && !selected ? messages : [], running)
  const back = () => (selected ? setSelectedId(null) : setOpen(false))
  return (
    <>
      <View style={styles.touchArea}>
        <LiquidGlassButton
          accessibilityLabel={`查看 ${owners.size} 个智能体，${active} 个进行中`}
          colorScheme={theme.dark ? 'dark' : 'light'}
          contentStyle={styles.pillContent}
          fallbackStyle={{
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.outlineVariant,
          }}
          hitSlop={{ top: 7, bottom: 7 }}
          style={styles.pill}
          testID="conversation-agents"
          onPress={() => {
            setSelectedId(null)
            setOpen(true)
          }}
        >
          <Ionicons name="people-outline" size={14} color={labelColor} />
          <Text variant="bodySmall" numberOfLines={1} style={{ color: labelColor }}>
            {compact ? owners.size : `${owners.size} 个智能体`}
          </Text>
          {active ? <View style={styles.activeDot} /> : null}
        </LiquidGlassButton>
      </View>
      <Modal
        visible={open}
        presentationStyle="pageSheet"
        allowSwipeDismissal
        animationType="slide"
        onShow={() => {
          if (Platform.OS === 'ios') setPresented(true)
        }}
        onDismiss={() => setPresented(false)}
        onRequestClose={Platform.OS === 'ios' ? () => setOpen(false) : back}
      >
        <SafeAreaProvider>
          <InlineBack onBack={open ? back : undefined}>
            <SafeAreaView
              style={[styles.sheet, { backgroundColor: tokens.canvasMist }]}
              edges={
                Platform.OS === 'android'
                  ? ['top', 'left', 'right', 'bottom']
                  : ['left', 'right', 'bottom']
              }
            >
              <View style={styles.grabberRow}>
                <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
              </View>
              <View style={styles.header}>
                {selected ? (
                  <Pressable
                    testID="subagent-panel-back"
                    accessibilityRole="button"
                    accessibilityLabel="返回智能体列表"
                    style={styles.action}
                    onPress={back}
                  >
                    <Ionicons name="chevron-back" size={22} color={theme.colors.onSurface} />
                  </Pressable>
                ) : (
                  <View style={styles.headerSideSpacer} />
                )}
                <View style={styles.headerTitleBlock}>
                  <Text numberOfLines={1} style={styles.title}>
                    {selected ? getSubagentName(selected, translate) : '智能体'}
                  </Text>
                  {!selected ? (
                    <Text
                      numberOfLines={1}
                      style={[styles.subtitle, { color: theme.colors.onSurfaceVariant }]}
                      variant="bodySmall"
                    >
                      {`1 个主智能体 · ${owners.size} 个子智能体`}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.headerSideSpacer}>
                  <LiquidGlassButton
                    testID={selected ? 'subagent-panel-close' : 'subagent-panel-back'}
                    accessibilityLabel="关闭智能体"
                    colorScheme={theme.dark ? 'dark' : 'light'}
                    contentStyle={styles.doneContent}
                    fallbackStyle={{
                      backgroundColor: tokens.cardSurface,
                      borderColor: tokens.cardBorder,
                    }}
                    style={styles.doneButton}
                    onPress={() => setOpen(false)}
                  >
                    <Text style={[styles.doneLabel, { color: theme.colors.onSurface }]}>完成</Text>
                  </LiquidGlassButton>
                </View>
              </View>
              {selected ? (
                <SubagentConversation
                  key={selectedId}
                  open={open}
                  block={selected}
                  address={address}
                  api={api}
                  onSelect={setSelectedId}
                />
              ) : mounted ? (
                <ScrollView testID="subagent-overview" contentContainerStyle={styles.list}>
                  <View style={styles.group} testID="subagent-main-group">
                    <Text
                      variant="labelMedium"
                      style={[styles.sectionLabel, { color: theme.colors.onSurfaceVariant }]}
                    >
                      主智能体
                    </Text>
                    <View
                      style={[
                        styles.groupCard,
                        { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
                      ]}
                    >
                      <View style={styles.agentRow}>
                        <View style={[styles.iconBadge, { backgroundColor: tokens.accentTint }]}>
                          <Ionicons name="people-outline" size={18} color={tokens.accentInk} />
                        </View>
                        <View style={styles.grow}>
                          <Text numberOfLines={1} variant="titleSmall">
                            主智能体
                          </Text>
                          <Text
                            numberOfLines={1}
                            variant="bodySmall"
                            style={{ color: theme.colors.onSurfaceVariant }}
                          >
                            协调当前对话与子任务执行
                          </Text>
                        </View>
                        <Text
                          testID="subagent-main-status"
                          variant="labelSmall"
                          style={{
                            color: mainState.failed
                              ? tokens.danger
                              : mainState.active
                                ? tokens.accentInk
                                : theme.colors.onSurfaceVariant,
                          }}
                        >
                          {mainState.label}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <AgentGroups agents={mobileSubagentOverview(summary)} onSelect={setSelectedId} />
                </ScrollView>
              ) : null}
              {open && selected ? <SheetFilePreview /> : null}
            </SafeAreaView>
          </InlineBack>
        </SafeAreaProvider>
      </Modal>
    </>
  )
}

const AgentGroups = memo(function AgentGroups({
  agents,
  onSelect,
}: {
  agents: ReturnType<typeof mobileSubagentOverview>
  onSelect: (id: string) => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const groups = useMemo(
    () =>
      (['running', 'ended'] as const).map(group => ({
        group,
        render: ({ id, block, first }: (typeof agents.rows)[number]) => {
          if (mobileSubagentActive(block) !== (group === 'running')) return null
          return (
            <View key={id}>
              {!first ? (
                <View style={[styles.rowSeparator, { backgroundColor: tokens.separator }]} />
              ) : null}
              <AgentRow block={block} onSelect={onSelect} />
            </View>
          )
        },
      })),
    [onSelect, tokens.separator]
  )
  return (
    <View style={styles.group} testID="subagent-children-group">
      <Text
        variant="labelMedium"
        style={[styles.sectionLabel, { color: theme.colors.onSurfaceVariant }]}
      >
        {`子智能体（${agents.rows.length}）`}
      </Text>
      {groups.map(({ group, render }) => {
        const count = agents[group].size
        if (!count) return null
        return (
          <View key={group} style={styles.subGroup}>
            <Text
              variant="labelSmall"
              style={[styles.subGroupLabel, { color: theme.colors.onSurfaceVariant }]}
            >
              {group === 'running' ? '进行中' : '已结束'} · {count}
            </Text>
            <View
              style={[
                styles.groupCard,
                { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
              ]}
            >
              {renderItems(agents.rows, render, {})}
            </View>
          </View>
        )
      })}
    </View>
  )
})

function subagentRowPreview(block: ChatSubagentBlock): string {
  const hasInlineContent = Boolean(
    block.output?.trim() ||
    block.summary?.trim() ||
    block.description?.trim() ||
    (block.children ?? []).some(child => child.type === 'text' && child.content.trim())
  )
  if (!hasInlineContent && block.status === 'done') {
    const title = getSubagentName(block, translate)
    const role = block.agentType?.trim()
    return role && role !== title ? `${role} · 点击查看执行记录` : '点击查看执行记录'
  }
  return getSubagentPreview(block, translate)
}

const AgentRow = memo(function AgentRow({
  block,
  onSelect,
}: {
  block: ChatSubagentBlock
  onSelect: (id: string) => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const interrupted = block.agentStatus === 'interrupted'
  const running = mobileSubagentActive(block)
  const failed = block.status === 'error'
  return (
    <Pressable
      testID={`subagent-open-${mobileSubagentId(block)}`}
      accessibilityRole="button"
      onPress={() => onSelect(mobileSubagentId(block))}
      style={styles.agentRow}
    >
      <View style={[styles.iconBadge, { backgroundColor: tokens.compactTagBg }]}>
        <Ionicons name="people-outline" size={18} color={theme.colors.onSurface} />
      </View>
      <View style={styles.grow}>
        <Text numberOfLines={1} variant="titleSmall">
          {getSubagentName(block, translate)}
        </Text>
        <Text
          numberOfLines={2}
          variant="bodySmall"
          style={{ color: theme.colors.onSurfaceVariant }}
        >
          {subagentRowPreview(mobileSubagentPreviewSource(block))}
        </Text>
      </View>
      <Text
        variant="labelSmall"
        style={{
          color: interrupted
            ? theme.colors.onSurfaceVariant
            : failed
              ? tokens.danger
              : running
                ? tokens.accentInk
                : theme.colors.onSurfaceVariant,
        }}
      >
        {getSubagentStatus(block, translate)}
      </Text>
      <Ionicons name="chevron-forward" size={15} color={theme.colors.onSurfaceVariant} />
    </Pressable>
  )
})

const SubagentConversation = memo(function SubagentConversation({
  open,
  block,
  address,
  api,
  onSelect,
}: {
  open: boolean
  block: ChatSubagentBlock
  address: RuntimeTaskAddress
  api: ConversationAgentsPillProps['api']
  onSelect: (id: string) => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const [history, setHistory] = useState<{
    loading: boolean
    messages: ChatMessage[]
    error?: string
  }>({ loading: false, messages: [] })
  const [revision, setRevision] = useState(0)
  const running = mobileSubagentActive(block)
  // A projected spawn can have a list entry before a child thread exists.
  const threadId =
    block.anchorBlockId && !block.agentThreadId && !block.agentId
      ? undefined
      : mobileSubagentId(block)
  // A project binding grants the parent transcript only. Issue presentation alone
  // does not restrict a personal task's explicit child-thread lookup.
  const projectBound = address.projectSession != null
  useEffect(() => {
    if (!open || running || projectBound || !threadId) return
    const controller = new AbortController()
    setHistory({ loading: true, messages: [] })
    void api.getSubagentTranscript(address, threadId, controller.signal).then(
      response => {
        if (!controller.signal.aborted)
          setHistory({
            loading: false,
            messages: chatReducer([], { type: 'replace', messages: response.messages }),
          })
      },
      error => {
        if (!controller.signal.aborted)
          setHistory({
            loading: false,
            messages: [],
            error: error instanceof Error ? error.message : String(error),
          })
      }
    )
    return () => controller.abort()
  }, [
    open,
    api,
    address.deviceId,
    address.taskId,
    address.workspacePath,
    threadId,
    running,
    projectBound,
    revision,
  ])
  const { message, nested, textPositions } = mobileSubagentDetail(
    block,
    message => chatReducer([], { type: 'replace', messages: [message] })[0]!
  )
  const loaded = useMemo(
    () =>
      history.messages.filter(
        message =>
          message.role === 'assistant' &&
          (message.content.trim() || message.blocks?.length || message.fileChanges)
      ),
    [history.messages]
  )
  const showHistory = !running && loaded.length > 0
  const content = showHistory ? loaded : [message]
  const hasHistoryText =
    showHistory &&
    loaded.some(
      message =>
        message.content.trim() ||
        message.blocks?.some(item => item.type === 'text' && item.content.trim())
    )
  const fallback = !hasHistoryText && block.output?.trim()
  const childText =
    !hasHistoryText && (showHistory || fallback)
      ? textPositions
          .map(index => {
            const child = block.children![index]!
            return child.type === 'text' ? child.content.trim() : ''
          })
          .join('\n\n')
      : ''
  const output = fallback && !childText.includes(fallback) ? block.output : ''
  const first = nested[0]?.id
  const renderChild = useCallback(
    (child: ChatSubagentBlock) => (
      <View key={child.id}>
        {child.id !== first ? (
          <View style={[styles.rowSeparator, { backgroundColor: tokens.separator }]} />
        ) : null}
        <AgentRow block={child} onSelect={onSelect} />
      </View>
    ),
    [first, onSelect, tokens.separator]
  )
  return (
    <ScrollView testID="subagent-conversation" contentContainerStyle={styles.conversation}>
      {block.description?.trim() ? (
        <View style={styles.delegation}>
          <AssistantMarkdown>{block.description}</AssistantMarkdown>
        </View>
      ) : null}
      {block.summary?.trim() ? <AssistantMarkdown muted>{block.summary}</AssistantMarkdown> : null}
      {content.map(message => (
        <View key={message.id} style={styles.group}>
          <ProcessingTimeline message={message} showThinkingBlocks />
          {message.fileChanges &&
          (message.status === 'completed' || message.status === 'failed') ? (
            <FileChangesSummary summary={message.fileChanges} />
          ) : null}
        </View>
      ))}
      {showHistory && !hasHistoryText && childText ? (
        <AssistantMarkdown>{childText}</AssistantMarkdown>
      ) : null}
      {output ? <AssistantMarkdown streaming={running}>{output}</AssistantMarkdown> : null}
      {nested.length ? (
        <View
          style={[
            styles.groupCard,
            { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
          ]}
        >
          {renderItems(nested, renderChild, {})}
        </View>
      ) : null}
      {projectBound && !running ? (
        <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
          项目会话仅显示主对话中已有的子智能体记录
        </Text>
      ) : null}
      {history.loading ? <ActivityIndicator testID="subagent-history-loading" /> : null}
      {history.error ? (
        <ErrorNotice
          error={history.error}
          title="无法加载子智能体记录"
          testID="subagent-history-error"
          retryTestID="subagent-history-retry"
          onRetry={() => setRevision(value => value + 1)}
        />
      ) : null}
    </ScrollView>
  )
})

const styles = StyleSheet.create({
  touchArea: { maxWidth: '100%', minHeight: 44, justifyContent: 'center' },
  pill: { borderRadius: 15, overflow: 'hidden' },
  pillContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    minHeight: 30,
  },
  activeDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: '#3b8c3c' },
  sheet: { flex: 1 },
  grabberRow: { alignItems: 'center', paddingTop: 10, paddingBottom: 2 },
  grabber: { width: 36, height: 4, borderRadius: 2 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, minHeight: 54 },
  headerSideSpacer: { width: 64, alignItems: 'flex-end', justifyContent: 'center' },
  action: { width: 64, minHeight: 44, alignItems: 'flex-start', justifyContent: 'center' },
  doneButton: { height: 34, borderRadius: 17, overflow: 'hidden' },
  doneContent: {
    height: 34,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneLabel: { fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  headerTitleBlock: { flex: 1, minWidth: 0, alignItems: 'center', gap: 2 },
  title: { textAlign: 'center', fontSize: 17, fontWeight: '600' },
  subtitle: { textAlign: 'center', fontSize: 12 },
  list: { paddingHorizontal: 16, paddingVertical: 14, gap: 18 },
  group: { gap: 8 },
  subGroup: { gap: 6 },
  sectionLabel: { paddingHorizontal: 6, fontWeight: '600' },
  subGroupLabel: { paddingHorizontal: 6 },
  groupCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  rowSeparator: {
    height: StyleSheet.hairlineWidth ?? 1,
    marginLeft: 58,
    marginRight: 16,
  },
  iconBadge: {
    width: 34,
    height: 34,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentRow: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  grow: { flex: 1, minWidth: 0 },
  conversation: { padding: 20, gap: 20 },
  delegation: { alignSelf: 'flex-end', maxWidth: '90%' },
})
