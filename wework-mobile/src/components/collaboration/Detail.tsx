import { useOperationError } from './useOperationError'
import { CommentDraft, useDraftScope } from './drafts'
import { InlineBack } from '../InlineBack'
import { ConversationEdgeMask } from '../ConversationEdgeMask'
import { useNavigationInset } from './FloatingHeader'
import { createIssueDiscussion } from '@/services/issueDiscussion'
import { subscribeIdleResource } from '../../../../packages/chat-core/src/async-resource'
import type { ProjectChatMessage } from '../../../../packages/chat-core/src/project-chat'
import { useDiscussion, DiscussionBar, DiscussionRow, RelatedInfo, type Reply } from './Discussion'
import { randomUUID } from 'expo-crypto'
import { useIsFocused, usePreventRemove } from '@react-navigation/native'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { LiquidGlassSurface } from '../LiquidGlass'
import { InterfaceIcon } from '../InterfaceIcon'
import { FormGroup, ChoiceRow } from './FormControls'
import {
  Platform,
  Pressable,
  RefreshControl,
  SectionList,
  TextInput,
  View,
  type LayoutChangeEvent,
  type ScrollViewProps,
} from 'react-native'
import {
  KeyboardChatScrollView,
  KeyboardGestureArea,
  KeyboardStickyView,
} from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useSharedValue } from 'react-native-reanimated'
import { CollaborationViewport } from './CollaborationViewport'
import { DRAWER_EDGE_INSET } from '@/domain/drawerLayout'
import { fromTaskLookup } from '@/domain/work'
import { Text } from 'react-native-paper'
import { pendingIssueHumanRequests } from '../../../../packages/collaboration/src/issueParticipation'
import { getCollaborationIssueActionPermissions } from '../../../../packages/collaboration/src/permissions'
import type { WorkspaceTaskBinding } from '../../../../packages/collaboration/src/ports/SharedWorkspaceApi'
import type { Issue, IssueTarget } from '@/services/collaboration'
import { showErrorAlert } from '@/services/errorAlerts'
import {
  createAsyncResource,
  useCurrentProject,
  useCollaboration,
  useResource,
  type Routes,
  type Screen,
} from './context'
import {
  Action,
  Hint,
  ResourceState,
  styles,
  usePalette,
  statuses,
  statusName,
  assignee,
  scroll,
} from './controls'
import { PeoplePicker } from './Compose'
import { AgentRun } from './AgentRun'
import { CommentRunnerPicker } from './CommentRunnerPicker'
import { IssueBody } from './IssueBody'
import { Disclosure, TaskRow, type DetailRow, type DetailSection } from './DetailRows'

export function Detail({ route, navigation }: Screen<'issue'>) {
  return (
    <IssueScreen
      key={JSON.stringify([
        route.params.project?.project_store,
        route.params.projectId,
        route.params.project?.id,
        route.params.id,
        route.params.rootCommentId,
      ])}
      route={route}
      navigation={navigation}
    />
  )
}

function IssueScreen({ route, navigation }: Screen<'issue'>) {
  const original = route.params
  const { service, changed } = useCollaboration()
  const projectId = original.project?.id ?? original.projectId
  const { local, ready, catalog, projects, project } = useCurrentProject(
    original.project,
    projectId
  )
  const target = useMemo(() => {
    if (!projectId) return original
    return { ...original, project, projectId }
  }, [original, project, projectId])
  const { drafts, owner } = useDraftScope(local)
  const draft = useMemo(() => {
    const key = JSON.stringify([owner, projectId || null, target.id, target.rootCommentId])
    return drafts.comments.get(key) ?? new CommentDraft(drafts.comments, key)
  }, [drafts, owner, projectId, target.id, target.rootCommentId])
  const reply = useSyncExternalStore(draft.subscribe, draft.reply)
  // The draft outlives a connection, but edit permissions belong to the current session.
  const resource = useMemo(
    () => createAsyncResource(original.id, signal => service.detail(original, signal)),
    [original, service, ready, catalog]
  )
  const state = useResource(resource, ready)
  const top = useNavigationInset()
  const invited = !local && state.data?.invited_only
  if (state.data && state.status !== 'error' && projectId && !invited && !project)
    return (
      <View style={[styles.page, { paddingTop: top }]}>
        {projects.status === 'ready' ? (
          <Hint text="项目已移除或无权访问" />
        ) : (
          <ResourceState state={projects} id="issue-project" retry={catalog.reload} />
        )}
      </View>
    )
  return (
    <View style={styles.page}>
      {!ready && (
        <View style={{ paddingTop: top }}>
          <Hint text={local ? '本机执行环境尚未就绪' : '云端连接恢复后可查看事项'} />
        </View>
      )}
      {(!state.data || state.status === 'error') && (
        <View style={{ paddingTop: top }}>
          <ResourceState state={state} id="detail" retry={resource.reload} />
        </View>
      )}
      {state.data && state.status !== 'error' && (
        <IssueContent
          draft={draft}
          reply={reply}
          setReply={draft.setReply}
          navigation={navigation}
          target={target}
          issue={state.data}
          setIssue={(updated, background) => {
            if (catalog !== (local ? service.localProjects : service.cloudProjects)) return
            if (!resource.hasSubscribers()) {
              changed(target)
              return
            }
            const current = resource.getSnapshot().data
            if (
              !current ||
              (background && current !== state.data) ||
              updated.version < current.version
            )
              return
            resource.update(() => updated)
            changed(target, updated)
          }}
        />
      )}
    </View>
  )
}

