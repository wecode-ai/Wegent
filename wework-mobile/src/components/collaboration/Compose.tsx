import { useFloatingHeader, useNavigationInset } from './FloatingHeader'
import { ConversationEdgeMask } from '../ConversationEdgeMask'
import { InlineBack } from '../InlineBack'
import { ChoiceRow, FormGroup, SearchField } from './FormControls'
import { useSearch } from './search'
import { ErrorNotice } from '../errors/ErrorNotice'
import { usePreventRemove } from '@react-navigation/native'
import { randomUUID } from 'expo-crypto'
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FlatList, ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { Text } from 'react-native-paper'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import type { Project } from '@/services/collaboration'
import {
  createIndependentIssueDraft,
  issueAssigneeKey,
} from '../../../../packages/collaboration/src/platform/independentIssueDraft'
import { canDelegateIssueInProject } from '../../../../packages/collaboration/src/permissions'
import { marketPermissions } from '../../../../packages/collaboration/src/platform/agentMarketModel'
import type { IssueParticipant } from '../../../../packages/collaboration/src/platform/issueParticipants'
import { createAsyncResource, type Screen, useCollaboration, useResource } from './context'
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
  const [project, setProject] = useState(route.params?.project ?? null)
  const [model] = useState(() =>
    createIndependentIssueDraft(null, userId, undefined, {
      initialProjectId: project?.id,
      initialAssignee: initial && { kind: 'agent', id: initial.id },
    })
  )
  const { draft, people } = useSyncExternalStore(model.subscribe, model.getSnapshot)
  const [picker, setPicker] = useState<PickMode>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const locked = useRef(false)
  const [requestId] = useState(() => randomUUID())
  const local = project?.project_store === 'local'
  const person = people.find(p => p.key === issueAssigneeKey(draft))
  const label =
    person?.kind === 'human' && person.id === userId ? '我' : person?.name || initial?.name || '我'
  const canSave = !!draft.title.trim() && (local || !!service.personal)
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
        onConfirm: () => navigation.dispatch(data.action),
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
    locked.current = true
    setBusy(true)
    try {
      const input = {
        ...draft,
        title: draft.title.trim(),
        description: draft.description.trim(),
        ...(local ? { assignee_id: 0 } : {}),
      }
      const target = await service.create(
        input,
        project,
        project?.board_config?.statuses?.[0]?.id ?? (local ? statuses(project)[0] : draft.status),
        requestId
      )
      changed(target)
      created.current = target
      setSaved(true)
    } catch (error) {
      locked.current = false
      setBusy(false)
      showErrorAlert(error, { title: '未能新建事项' })
    }
  }
  const options = useMemo(
    () => (picker === 'project' ? projects.filter(canDelegateIssueInProject) : []),
    [projects, picker]
  )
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
                  selected={!project}
                  label="不关联项目"
                  onPress={() => {
                    setProject(null)
                    model.setProjectId('')
                    if (project) model.delegateTo(self(userId))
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
                  selected={project?.id === item.id}
                  onPress={() => {
                    if (item.id !== project?.id) {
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
          <PeoplePicker
            selectedKey={issueAssigneeKey(draft)}
            mode={picker}
            project={project}
            select={p => {
              model.delegateTo(p)
              setPicker(undefined)
            }}
          />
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
            detail={project?.name ?? '不关联项目'}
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
          {!local && !!service.personal && (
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
            : project
              ? person?.kind === 'agent'
                ? '项目成员按项目权限查看，执行方式由项目设置决定。'
                : '项目成员按项目权限查看事项。'
              : '独立事项仅你和受邀参与者可见。'}
          {person?.kind === 'agent' && !project
            ? ' 保存后，在详情确认设备和模型，再开始执行。'
            : ''}
        </Text>
        {local || service.personal ? (
          <Action
            id="save"
            solid
            label={busy ? '正在保存…' : '新建事项'}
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
  const { service, userId } = useCollaboration()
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
    [service, userId, mode, project, term, remoteSearch]
  )
  const state = useResource(options, !remoteSearch || !!term)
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
            <ResourceState state={state} id="people" retry={options.reload} />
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
