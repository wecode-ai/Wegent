import { useDraftScope } from './drafts'
import { useFloatingHeader, useNavigationInset } from './FloatingHeader'
import { ConversationEdgeMask } from '../ConversationEdgeMask'
import { InlineBack } from '../InlineBack'
import { ChoiceRow, FormGroup, SearchField } from './FormControls'
import { useSearch } from './search'
import { ErrorNotice } from '../errors/ErrorNotice'
import { useOperationError } from './useOperationError'
import { useIsFocused, usePreventRemove } from '@react-navigation/native'
import { randomUUID } from 'expo-crypto'
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FlatList, ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { Text } from 'react-native-paper'
import { confirmNativeAction } from '@/services/errorAlerts'
import type { Project } from '@/services/collaboration'
import {
  createIndependentIssueDraft,
  issueAssigneeKey,
} from '../../../../packages/collaboration/src/platform/independentIssueDraft'
import { canDelegateIssueInProject } from '../../../../packages/collaboration/src/permissions'
import { marketPermissions } from '../../../../packages/collaboration/src/platform/agentMarketModel'
import type { IssueParticipant } from '../../../../packages/collaboration/src/platform/issueParticipants'
import {
  createAsyncResource,
  type Screen,
  useCollaboration,
  useCurrentProject,
  useResource,
} from './context'
import {
  Action,
  Hint,
  ResourceState,
  scroll,
  listScroll,
  styles,
  usePalette,
  statuses,
} from './controls'

const participantFields = (p: IssueParticipant) => [p.name]
function self(id: number): IssueParticipant {
  return { id, key: 'human:' + id, name: '我', kind: 'human' }
}
type PickMode = 'project' | 'agent' | 'human'

