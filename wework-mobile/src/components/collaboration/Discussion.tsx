import { InterfaceIcon } from '../InterfaceIcon'
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Linking, Pressable, StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import type { ProjectChatMessage as Message } from '../../../../packages/chat-core/src/project-chat'
import { projectReplyTarget } from '../../../../packages/collaboration/src/execution/projectComment'
import { groupIssueTimelineThreads } from '../../../../packages/collaboration/src/issue-detail/issueThreads'
import { issueActivityTimeline } from '../../../../packages/collaboration/src/issue-detail/issueActivityTimeline'
import {
  indexIssueDiscussion,
  type DiscussionMode,
} from '../../../../packages/collaboration/src/issue-detail/issueDiscussionIndex'
import {
  issueActivitySender,
  resolveMessageRunStatus,
} from '../../../../packages/collaboration/src/issue-detail/activityMessageUtils'
import { issueActivityTimestamp } from '../../../../packages/collaboration/src/issue-detail/issueTimestamp'
import { publicExecutionReplyText } from '../../../../packages/collaboration/src/issue-detail/activityDisplayBody'
import { executionDisplayStatus } from '../../../../packages/collaboration/src/issue-detail/executionStatus'
import { managerAssignments } from '../../../../packages/collaboration/src/issue-detail/managerActivity'
import { subscribeIdleResource } from '../../../../packages/chat-core/src/async-resource'
import type { LiveDiscussion } from '@/services/issueDiscussion'
import type { Issue, IssueFiles } from '@/services/collaboration'
import { showErrorAlert } from '@/services/errorAlerts'
import type { Routes } from './context'
import { IssueBody } from './IssueBody'
import { displayTime, type DiscussionItem } from './DetailRows'
import { ChoiceRow, FormGroup } from './FormControls'
import { Segments, styles, statusName, usePalette } from './controls'

export type Reply = { id: string; name: string; externalAgent?: Message['sender'] }
type Source = { data?: Message[]; currentUserId?: string }
export function useDiscussion(
  target: Routes['issue'],
  issue: Issue,
  messages: Source,
  userId: number
) {
  const [mode, setMode] = useState<DiscussionMode>('all')
  const { project, rootCommentId } = target
  const projectId = project?.id || target.projectId
  const [author, setAuthor] = useState('')
  const index = useMemo(() => {
    const scoped = projectId
      ? messages.data
          ?.filter(m => m.taskId === target.id && String(m.projectId) === projectId)
          .map(m =>
            project?.project_store !== 'local' && m.traceState !== 'available' && m.runtimeAddress
              ? { ...m, runtimeAddress: null }
              : m
          )
      : messages.data
    const cards = groupIssueTimelineThreads(scoped ?? [])
    const timeline = issueActivityTimeline({
      cards,
      enabled: true,
      statusHistory: [],
      assignmentHistory: [],
    })
    const ids = new Set([String(userId)])
    if (messages.currentUserId) ids.add(messages.currentUserId)
    return indexIssueDiscussion(timeline, ids, undefined, '助手代发')
  }, [projectId, project?.project_store, target.id, userId, messages.data, messages.currentUserId])
  const history = useMemo(
    () =>
      issueActivityTimeline({
        cards: [],
        enabled: true,
        createdAt: issue.created_at,
        statusHistory: issue.status_history ?? [],
        assignmentHistory: issue.assignment_history ?? [],
      }).reverse(),
    [issue]
  )
  const cursor = issue.activity_read_sequence ?? (issue.is_unread ? 0 : Infinity)
  const source = author ? index.byAuthor.get(author) : index.groups
  const entries = mode === 'unread' ? source?.unreadAt(cursor) : source?.[mode]
  const [overrides, setOverrides] = useState<Record<DiscussionMode, ReadonlySet<string>>>(() => ({
    all: new Set(rootCommentId ? [rootCommentId] : []),
    mentions: new Set(),
    unread: new Set(),
  }))
  const expanded = useCallback(
    (id: string) => (mode === 'mentions') !== overrides[mode].has(id),
    [mode, overrides]
  )
  const toggle = useCallback(
    (id: string) => {
      setOverrides(current => {
        const next = new Set(current[mode])
        if (!next.delete(id)) next.add(id)
        return { ...current, [mode]: next }
      })
    },
    [mode]
  )
  const { rows, focusIndex } = useMemo(() => {
    const result: DiscussionItem[] = []
    let focusIndex = -1
    for (const item of entries ?? []) {
      if (rootCommentId && item.card.root.messageId === rootCommentId) focusIndex = result.length
      result.push(item)
      const replies = item.card.displayReplies ?? item.card.replies
      if (replies.length !== 1 && !expanded(item.card.root.messageId)) continue
      for (const [i, message] of replies.entries())
        result.push({ kind: 'reply', message, last: i === replies.length - 1 })
    }
    return { rows: result, focusIndex }
  }, [entries, expanded, rootCommentId])
  return {
    mode,
    focusIndex,
    expanded,
    toggle,
    mentioned: index.mentioned,
    setMode,
    author,
    setAuthor,
    authors: index.authors,
    entries: rows,
    history,
    total: index.groups.all.length,
    unread: index.unreadMessageCount(cursor),
    latest: index.latestSequence,
    first: source?.firstUnread(cursor)?.card.root.messageId,
  }
}