function IssueContent({
  draft,
  reply,
  setReply,
  navigation,
  issue,
  target,
  setIssue,
}: {
  draft: CommentDraft
  reply?: Reply
  setReply: (value: Reply | undefined) => void
  navigation: Screen<'issue'>['navigation']
  issue: Issue
  target: Routes['issue']
  setIssue: (issue: Issue, background?: boolean) => void
}) {
  const { service, userId, runtime } = useCollaboration()
  const { project } = target
  const { colors, sub } = usePalette()
  const permissions =
    project || issue.invited_only
      ? getCollaborationIssueActionPermissions(
          project ?? { project_store: 'backend', current_user_id: userId, access_role: 'Viewer' },
          issue
        )
      : {
          canEdit: issue.can_edit === true,
          canComment: !!issue.edit_context && !issue.edit_context.archived,
          canAssign: issue.can_edit === true,
          canStartWork: false,
        }
  const [mode, setMode] = useState<'status' | 'owner'>()
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const comments = useMemo(
    () => createIssueDiscussion(service, runtime.api, target),
    [service, runtime.api, target]
  )
  const messages = useSyncExternalStore(comments.subscribe, comments.getSnapshot)
  const active = useIsFocused()
  const captureError = useOperationError(active, comments)
  useLayoutEffect(() => {
    comments.setActive?.(active)
  }, [active, comments])
  const live = useMemo(
    () =>
      active || !messages.live
        ? messages.live
        : { streamingBody: messages.live.streamingBody, subscribe: subscribeIdleResource },
    [active, messages.live]
  )

  const files = useMemo(() => service.attachments(target), [service, target])
  useEffect(() => files.invalidate(), [files, issue.version])
  useEffect(() => () => files.dispose(), [files])
  function refreshComments() {
    if (comments.getSnapshot().status === 'loading') return
    files.invalidate()
    return comments.reload()
  }
  const top = useNavigationInset()
  const selectingOwner = mode === 'owner'
  const cancelOwner = () => setMode(undefined)
  usePreventRemove(selectingOwner, cancelOwner)
  useLayoutEffect(() => {
    if (!selectingOwner || Platform.OS !== 'ios') return
    // The picker occupies this same route. Do not preview the previous project.
    navigation.setOptions({ gestureEnabled: false, title: '选择负责人' })
    return () => navigation.setOptions({ gestureEnabled: true, title: '事项详情' })
  }, [selectingOwner, navigation])
  const { bottom } = useSafeAreaInsets()
  const dock = useCommentDock(bottom, active, permissions.canComment)
  const canViewTasks = !!project && permissions.canStartWork
  const tasks = useRelatedTasks(target, canViewTasks && active)
  const [showUpdates, setShowUpdates] = useState(false)
  const discussion = useDiscussion(target, issue, messages, userId)
  const focus = useDiscussionFocus(
    active && !selectingOwner && messages.status === 'ready' ? discussion.focusIndex : -1,
    canViewTasks ? 1 : 0,
    top
  )
  const sections = useMemo(() => {
    const rows: DetailSection[] = []
    if (canViewTasks)
      rows.push({ key: 'tasks', data: tasks.expanded ? (tasks.state.data?.items ?? []) : [] })
    rows.push({ key: 'comments', data: discussion.entries })
    if (discussion.history.length)
      rows.push({ key: 'updates', data: showUpdates ? discussion.history : [] })
    return rows
  }, [
    canViewTasks,
    tasks.expanded,
    tasks.state.data,
    discussion.entries,
    discussion.history,
    showUpdates,
  ])
  const resource = issue.edit_context?.resources.find(
    r => r.kind === 'agent' && String(r.id) === issue.assignee_agent_id
  )
  const team = resource?.team_id
  async function perform(operation: () => Promise<void>, title: string | (() => string)) {
    if (lock.current) return
    const report = captureError()
    lock.current = true
    setBusy(true)
    try {
      await operation()
    } catch (error) {
      report?.(error, typeof title === 'function' ? title() : title)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  function update(fields: { status: string } | { assignee_user_id: number }) {
    setMode(undefined)
    void perform(async () => {
      const next = await service.change(target, issue.version, fields)
      setIssue(next)
    }, '未能更新事项')
  }
  function markRead() {
    void perform(async () => {
      const next = await service.markRead(
        target,
        Math.max(issue.activity_read_sequence ?? 0, discussion.latest),
        issue.content_revision ?? issue.version
      )
      setIssue(next)
    }, '未能标记已读')
  }
  function send() {
    if (lock.current) return
    const submission = draft.beginSend(randomUUID)
    if (!submission) return
    let persisted = false
    void perform(
      () =>
        comments.send(submission.body, submission.clientId, submission.reply?.id, {
          commentOnly: issue.invited_only || (!!project && !permissions.canStartWork),
          externalAgent: submission.reply?.externalAgent,
          onPersisted() {
            persisted = true
            submission.acknowledge()
            files.invalidate()
          },
          onIssueUpdated: updated => setIssue(updated, true),
        }),
      () => (persisted ? '评论已发送，未能确认智能体执行' : '评论未发送')
    ).finally(submission.finish)
  }
  return (
    <>
      {active && comments.runners && messages.live && messages.status !== 'error' && (
        <CommentRunnerHost source={comments.runners} />
      )}
      {selectingOwner ? (
        <InlineBack onBack={cancelOwner}>
          <CollaborationViewport screen="owner">
            <PeoplePicker
              prefix={<Action id="owner-cancel" label="取消选择负责人" onPress={cancelOwner} />}
              selectedKey={
                issue.assignee_user_id != null ? 'human:' + issue.assignee_user_id : undefined
              }
              mode="human"
              project={project}
              select={person => update({ assignee_user_id: person.id })}
            />
          </CollaborationViewport>
        </InlineBack>
      ) : (
        <KeyboardGestureArea
          interpolator="ios"
          offset={dock.height}
          textInputNativeID={commentInputID}
          style={[styles.page, { marginBottom: bottom }]}
        >
          <SectionList<DetailRow, DetailSection>
            {...scroll}
            {...(target.rootCommentId && focus.listProps)}
            testID="collab-detail"
            style={styles.page}
            contentContainerStyle={[styles.body, { paddingTop: top }]}
            automaticallyAdjustsScrollIndicatorInsets={false}
            scrollIndicatorInsets={{ top }}
            sections={sections}
            stickySectionHeadersEnabled={false}
            keyExtractor={item =>
              'taskId' in item
                ? item.id
                : item.kind === 'comment'
                  ? item.card.root.messageId
                  : item.kind === 'reply'
                    ? 'reply-' + item.message.messageId
                    : item.kind + '-' + item.index
            }
            renderScrollComponent={dock.renderScroll}
            refreshControl={
              <RefreshControl
                progressViewOffset={top}
                onRefresh={refreshComments}
                refreshing={messages.settled && messages.status === 'loading'}
              />
            }
            ListHeaderComponent={
              <View style={{ gap: 12, paddingTop: 12 }}>
                <Text style={{ color: sub }}>
                  {project?.name ?? (issue.cloud_project_id ? '受邀事项' : '独立事项')}
                  {issue.cloud_project_id && issue.sequence_number
                    ? '  #' + issue.sequence_number
                    : ''}
                </Text>
                <Text selectable style={[styles.title, { lineHeight: 29 }]}>
                  {issue.title}
                </Text>
                <View style={styles.choices}>
                  {permissions.canEdit ? (
                    <Action
                      id="status"
                      disabled={busy}
                      label={statusName(issue.status, project)}
                      expanded={mode === 'status'}
                      onPress={() => setMode(mode === 'status' ? undefined : 'status')}
                    />
                  ) : (
                    <Text>{statusName(issue.status, project)}</Text>
                  )}
                  {permissions.canAssign &&
                  !issue.invited_only &&
                  project?.project_store !== 'local' ? (
                    <Action
                      id="owner"
                      disabled={busy}
                      label={'负责人 · ' + assignee(issue)}
                      onPress={() => setMode('owner')}
                    />
                  ) : (
                    <Text>负责人 · {assignee(issue)}</Text>
                  )}
                </View>
                {mode === 'status' && (
                  <FormGroup>
                    {statuses(project).map((status, index) => (
                      <ChoiceRow
                        separator={index > 0}
                        key={status}
                        id={'status-' + status}
                        label={statusName(status, project)}
                        selected={status === issue.status}
                        onPress={() =>
                          status === issue.status ? setMode(undefined) : update({ status })
                        }
                      />
                    ))}
                  </FormGroup>
                )}
                {pendingIssueHumanRequests(issue).map(request => (
                  <View
                    key={request.id}
                    style={{
                      backgroundColor: colors.surfaceVariant,
                      padding: 12,
                      borderRadius: 14,
                      gap: 5,
                    }}
                  >
                    <Text style={styles.label}>待确认</Text>
                    <Text selectable>{request.question}</Text>
                  </View>
                ))}
                {!!issue.description && (
                  <IssueBody id="description" content={issue.description} files={files} />
                )}
                <RelatedInfo issue={issue} />
                {!issue.cloud_project_id && (
                  <Text style={[styles.caption, { color: sub }]}>仅创建者和受邀参与者可见</Text>
                )}
                {!issue.cloud_project_id &&
                  !!team &&
                  !!service.personal &&
                  active &&
                  !issue.edit_context?.archived && (
                    <AgentRun team={team} issue={issue} name={resource.name} />
                  )}
              </View>
            }
            renderSectionHeader={({ section }) => {
              if (section.key === 'tasks')
                return (
                  <>
                    <Disclosure
                      id="tasks"
                      expanded={tasks.expanded}
                      toggle={tasks.toggle}
                      count={tasks.state.data?.items.length}
                    />
                    {tasks.expanded && (
                      <ResourceState id="tasks" state={tasks.state} retry={tasks.retry} />
                    )}
                    {tasks.expanded && tasks.state.status === 'ready' && !section.data.length && (
                      <Hint text="暂无关联任务" />
                    )}
                  </>
                )
              if (section.key === 'updates')
                return (
                  <Disclosure
                    id="updates"
                    count={discussion.history.length}
                    expanded={showUpdates}
                    toggle={() => setShowUpdates(value => !value)}
                  />
                )
              return (
                <View
                  style={{
                    borderTopWidth: tasks.expanded && tasks.state.data?.items.length ? 0 : 0.5,
                    borderColor: colors.outlineVariant,
                    marginTop: canViewTasks ? 0 : 16,
                  }}
                >
                  <DiscussionBar
                    discussion={discussion}
                    busy={busy}
                    markRead={project || target.projectId ? markRead : undefined}
                  />
                  <ResourceState state={messages} id="comments" retry={refreshComments} />
                  {messages.status === 'ready' && !section.data.length && (
                    <Hint
                      text={
                        !discussion.total
                          ? '暂无讨论'
                          : discussion.mode === 'unread'
                            ? '没有未读讨论'
                            : discussion.mode === 'mentions'
                              ? '暂无提及我的讨论'
                              : '暂无讨论'
                      }
                    />
                  )}
                </View>
              )
            }}
            renderItem={({ item }) =>
              'taskId' in item ? (
                tasks.row(item)
              ) : (
                <DiscussionRow
                  item={item}
                  flash={
                    focus.flash &&
                    item.kind === 'comment' &&
                    item.card.root.messageId === target.rootCommentId
                  }
                  expanded={
                    item.kind === 'comment' && discussion.expanded(item.card.root.messageId)
                  }
                  mentioned={
                    item.kind === 'comment'
                      ? discussion.mentioned.has(item.card.root.messageId)
                      : item.kind === 'reply' && discussion.mentioned.has(item.message.messageId)
                  }
                  toggle={discussion.toggle}
                  files={files}
                  first={
                    discussion.mode === 'all' &&
                    item.kind === 'comment' &&
                    item.card.root.messageId === discussion.first
                  }
                  viewer={userId}
                  live={live}
                  reply={
                    permissions.canComment && (project || target.projectId) ? setReply : undefined
                  }
                  open={canViewTasks ? tasks.openMessage : undefined}
                  opening={tasks.opening}
                />
              )
            }
          />
          {top > 0 && <ConversationEdgeMask edge="top" height={top + 16} />}
        </KeyboardGestureArea>
      )}
      {permissions.canComment && (
        <CommentComposer
          savedDraft={draft}
          onLayout={dock.onLayout}
          height={dock.height}
          bottom={bottom}
          active={active}
          hidden={selectingOwner}
          busy={busy}
          send={send}
          reply={reply}
          cancel={() => setReply(undefined)}
        />
      )}
    </>
  )
}

function CommentRunnerHost({
  source,
}: {
  source: NonNullable<ReturnType<typeof createIssueDiscussion>['runners']>
}) {
  const pending = useSyncExternalStore(source.subscribe, source.getSnapshot)
  return pending ? (
    <CommentRunnerPicker key={pending.id} pending={pending} close={() => source.close(pending)} />
  ) : null
}

// One navigation request owns the scroll. Live updates must not pull the reader back.
function useDiscussionFocus(index: number, sectionIndex: number, top: number) {
  const ref = useRef<SectionList<DetailRow, DetailSection>>(null)
  const finished = useRef(false)
  const measured = useRef(-1)
  const frame = useRef<number | undefined>(undefined)
  const [flash, setFlash] = useState(false)
  const locate = useCallback(() => {
    if (index < 0 || finished.current || frame.current !== undefined) return
    // Let the native list commit the cell measurements for this layout.
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined
      if (!ref.current || finished.current) return
      finished.current = true
      ref.current.scrollToLocation({
        sectionIndex,
        itemIndex: index + 1, // The section header occupies position zero.
        animated: false,
        viewOffset: top + 8,
      })
      if (finished.current) setFlash(true)
    })
  }, [index, sectionIndex, top])
  useLayoutEffect(() => {
    locate()
    return () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
      frame.current = undefined
    }
  }, [locate])
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(false), 2000)
    return () => clearTimeout(timer)
  }, [flash])
  function onScrollToIndexFailed({
    highestMeasuredFrameIndex,
  }: {
    highestMeasuredFrameIndex: number
  }) {
    // SectionList only exposes its measured range for variable-height rows.
    finished.current = false
    if (highestMeasuredFrameIndex <= measured.current) return
    measured.current = highestMeasuredFrameIndex
    ref.current?.getScrollResponder()?.scrollToEnd({ animated: false })
  }
  function onScrollBeginDrag() {
    finished.current = true
  }
  return {
    flash,
    listProps: { ref, onContentSizeChange: locate, onScrollToIndexFailed, onScrollBeginDrag },
  }
}

