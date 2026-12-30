import { useMemo, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  View,
} from 'react-native'
import { Text } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { IssueHumanRequest } from '../../../../packages/collaboration/src/issueParticipation'
import type { PendingIssue } from '@/domain/pendingProjects'
import { canAssignPending, type PendingPerson } from '@/services/pendingAssignment'
import { createAsyncResource, useCollaboration, useResource } from '../collaboration/context'
import { Action, Hint, ResourceState, scroll, styles, usePalette } from '../collaboration/controls'
import { ChoiceRow, SearchField } from '../collaboration/FormControls'
import { useSearch } from '../collaboration/search'
import { ErrorNotice } from '../errors/ErrorNotice'

interface Props {
  request: IssueHumanRequest
  target: PendingIssue
  busy: boolean
  assign?: (person: PendingPerson) => Promise<boolean>
}

const fields = (person: PendingPerson) => [person.name, String(person.id)]

function MemberPicker({
  request,
  target: { projectId, store },
  busy,
  assign,
  close,
}: Required<Props> & { close: () => void }) {
  const { top, bottom } = useSafeAreaInsets()
  const { colors, sub } = usePalette()
  const { service, userId, userLabel } = useCollaboration()
  const [query, setQuery] = useState('')
  const members = useMemo(
    () =>
      createAsyncResource<PendingPerson[]>('pending-assignees', async signal => {
        if (store === 'local') return [{ id: userId, name: userLabel || 'local' }]
        const people = await service.members({ id: projectId, project_store: store }, signal)
        return people.map(member => ({ id: Number(member.user_id), name: member.user_name }))
      }),
    [service, userId, userLabel, projectId, store]
  )
  const state = useResource(members)
  const search = useSearch(state.data, query, fields)

  async function select(person: PendingPerson) {
    if (busy) return
    Keyboard.dismiss()
    if (person.id === request.recipient_user_id || (await assign(person))) close()
  }

  return (
    <Modal visible animationType="slide" onRequestClose={close} statusBarTranslucent>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={[styles.page, { backgroundColor: colors.background }]}
      >
        <View style={[styles.body, { paddingTop: top + 8, gap: 8, paddingBottom: 6 }]}>
          <View style={styles.row}>
            <Text style={[styles.fill, styles.title]}>指派问题</Text>
            <Action id="pending-assign-close" label="取消" disabled={busy} onPress={close} />
          </View>
          <Text style={{ color: sub }}>仅指派这条问题，不会更改事项负责人。</Text>
          {store === 'backend' && (
            <SearchField
              testID="pending-assign-search"
              value={query}
              onChangeText={setQuery}
              placeholder="搜索项目成员"
            />
          )}
          <ResourceState state={state} id="pending-members" retry={members.reload} />
          {search.error ? <ErrorNotice error={search.error} onRetry={search.retry} /> : null}
        </View>
        {busy || search.pending ? (
          <ActivityIndicator accessibilityLabel={busy ? '正在指派' : '正在搜索'} />
        ) : state.status === 'ready' && !search.error ? (
          <FlatList
            {...scroll}
            contentContainerStyle={[styles.body, { paddingBottom: bottom + 20 }]}
            data={search.hits ?? state.data}
            keyExtractor={item => String(item.id)}
            ListEmptyComponent={<Hint text="没有匹配的成员" />}
            renderItem={({ item }) => (
              <ChoiceRow
                id={'pending-person-' + item.id}
                icon="person-outline"
                label={item.name}
                detail={'#' + item.id}
                selected={request.recipient_user_id === item.id}
                onPress={() => void select(item)}
              />
            )}
          />
        ) : null}
      </KeyboardAvoidingView>
    </Modal>
  )
}

export function PendingAssignee({ request, target, busy, assign }: Props) {
  const { sub } = usePalette()
  const [open, setOpen] = useState(false)
  const allowed = canAssignPending(target, request) && assign
  const unassigned = request.recipient_user_id == null
  const name = unassigned ? '尚未指派' : request.recipient_name || '#' + request.recipient_user_id
  return (
    <View style={styles.row}>
      <Text style={[styles.fill, { color: sub }]}>
        问题处理人 · {name}
        {request.blocks_progress ? ' · 等待回复后继续' : ''}
      </Text>
      {allowed ? (
        <Action
          id="pending-assign"
          label={unassigned ? '指派' : '转派'}
          disabled={busy}
          onPress={() => {
            Keyboard.dismiss()
            setOpen(true)
          }}
        />
      ) : (
        <Text style={{ color: sub }}>
          {request.can_assign === false ? '无权指派' : '暂不可指派'}
        </Text>
      )}
      {allowed && open && (
        <MemberPicker
          request={request}
          target={target}
          busy={busy}
          assign={allowed}
          close={() => !busy && setOpen(false)}
        />
      )}
    </View>
  )
}