const discussionFilters = [
  ['all', '全部'],
  ['mentions', '@我'],
  ['unread', '未读'],
] as const

export function DiscussionBar({
  discussion: d,
  markRead,
  busy,
}: {
  discussion: ReturnType<typeof useDiscussion>
  markRead?: () => void
  busy: boolean
}) {
  const { accent, sub } = usePalette()
  const [choose, setChoose] = useState(false)
  if (!d.total) return null
  return (
    <View style={{ gap: 6, paddingTop: 10 }}>
      <View style={[styles.row, { minHeight: 44, flexWrap: 'wrap', rowGap: 0 }]}>
        <Text style={{ fontWeight: '600', fontSize: 17 }}>讨论</Text>
        <Text style={[styles.caption, { flexGrow: 1, color: sub }]}>
          {d.total} 条{d.unread ? ' · ' + d.unread + ' 未读' : ''}
        </Text>
        {!!d.unread && markRead && (
          <Pressable
            testID="collab-mark-read"
            accessibilityRole="button"
            disabled={busy}
            onPress={markRead}
            style={ui.action}
          >
            <Text style={{ color: accent }}>标为已读</Text>
          </Pressable>
        )}
        <Pressable
          testID="collab-author"
          accessibilityRole="button"
          accessibilityState={{ expanded: choose }}
          onPress={() => setChoose(v => !v)}
          style={[styles.row, ui.action, { maxWidth: '35%', gap: 3 }]}
        >
          <Text style={{ flexShrink: 1, color: d.author ? accent : sub }} numberOfLines={1}>
            {d.authors.get(d.author) ?? '按人'}
          </Text>
          <InterfaceIcon name={choose ? 'chevron-up' : 'chevron-down'} size={12} color={sub} />
        </Pressable>
      </View>
      {choose && (
        <FormGroup>
          {([['', '全部成员'], ...d.authors] as [string, string][]).map(([key, name], index) => (
            <ChoiceRow
              key={key}
              id={'author-' + (key || 'all')}
              label={name}
              separator={index > 0}
              selected={key === d.author}
              onPress={() => {
                d.setAuthor(key)
                setChoose(false)
              }}
            />
          ))}
        </FormGroup>
      )}
      <Segments
        label="讨论范围"
        id="filter"
        inline
        items={discussionFilters}
        value={d.mode}
        change={d.setMode}
      />
    </View>
  )
}

export function RelatedInfo({ issue }: { issue: Issue }) {
  const { sub, colors, accent, dark } = usePalette()
  if (!issue.badges?.length) return null
  return (
    <View style={{ gap: 6 }}>
      <Text style={[styles.caption, { color: sub }]}>关联信息</Text>
      {issue.badges.map(badge => {
        const href = badge.url && /^https?:\/\//i.test(badge.url) ? badge.url : undefined
        const tint =
          badge.tone === 'success'
            ? dark
              ? '#64D996'
              : '#137944'
            : badge.tone === 'danger'
              ? colors.error
              : href
                ? accent
                : sub
        return (
          <Pressable
            key={badge.id}
            testID={'collab-related-' + badge.id}
            disabled={!href}
            accessibilityRole={href ? 'link' : 'text'}
            onPress={() =>
              href &&
              void Linking.openURL(href).catch(error =>
                showErrorAlert(error, { title: '无法打开链接' })
              )
            }
            style={[
              styles.row,
              {
                backgroundColor: colors.surfaceVariant,
                borderRadius: 12,
                minHeight: 50,
                padding: 12,
              },
            ]}
          >
            <InterfaceIcon
              name={href?.includes('/pull/') ? 'git-pull-request-outline' : 'link-outline'}
              size={18}
              color={tint}
            />
            <View style={styles.fill}>
              <Text style={{ fontSize: 15, fontWeight: '500' }}>{badge.label}</Text>
              {!!badge.tooltip && badge.tooltip !== badge.label && (
                <Text style={[styles.caption, { color: sub }]}>{badge.tooltip}</Text>
              )}
            </View>
            {href && <InterfaceIcon name="open-outline" size={17} color={sub} />}
          </Pressable>
        )
      })}
    </View>
  )
}