const commentInputID = 'collab-comment-input'

// SectionList uses the same keyboard-aware scroll component as the chat list.
// Only composer layout changes update the inset. Keyboard frames stay native.
function useCommentDock(bottom: number, active: boolean, canComment: boolean) {
  const height = useSharedValue(0)
  const [gestureOffset, setGestureOffset] = useState(0)
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const next = event.nativeEvent.layout.height
      height.value = next
      setGestureOffset(next)
    },
    [height]
  )
  const renderScroll = useCallback(
    (props: ScrollViewProps) => (
      <KeyboardChatScrollView
        {...props}
        applyWorkaroundForContentInsetHitTestBug={Platform.OS === 'ios'}
        extraContentPadding={canComment ? height : undefined}
        keyboardLiftBehavior="whenAtEnd"
        freeze={!active}
        offset={bottom}
      />
    ),
    [active, bottom, canComment, height]
  )
  return { height: canComment ? gestureOffset : 0, onLayout, renderScroll }
}

function CommentComposer({
  savedDraft,
  onLayout,
  height,
  bottom,
  active,
  reply,
  cancel,
  hidden,
  busy,
  send,
}: {
  savedDraft: CommentDraft
  onLayout: (event: LayoutChangeEvent) => void
  height: number
  bottom: number
  active: boolean
  reply?: Reply
  cancel: () => void
  hidden: boolean
  busy: boolean
  send: () => void
}) {
  const { text: draft, sending } = useSyncExternalStore(savedDraft.subscribe, savedDraft.read)
  const setDraft = savedDraft.setText
  const { sub, dark, colors, accent } = usePalette()
  const input = useRef<TextInput>(null)
  useEffect(() => {
    if (reply) input.current?.focus()
  }, [reply])
  if (hidden) return null
  const disabled = busy || !!sending || !draft.trim()
  const placeholder = reply ? '写回复…' : '发起新讨论…'
  return (
    <KeyboardStickyView
      enabled={active}
      collapsable={false}
      onLayout={onLayout}
      testID="collab-comment-dock"
      pointerEvents="box-none"
      offset={{ opened: bottom }}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom,
      }}
    >
      <ConversationEdgeMask edge="bottom" height={height + 24} />
      <LiquidGlassSurface
        colorScheme={dark ? 'dark' : 'light'}
        style={{
          borderRadius: 25,
          marginHorizontal: 14,
          marginBottom: DRAWER_EDGE_INSET,
          marginTop: 8,
        }}
        isInteractive={false}
        fallbackStyle={{ backgroundColor: colors.surface, borderColor: colors.outlineVariant }}
      >
        {reply && (
          <View
            style={[
              styles.row,
              {
                marginHorizontal: 16,
                borderBottomWidth: 0.5,
                borderBottomColor: colors.outlineVariant,
              },
            ]}
          >
            <InterfaceIcon name="arrow-undo-outline" color={sub} size={16} />
            <Text style={[styles.fill, { fontSize: 15, color: sub }]} numberOfLines={1}>
              回复 {reply.name}
            </Text>
            <Action id="reply-cancel" disabled={busy} label="取消" onPress={cancel} />
          </View>
        )}
        <View
          style={[
            styles.row,
            {
              alignItems: 'flex-end',
              paddingLeft: 17,
              paddingRight: 3,
              paddingVertical: 3,
              gap: 4,
            },
          ]}
        >
          <TextInput
            ref={input}
            nativeID={commentInputID}
            testID="collab-comment"
            accessibilityLabel={placeholder}
            multiline
            editable={!busy}
            style={[
              styles.fill,
              {
                minHeight: 44,
                maxHeight: 136,
                fontSize: 17,
                color: colors.onSurface,
                paddingHorizontal: 0,
                paddingVertical: 11,
              },
            ]}
            placeholder={placeholder}
            placeholderTextColor={sub}
            value={draft}
            onChangeText={setDraft}
          />
          <Pressable
            testID="collab-comment-send"
            accessibilityRole="button"
            accessibilityLabel={reply ? '发送回复' : '发送讨论'}
            accessibilityState={{ disabled, busy }}
            disabled={disabled}
            onPress={send}
            style={({ pressed }) => ({
              width: 44,
              height: 44,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <View
              style={{
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: disabled ? colors.surfaceVariant : accent,
              }}
            >
              <InterfaceIcon
                name="arrow-up"
                size={18}
                color={disabled ? sub : dark ? '#101820' : 'white'}
              />
            </View>
          </Pressable>
        </View>
      </LiquidGlassSurface>
    </KeyboardStickyView>
  )
}

function useRelatedTasks(target: IssueTarget, enabled: boolean) {
  const { service, runtime, openTask, phone } = useCollaboration()
  const project = target.project
  const ownedByViewer = useCallback(
    (item: WorkspaceTaskBinding) =>
      !!project &&
      item.taskUserId === project.current_user_id &&
      item.projectId === project.id &&
      item.issueId === target.id &&
      !item.standInPending,
    [project, target.id]
  )
  const resource = useMemo(
    () =>
      createAsyncResource(target.id, async signal => {
        const items = await service.bindings(target, signal)
        const byAddress = new Map<string, WorkspaceTaskBinding>()
        for (const item of items) {
          if (ownedByViewer(item)) byAddress.set(bindingKey(item), item)
        }
        return { items, byAddress }
      }),
    [target, service, ownedByViewer]
  )
  const [expanded, setExpanded] = useState(false)
  const [request, setRequest] = useState<{ address: string; id: string }>()
  const state = useResource(resource, enabled && (expanded || !!request))
  const hasTasks = !!state.data?.items.length
  const devices = useMemo(
    () => new Map(hasTasks ? runtime.devices.map(device => [device.device_id, device]) : []),
    [runtime.devices, hasTasks]
  )
  const local = project?.project_store === 'local'
  const availableOnDevice = useCallback(
    (deviceId: string) =>
      local ? !!phone?.ownsDevice(deviceId) : devices.has(deviceId) && !phone?.ownsDevice(deviceId),
    [local, phone, devices]
  )
  const open = useCallback(
    (item: WorkspaceTaskBinding) => {
      if (enabled && ownedByViewer(item))
        setRequest(previous => previous ?? { id: item.id, address: bindingKey(item) })
    },
    [enabled, ownedByViewer]
  )
  const openMessage = useCallback(
    (message: ProjectChatMessage) => {
      const address = message.runtimeAddress
      if (!enabled || !address || message.traceState !== 'available') return
      setRequest(previous => previous ?? { id: message.messageId, address: bindingKey(address) })
    },
    [enabled]
  )

  const item = request && state.data?.byAddress.get(request.address)
  const available = !!item && availableOnDevice(item.deviceId)
  const deviceName = item && (local ? '本机' : devices.get(item.deviceId)?.name)
  useEffect(() => {
    if (!request) return
    if (!enabled || !project) {
      setRequest(undefined)
      return
    }
    if (state.status === 'loading' || state.status === 'idle') return
    const controller = new AbortController()
    const { signal } = controller
    async function navigate() {
      try {
        if (state.status === 'error') throw state.error
        if (!project || !item || !available) throw new Error('当前执行任务不可用')
        const { deviceId, taskId, executionContext: context } = item
        const task = await runtime.api.collaborationTask(deviceId, taskId, signal)
        if (signal.aborted) return
        const scope = { projectId: project.id, issueId: target.id }
        const address = {
          deviceId,
          taskId,
          runtime: context?.runtime || task?.runtime,
          threadId: context?.threadId || task?.threadId,
          workspacePath: context?.workspacePath || task?.workspacePath,
          workspaceKind: context?.workspaceKind || task?.workspaceKind,
          worktreeId: context?.worktreeId || task?.worktreeId,
          runtimeHandle: item.modelSelection
            ? { ...task?.runtimeHandle, modelSelection: item.modelSelection }
            : task?.runtimeHandle,
          issueExecution: scope,
          ...(project.project_store === 'backend' ? { projectSession: scope } : {}),
        }
        openTask(
          fromTaskLookup(
            {
              address,
              sourceWorkspacePath: address.workspacePath ?? '',
              title: item.taskTitle || task?.title || taskId,
              deviceName: deviceName ?? deviceId,
              projectName: project.name,
              updatedAt: Date.parse(item.linkedAt),
              running: false,
            },
            task
          )
        )
      } catch (error) {
        if (!signal.aborted) showErrorAlert(error, { title: '无法打开关联任务' })
      } finally {
        if (!signal.aborted) setRequest(undefined)
      }
    }
    void navigate()
    return () => controller.abort()
  }, [
    enabled,
    project,
    request,
    item,
    available,
    state.status,
    state.error,
    deviceName,
    runtime.api,
    target.id,
    openTask,
  ])

  function row(item: WorkspaceTaskBinding) {
    if (!project || !enabled) return null
    const owned = ownedByViewer(item)
    return (
      <TaskRow
        item={item}
        available={owned && availableOnDevice(item.deviceId)}
        owned={owned}
        opening={request?.id}
        device={local ? '本机' : devices.get(item.deviceId)?.name}
        open={open}
      />
    )
  }
  return {
    expanded,
    opening: request?.id,
    openMessage,
    toggle: () => setExpanded(value => !value),
    state,
    retry: resource.reload,
    row,
  }
}

function bindingKey({ deviceId, taskId }: { deviceId: string; taskId: string }) {
  return deviceId.length + ':' + deviceId + taskId
}