export function Compose({ route, navigation }: Screen<'compose'>) {
  const { service, projects, userId, onLogin, changed } = useCollaboration()
  const { sub, colors } = usePalette()
  const top = useNavigationInset()
  const initial = route.params?.agent
  const [selected, setProject] = useState(route.params?.project ?? null)
  const { local, ready, catalog, projects: catalogState, project } = useCurrentProject(selected)
  const focused = useIsFocused()
  const captureError = useOperationError(focused && ready, catalog)
  const canCreate = ready && (!selected || (!!project && canDelegateIssueInProject(project)))
  const { drafts, owner } = useDraftScope(local)
  const key = JSON.stringify([owner, selected?.id, initial?.id])
  const [model] = useState(() => {
    const model = createIndependentIssueDraft(null, userId, undefined, {
      initialProjectId: selected?.id,
      initialAssignee: initial && { kind: 'agent', id: initial.id },
    })
    const saved = drafts.issues.get(key)
    if (saved) {
      model.setField('title', saved.title)
      model.setField('description', saved.description)
      if (saved.assignee) model.delegateTo(saved.assignee)
    }
    return model
  })
  const { draft, people } = useSyncExternalStore(model.subscribe, model.getSnapshot)
  const [picker, setPicker] = useState<PickMode>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const locked = useRef(false)
  const person = people.find(p => p.key === issueAssigneeKey(draft))
  const assignee = local ? undefined : person
  const previousKey = useRef(key)
  useLayoutEffect(() => {
    if (previousKey.current !== key) {
      const saved = drafts.issues.get(key)
      if (saved) {
        model.setField('title', saved.title)
        model.setField('description', saved.description)
        model.delegateTo(saved.assignee ?? self(userId))
        previousKey.current = key
        return
      }
      drafts.issues.delete(previousKey.current)
      previousKey.current = key
    }
    if (saved) return
    if (!draft.title && !draft.description) drafts.issues.delete(key)
    else
      drafts.issues.remember(
        key,
        { title: draft.title, description: draft.description, assignee },
        randomUUID
      )
  }, [draft.title, draft.description, assignee, drafts, key, model, saved, userId])
  const label =
    person?.kind === 'human' && person.id === userId ? '我' : person?.name || initial?.name || '我'
  const canSave = !!draft.title.trim() && canCreate
  useLayoutEffect(() => {
    if (!canCreate && picker && picker !== 'project') setPicker(undefined)
  }, [canCreate, picker])
  const dirty = !!draft.title || !!draft.description
  usePreventRemove(!saved && (!!picker || busy || dirty), ({ data }) => {
    if (picker) {
      setPicker(undefined)
      return
    }
    if (!locked.current)
      confirmNativeAction('放弃新建事项？', '已填写的内容将丢失。', {
        confirmLabel: '放弃',
        destructive: true,
        onConfirm: () => {
          drafts.issues.delete(key)
          navigation.dispatch(data.action)
        },
      })
  })
  const created = useRef<Screen<'issue'>['route']['params'] | null>(null)
  useLayoutEffect(() => {
    if (saved && created.current) navigation.replace('issue', created.current)
  }, [saved, navigation])
  useLayoutEffect(
    () =>
      navigation.setOptions({
        title: picker
          ? { project: '选择项目', agent: '选择智能体', human: '选择负责人' }[picker]
          : '新建事项',
        headerLeft: () => (
          <Action
            id="cancel"
            disabled={busy}
            label={picker ? '返回' : '取消'}
            onPress={() => (picker ? setPicker(undefined) : navigation.goBack())}
          />
        ),
      }),
    [navigation, picker, busy]
  )
  async function submit() {
    if (locked.current || !canSave) return
    if (
      selected &&
      (catalog !== (local ? service.localProjects : service.cloudProjects) ||
        catalog.getSnapshot() !== catalogState)
    )
      return
    const report = captureError()
    locked.current = true
    setBusy(true)
    try {
      const input = {
        ...draft,
        title: draft.title.trim(),
        description: draft.description.trim(),
        ...(local ? { assignee_id: 0 } : {}),
      }
      const { requestId } = drafts.issues.remember(
        key,
        { title: draft.title, description: draft.description, assignee },
        randomUUID
      )
      const acknowledge = drafts.issues.receipt(key)
      const target = await service.create(
        input,
        project,
        project?.board_config?.statuses?.[0]?.id ?? (local ? statuses(project)[0] : draft.status),
        requestId
      )
      acknowledge()
      changed(target)
      created.current = target
      setSaved(true)
    } catch (error) {
      locked.current = false
      setBusy(false)
      report?.(error, '未能新建事项')
    }
  }
  const options = useMemo(
    () => (picker === 'project' ? projects.filter(canDelegateIssueInProject) : []),
    [projects, picker]
  )
  const selectedProject = (item: Project) =>
    selected?.id === item.id && selected.project_store === item.project_store
  if (picker)
    return (
      <InlineBack onBack={() => setPicker(undefined)}>
        {picker === 'project' ? (
          <>
            <FlatList
              {...listScroll(top)}
              data={options}
              keyExtractor={p => p.project_store + p.id}
              ListHeaderComponent={
                <ChoiceRow
                  icon="list-outline"
                  id="no-project"
                  selected={!selected}
                  label="不关联项目"
                  onPress={() => {
                    setProject(null)
                    model.setProjectId('')
                    if (selected) model.delegateTo(self(userId))
                    setPicker(undefined)
                  }}
                />
              }
              renderItem={({ item }) => (
                <ChoiceRow
                  separator
                  icon="layers-outline"
                  id={'choose-project-' + item.id}
                  label={item.name + (item.project_store === 'local' ? ' · 本机' : '')}
                  selected={selectedProject(item)}
                  onPress={() => {
                    if (!selectedProject(item)) {
                      model.setProjectId(item.id)
                      model.delegateTo(self(userId))
                      setProject(item)
                    }
                    setPicker(undefined)
                  }}
                />
              )}
            />
            {top > 0 && <ConversationEdgeMask edge="top" height={top + 16} />}
          </>
        ) : (
          canCreate && (
            <PeoplePicker
              selectedKey={issueAssigneeKey(draft)}
              mode={picker}
              project={project}
              select={p => {
                model.delegateTo(p)
                setPicker(undefined)
              }}
            />
          )
        )}
      </InlineBack>
    )
  return (
    <>
      <ScrollView
        style={styles.page}
        {...scroll}
        contentContainerStyle={[styles.body, { gap: 12, paddingTop: top + 14 }]}
        automaticallyAdjustsScrollIndicatorInsets={false}
        scrollIndicatorInsets={{ top }}
        pointerEvents={busy ? 'none' : 'auto'}
      >
        <FormGroup>
          <TextInput
            testID="collab-title"
            accessibilityLabel="事项标题"
            placeholder="需要完成什么？"
            placeholderTextColor={sub}
            value={draft.title}
            onChangeText={v => model.setField('title', v)}
            style={{
              minHeight: 54,
              fontSize: 20,
              fontWeight: '600',
              paddingHorizontal: 0,
              color: colors.onSurface,
            }}
          />
          <TextInput
            testID="collab-description"
            multiline
            textAlignVertical="top"
            accessibilityLabel="事项描述"
            placeholder="补充背景、目标或验收标准（选填）"
            placeholderTextColor={sub}
            style={{
              minHeight: 126,
              paddingHorizontal: 0,
              paddingVertical: 12,
              fontSize: 17,
              color: colors.onSurface,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderColor: colors.outlineVariant,
            }}
            value={draft.description}
            onChangeText={v => model.setField('description', v)}
          />
        </FormGroup>
        <FormGroup>
          <ChoiceRow
            id="choose-project"
            icon="layers-outline"
            label="项目"
            detail={project?.name ?? selected?.name ?? '不关联项目'}
            disclosure
            onPress={() => setPicker('project')}
          />
        </FormGroup>
        <Text style={[styles.caption, { color: sub, marginHorizontal: 12 }]}>负责人 · {label}</Text>
        <FormGroup>
          <ChoiceRow
            id="assign-self"
            icon="person-outline"
            selected={draft.assignee_id === userId}
            label="我"
            onPress={() => model.delegateTo(self(userId))}
          />
          {!local && canCreate && (
            <>
              <ChoiceRow
                id="assign-other"
                icon="people-outline"
                separator
                disclosure
                selected={person?.kind === 'human' && person.id !== userId}
                label="其他人"
                onPress={() => setPicker('human')}
              />
              <ChoiceRow
                id="assign-agent"
                icon="sparkles"
                separator
                disclosure
                selected={person?.kind === 'agent'}
                label="智能体"
                onPress={() => setPicker('agent')}
              />
            </>
          )}
        </FormGroup>
        <Text style={[styles.caption, { color: sub, marginHorizontal: 12 }]}>
          {local
            ? '保存在本机项目中。'
            : selected
              ? person?.kind === 'agent'
                ? '项目成员按项目权限查看，执行方式由项目设置决定。'
                : '项目成员按项目权限查看事项。'
              : '独立事项仅你和受邀参与者可见。'}
          {person?.kind === 'agent' && !selected
            ? ' 保存后，在详情确认设备和模型，再开始执行。'
            : ''}
        </Text>
        {ready &&
          selected &&
          !canCreate &&
          (catalogState.status === 'ready' ? (
            <Hint text="项目已移除或无权新建事项，请重新选择项目" />
          ) : (
            <ResourceState state={catalogState} retry={catalog.reload} id="compose-project" />
          ))}
        {local || service.personal ? (
          <Action
            id="save"
            solid
            label={
              busy ? '正在保存…' : ready ? '新建事项' : local ? '等待本机就绪' : '等待云端连接'
            }
            disabled={!canSave || busy}
            onPress={submit}
          />
        ) : (
          <Action id="compose-login" label="登录后新建独立事项" onPress={onLogin} />
        )}
      </ScrollView>
      {top > 0 && <ConversationEdgeMask edge="top" height={top + 16} />}
    </>
  )
}