type ThreadProps = {
  files: IssueFiles
  viewer: number
  live?: LiveDiscussion
  mentioned?: boolean
  reply?: (value: Reply) => void
  open?: (message: Message) => void
  opening?: string
}
const labels: Record<string, string> = {
  succeeded: '已完成',
  running: '处理中',
  queued: '排队中',
  starting: '启动中',
  failed: '失败',
  cancelled: '已取消',
  waiting_approval: '待确认',
  waiting_runtime: '等待设备',
  cancelling: '取消中',
  skipped: '已跳过',
}

const Entry = memo(function Entry({
  message: m,
  latest,
  nested,
  files,
  viewer,
  reply,
  open,
  opening,
  live,
  mentioned,
}: ThreadProps & { message: Message; latest?: Message; nested?: boolean }) {
  const { accent, colors, sub, dark } = usePalette()
  const agent = m.sender.type === 'agent'
  const name = issueActivitySender(m, '助手代发', undefined, viewer).label
  const run =
    agent &&
    (m.metadata.execution_dispatch !== 'comment_only' ||
      m.metadata.collaboration_turn_start === true)
  const status = run ? executionDisplayStatus(resolveMessageRunStatus(undefined, m)) : null
  const tint =
    status === 'succeeded'
      ? dark
        ? '#66DA94'
        : '#157943'
      : status === 'failed'
        ? colors.error
        : sub
  const stream =
    m.status === 'streaming' && m.metadata.collaboration_turn_start !== true ? live : undefined
  const body = useSyncExternalStore(
    stream?.subscribe ?? subscribeIdleResource,
    () => stream?.streamingBody(m) ?? publicExecutionReplyText(m) ?? m.content
  )
  const assignments = managerAssignments(m.metadata)
  const title =
    m.traceState === 'available' && typeof m.metadata.workflow_task_title === 'string'
      ? m.metadata.workflow_task_title
      : ''
  const size = nested ? 23 : 30
  return (
    <View style={{ flexDirection: 'row', gap: 9, paddingTop: nested ? 10 : 16 }}>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: agent ? 9 : size / 2,
          backgroundColor: agent ? colors.onSurface : colors.surfaceVariant,
          alignItems: 'center',
          justifyContent: 'center',
          marginTop: 5,
        }}
      >
        {agent ? (
          <InterfaceIcon
            name="hardware-chip-outline"
            color={colors.surface}
            size={nested ? 14 : 18}
          />
        ) : (
          <Text style={{ fontWeight: '600', fontSize: 13 }} maxFontSizeMultiplier={1.2}>
            {name.slice(0, 1)}
          </Text>
        )}
      </View>
      <View style={[styles.fill, { gap: 3 }]}>
        <View style={[styles.row, { gap: 6, minHeight: 44, flexWrap: 'wrap', rowGap: 4 }]}>
          <View style={{ flexGrow: 1, flexBasis: 112 }}>
            <Text numberOfLines={2} style={{ fontSize: 16, fontWeight: '600' }}>
              {name}
            </Text>
            <Text style={[styles.caption, { color: sub }]}>
              {m.metadata.dispatch_role === 'manager' ? '团队负责人 · ' : ''}
              {displayTime(issueActivityTimestamp(m))}
            </Text>
          </View>
          {mentioned && (
            <View
              style={{
                backgroundColor: colors.primaryContainer,
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: 7,
              }}
            >
              <Text style={{ fontWeight: '600', fontSize: 12, color: accent }}>@我</Text>
            </View>
          )}
          {!!status && !!labels[status] && (
            <View
              style={{
                borderRadius: 8,
                paddingHorizontal: 9,
                paddingVertical: 3,
                backgroundColor:
                  status === 'succeeded'
                    ? dark
                      ? '#173725'
                      : '#E7F6EC'
                    : status === 'failed'
                      ? colors.errorContainer
                      : colors.surfaceVariant,
              }}
            >
              <Text style={{ color: tint, fontSize: 13, fontWeight: '500' }}>{labels[status]}</Text>
            </View>
          )}
          {!!reply && m.sender.type !== 'system' && (
            <Pressable
              testID={'collab-reply-' + m.messageId}
              accessibilityLabel={'回复' + name}
              accessibilityRole="button"
              style={ui.action}
              onPress={() => {
                const { rootMessageId, externalAgent } = projectReplyTarget(m, latest)
                reply({ id: rootMessageId, name, externalAgent })
              }}
            >
              <InterfaceIcon name="arrow-undo-outline" color={sub} size={18} />
            </Pressable>
          )}
        </View>
        {assignments.map((entry, i) => (
          <Text key={i} style={{ fontSize: 14, lineHeight: 21, color: sub }}>
            将「{entry.taskTitle}」分配给{entry.assigneeName}
          </Text>
        ))}
        {!!body && (
          <IssueBody id={'comment-' + m.messageId} files={files} content={body} collapsible />
        )}
        {!body && !assignments.length && run && <Text style={{ fontSize: 15 }}>开始处理</Text>}
        {open && m.traceState === 'available' && !!m.runtimeAddress && (
          <Pressable
            accessibilityRole="button"
            testID={'collab-execution-' + m.messageId}
            style={[styles.row, { minHeight: 44, gap: 5 }]}
            disabled={!!opening}
            accessibilityState={{ disabled: !!opening, busy: opening === m.messageId }}
            onPress={() => open(m)}
          >
            {opening === m.messageId ? (
              <ActivityIndicator size="small" color={accent} />
            ) : (
              <InterfaceIcon name="play-circle-outline" size={17} color={accent} />
            )}
            <Text style={[styles.fill, { color: accent }]}>{title || '查看执行'}</Text>
            <InterfaceIcon name="chevron-forward" size={14} color={accent} />
          </Pressable>
        )}
      </View>
    </View>
  )
})

