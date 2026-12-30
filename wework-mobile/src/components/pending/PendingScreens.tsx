import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useIsFocused } from '@react-navigation/native'
import { Keyboard } from 'react-native'
import type { PendingEntry } from '@/domain/pendingWork'
import { fromTaskLookup } from '@/domain/work'
import type { RequestUserInputResponse } from '@/types/runtime'
import { draftRecipient } from '@/services/pendingArchive'
import { showErrorAlert } from '@/services/errorAlerts'
import {
  projectInCatalog,
  useCollaboration,
  useResource,
  type Screen,
} from '../collaboration/context'
import { usePendingQueue } from './context'
import { PendingList } from './PendingList'
import { PendingDetail } from './PendingDetail'

export function PendingOverview({ navigation }: Screen<'overview'>) {
  const queue = usePendingQueue()
  const state = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const open = useCallback(
    (row: PendingEntry) => {
      Keyboard.dismiss()
      navigation.navigate('pendingDetail', { id: row.id, history: row.answeredAt != null })
    },
    [navigation]
  )
  return (
    <PendingList
      {...state}
      open={open}
      refresh={() => queue.refresh()}
      retryFailed={queue.retryFailed}
      hasDraft={queue.hasDraft}
      dismissAll={() => void queue.dismiss(state.pending)}
    />
  )
}

export function PendingDetailScreen({ navigation, route }: Screen<'pendingDetail'>) {
  const queue = usePendingQueue()
  const { service, phone, openTask, runtime, localReady, cloudReady } = useCollaboration()
  useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const id = route.params.id
  const row = queue.find(id, route.params.history)
  const focused = useIsFocused()
  const [requested, setRequested] = useState<string>()
  const target = row?.issue
  const address = row?.conversation?.address
  const local = target?.store === 'local'
  const accessible =
    !!target &&
    (local ? localReady : cloudReady) &&
    (!local || (!!phone && (!address || phone.ownsDevice(address.deviceId))))
  const catalog = local ? service.localProjects : service.cloudProjects
  const destination =
    accessible && focused && target
      ? JSON.stringify([id, target.store, target.projectId, target.issueId, target.rootCommentId])
      : undefined
  const discussion = !!destination && requested === destination
  const projects = useResource(catalog, discussion)
  const original = useRef<AbortController | null>(null)
  useLayoutEffect(
    () => () => {
      original.current?.abort()
      original.current = null
    },
    [focused, row]
  )
  useEffect(() => {
    if (!discussion) {
      if (requested) setRequested(undefined)
      return
    }
    if (
      !target ||
      projects !== catalog.getSnapshot() ||
      !projects.settled ||
      projects.status === 'loading'
    )
      return
    setRequested(undefined)
    const project = projectInCatalog(projects.data, target.projectId)
    if (projects.status === 'error' || (local && !project)) {
      showErrorAlert(projects.error ?? new Error('找不到该本机项目'), { title: '无法打开原讨论' })
      return
    }
    navigation.navigate('issue', {
      project,
      projectId: target.projectId,
      id: target.issueId,
      rootCommentId: target.rootCommentId,
    })
  }, [catalog, projects, discussion, requested, local, target, navigation])

  async function openOriginal() {
    const item = row?.conversation
    if (!item || original.current) return
    const { deviceId, taskId } = item.address
    const controller = new AbortController()
    original.current = controller
    try {
      if (!runtime.devices.some(d => d.device_id === deviceId && d.status !== 'offline'))
        throw new Error('设备当前不可用')
      if (item.address.runtime && !row?.cached) {
        openTask(item)
        return
      }
      const task = await runtime.api.collaborationTask(deviceId, taskId, controller.signal)
      if (controller.signal.aborted) return
      if (!task || task.taskId !== taskId) throw new Error('原会话已不可用')
      const conversation = {
        ...item,
        sourceWorkspacePath: item.sourceWorkspacePath || task.workspacePath,
        title: task.title || item.title,
        address: {
          deviceId,
          taskId,
          runtime: task.runtime,
          threadId: task.threadId,
          workspacePath: task.workspacePath,
          workspaceKind: task.workspaceKind,
          worktreeId: task.worktreeId,
          runtimeHandle: task.runtimeHandle,
        },
      }
      openTask(item.sourceWorkspacePath ? conversation : fromTaskLookup(conversation, task))
    } catch (error) {
      if (!controller.signal.aborted) showErrorAlert(error, { title: '无法打开原会话' })
    } finally {
      if (original.current === controller) original.current = null
    }
  }
  async function finish(op: Promise<boolean>) {
    const success = await op
    if (success && navigation.isFocused()) navigation.goBack()
    return success
  }
  const [, update] = useState(0)
  function setDraft(value: string) {
    if (!row) return
    queue.setDraft(row, value)
    update(old => old + 1)
  }
  return (
    <PendingDetail
      key={row ? draftRecipient(row) : id}
      row={row}
      busy={!!(row && queue.isBusy(row)) || discussion}
      draft={row ? queue.getDraft(row) : ''}
      setDraft={setDraft}
      discardDraft={() => setDraft('')}
      reply={(value: string | RequestUserInputResponse) =>
        row ? finish(queue.reply(row, value)) : Promise.resolve(false)
      }
      assign={
        row?.sharedRequest &&
        row.issue &&
        !row.cached &&
        row.sharedRequest.can_assign !== false &&
        row.sharedRequest.status === 'pending'
          ? person => finish(queue.assign(row, person))
          : undefined
      }
      dismiss={() => {
        if (row) void finish(queue.dismiss([row]))
      }}
      openOriginal={() => void openOriginal()}
      openDiscussion={
        destination
          ? () => {
              Keyboard.dismiss()
              setRequested(destination)
            }
          : undefined
      }
    />
  )
}