export function PeoplePicker({
  prefix,
  selectedKey,
  mode,
  project,
  select,
}: {
  prefix?: React.ReactNode
  selectedKey?: string | null
  mode: 'human' | 'agent'
  project: Project | null
  select: (person: IssueParticipant) => void
}) {
  const { service, userId, cloudReady } = useCollaboration()
  const [query, setQuery] = useState('')
  const keyword = query.trim()
  const remoteSearch = mode === 'human' && !project
  const term = remoteSearch ? keyword : ''
  const options = useMemo(
    () =>
      createAsyncResource<IssueParticipant[]>(
        'choices',
        async signal => {
          if (mode === 'agent') {
            const agents = await service.delegateAgents(project)
            return agents
              .filter(agent => marketPermissions(agent, userId).delegate)
              .map(a => ({
                kind: 'agent',
                id: a.team_id!,
                name: a.name,
                key: 'agent:' + a.team_id,
              }))
          }
          const people = project
            ? (await service.members(project, signal))
                .filter(p => p.can_be_assignee !== false)
                .map(p => ({ id: p.user_id, user_name: p.user_name }))
            : (await service.personal!.searchUsers(term)).users
          return people.map(p => ({
            kind: 'human',
            id: p.id,
            name: p.user_name,
            key: 'human:' + p.id,
          }))
        },
        { delayMs: remoteSearch ? 250 : 0 }
      ),
    [service, userId, mode, project, term, remoteSearch, cloudReady]
  )
  const state = useResource(options, cloudReady && (!remoteSearch || !!term))
  const search = useSearch(state.data, remoteSearch ? '' : keyword, participantFields)
  const data = search.hits ?? state.data
  const inset = useNavigationInset()
  const { header, top } = useFloatingHeader(
    <View style={{ paddingTop: 12, paddingHorizontal: 18, paddingBottom: 8 }}>
      {prefix}
      <SearchField
        testID="collab-person-search"
        value={query}
        onChangeText={setQuery}
        placeholder={mode === 'agent' ? '搜索可委托的智能体' : '搜索用户名'}
      />
    </View>,
    inset
  )
  return (
    <View style={styles.page}>
      {header}
      <FlatList
        {...listScroll(top)}
        ListHeaderComponent={
          <>
            {cloudReady ? (
              <ResourceState state={state} id="people" retry={options.reload} />
            ) : (
              <Hint text="云端连接恢复后可选择负责人" />
            )}
            {search.error ? <ErrorNotice error={search.error} onRetry={search.retry} /> : null}
          </>
        }
        data={data}
        ListEmptyComponent={
          state.status === 'ready' && !search.pending ? <Hint text="没有匹配的结果" /> : null
        }
        renderItem={({ item }) => (
          <ChoiceRow
            id={'person-' + item.key}
            label={item.name}
            detail={'#' + item.id}
            icon={mode === 'agent' ? 'sparkles' : 'person-outline'}
            selected={selectedKey === item.key}
            onPress={() => select(item)}
          />
        )}
      />
    </View>
  )
}