export const DiscussionRow = memo(function DiscussionRow({
  item,
  first,
  flash,
  expanded,
  toggle,
  ...props
}: ThreadProps & {
  item: DiscussionItem
  first: boolean
  flash?: boolean
  expanded: boolean
  toggle: (id: string) => void
}) {
  const { colors, sub, accent } = usePalette()
  const end = [ui.end, { borderColor: colors.outlineVariant }]
  const stem = [ui.stem, { borderColor: colors.outlineVariant }]
  if (item.kind === 'reply') {
    return (
      <View style={item.last ? end : undefined}>
        <View style={stem}>
          <Entry {...props} message={item.message} nested />
        </View>
      </View>
    )
  }
  if (item.kind !== 'comment') {
    const summary =
      item.kind === 'created'
        ? '创建事项'
        : item.kind === 'status'
          ? (item.entry.by_user_name ?? '') +
            ' 更新为 ' +
            (item.entry.to_status_name || statusName(item.entry.to_status, null))
          : item.entry.action === 'unassign'
            ? '取消指派'
            : '指派给 ' + (item.entry.to_name || '成员')
    return (
      <View style={[styles.row, { paddingVertical: 10 }]}>
        <Text style={styles.fill}>{summary}</Text>
        <Text style={[styles.caption, { color: sub }]}>{displayTime(item.at)}</Text>
      </View>
    )
  }
  const replies = item.card.displayReplies ?? item.card.replies
  const linked = replies.length === 1 || (expanded && replies.length > 1)
  return (
    <View
      style={[
        !linked && end,
        flash && { backgroundColor: colors.primaryContainer, borderRadius: 12 },
      ]}
    >
      {first && (
        <View style={[styles.row, { paddingTop: 12 }]}>
          <Text style={{ fontSize: 13, color: accent }}>新消息</Text>
          <View
            style={[styles.fill, { height: StyleSheet.hairlineWidth, backgroundColor: accent }]}
          />
        </View>
      )}
      <Entry
        {...props}
        message={item.card.root}
        latest={props.live ? item.card.replies.at(-1) : undefined}
      />
      {replies.length > 1 && (
        <View style={stem}>
          <Pressable
            style={[styles.row, { minHeight: 44 }]}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => toggle(item.card.root.messageId)}
            testID={'collab-replies-' + item.card.root.messageId}
          >
            <Text style={{ color: accent, fontWeight: '500' }}>
              {expanded ? '收起回复' : replies.length + ' 条回复'}
            </Text>
            <InterfaceIcon
              name={expanded ? 'chevron-up' : 'chevron-down'}
              size={15}
              color={accent}
            />
          </Pressable>
        </View>
      )}
    </View>
  )
})
const ui = StyleSheet.create({
  end: { paddingBottom: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  stem: { marginLeft: 14, paddingLeft: 12, borderLeftWidth: 1.5 },
  action: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
})
