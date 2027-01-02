import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppState, Linking } from 'react-native'
import { TaskReminderReceipts } from '@/domain/taskReminder'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { runtimeDeviceIndex } from '@/domain/deviceOrdering'
import { assistantConversationItem } from '@/domain/mobileAssistant'
import { fromTaskLookup, taskAddress } from '@/domain/work'
import { showErrorAlert } from '@/services/errorAlerts'
import { recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import {
  deliverTaskReminder,
  listenForTaskTaps,
  taskNotificationPermission,
  type NotificationTarget,
} from '@/services/taskNotifications'
import type { ConversationItem } from '@/types/runtime'
import type { MobileRuntimeState } from './mobileRuntimeTypes'
import { useTaskNotificationPreference } from './useTaskNotificationPreference'

type Permission = Awaited<ReturnType<typeof taskNotificationPermission>>
interface Options {
  runtime: MobileRuntimeState
  phoneIdentity?: string
  backendIdentity?: string
  restoring: boolean
  open: (item: ConversationItem) => void
}

export function useTaskNotifications(options: Options) {
  const { runtime, phoneIdentity, backendIdentity } = options
  const [permission, setPermission] = useState<Permission>()
  const [error, setError] = useState<unknown>()
  const asking = useRef(false)
  const checking = useRef<Promise<boolean> | undefined>(undefined)
  const currentPermission = useRef<Permission>(undefined)
  const check = useCallback((ask: boolean) => {
    if (ask && asking.current) return Promise.resolve(false)
    if (!ask && checking.current) return checking.current
    asking.current = ask
    currentPermission.current = undefined
    const pending: Promise<boolean> = taskNotificationPermission(ask)
      .then(
        result => {
          if (checking.current !== pending) return false
          currentPermission.current = result
          setPermission(result)
          setError(undefined)
          return result === 'granted'
        },
        cause => {
          if (checking.current === pending) {
            setPermission(undefined)
            setError(cause)
          }
          return false
        }
      )
      .finally(() => {
        if (checking.current === pending) checking.current = undefined
        if (ask) asking.current = false
      })
    checking.current = pending
    return pending
  }, [])
  const authorize = useCallback(() => check(true), [check])
  const phone = useTaskNotificationPreference(phoneIdentity, authorize)
  const remote = useTaskNotificationPreference(backendIdentity, authorize, runtime.api)
  const enabled = Boolean(phone?.enabled || remote?.enabled)
  const current = useRef({ phone, remote, runtime })
  const foreground = useRef(0)
  useLayoutEffect(() => {
    current.current = { phone, remote, runtime }
  })

  useEffect(() => {
    if (enabled && !permission && !currentPermission.current) void check(false)
    if (!remote && !enabled && permission !== 'blocked') return
    let previous = AppState.currentState
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active' && previous !== 'active') {
        foreground.current++
        void current.current.remote?.refresh()
        if (enabled || permission === 'blocked') void check(false)
        else if (permission) {
          currentPermission.current = undefined
          setPermission(undefined)
        }
      }
      previous = state
    })
    return () => listener.remove()
  }, [check, enabled, permission, remote?.owner])

  useLayoutEffect(() => {
    let active = true
    const preference = (deviceId: string) =>
      isPhoneLocalDeviceId(deviceId) ? current.current.phone : current.current.remote
    const signals = runtime.pendingSignals
    const stopRunning = signals.subscribeRunning((_key, running, address) => {
      const receipts = preference(address.deviceId)?.owner.devices.get(address.deviceId)
      // Clearing an override can also confirm a still-running task in the list.
      receipts?.runningChanged(address.taskId, running ?? signals.isRunning(address))
    })
    const stopListed = signals.subscribeListed(deviceId => {
      const receipts = preference(deviceId)?.owner.devices.get(deviceId)
      return receipts?.observeList((taskId, kind, subtaskId) => {
        if (active && preference(deviceId)?.owner.devices.get(deviceId) === receipts)
          signals.changed({ deviceId, taskId }, 'continuation', { kind, subtaskId })
      })
    })
    const stopRevocations = runtime.subscribeRevocations(ids => {
      for (const id of ids) preference(id)?.owner.devices.delete(id)
    })
    const stop = signals.subscribe((address, event, answered, reminder, input) => {
      if (!reminder && !answered && event !== 'terminal') return
      const { deviceId, taskId } = address
      const setting = preference(deviceId)
      if (!setting) return
      const { owner } = setting
      let receipts = owner.devices.get(deviceId)
      if (reminder?.kind === 'cancelled') return receipts?.cancel(taskId, reminder.subtaskId)
      if (event === 'terminal')
        receipts?.endQuestions(taskId, input?.waiting === true, input?.subtaskId)
      if (answered) reminder = { kind: 'settled', id: answered }
      if (!reminder) return
      const idleAnswer = reminder.kind === 'settled' && !signals.isRunning(address)
      if (!receipts) {
        // An executor settlement can arrive before the corresponding question.
        if (idleAnswer || (event === 'continuation' && reminder.kind !== 'settled')) return
        receipts = new TaskReminderReceipts(key => signals.receiptChanged(deviceId, key))
        owner.devices.set(deviceId, receipts)
      }
      if (reminder.kind === 'settled')
        return receipts.answered(taskId, reminder.id, !idleAnswer, reminder.subtaskId)
      const delivery = receipts.receive(taskId, reminder)
      if (!delivery) return
      // Keep lifecycle and deduplication current even while this phone is muted.
      if (!owner.transport && !owner.state.enabled) return delivery.finish()
      const epoch = foreground.current
      let { deliveryEpoch } = owner
      const currentDelivery = () =>
        active &&
        preference(deviceId)?.owner === owner &&
        owner.devices.get(deviceId) === receipts &&
        owner.deliveryEpoch === deliveryEpoch
      const relevant = () =>
        currentDelivery() &&
        epoch === foreground.current &&
        delivery.valid() &&
        AppState.currentState === 'background' &&
        !owner.state.busy &&
        runtimeDeviceIndex(current.current.runtime.devices).onlineById.has(deviceId)
      const eligible = () =>
        relevant() && owner.state.enabled === true && currentPermission.current === 'granted'
      if (!relevant() || (currentPermission.current && currentPermission.current !== 'granted'))
        return delivery.finish()
      const deliver = async () => {
        if (owner.transport) {
          const result = await setting.refresh()
          if (!result) return
          // A queued check can follow an older opt-out. Use this batch's grant.
          deliveryEpoch = result.deliveryEpoch
          // Only a failed read leaves an unsent question eligible for a later replay.
          if (result.status === 'failed' && currentDelivery()) return delivery.failed?.()
          if (result.status !== 'enabled' || !relevant()) return
        }
        if (!currentPermission.current) await check(false)
        if (eligible())
          await deliverTaskReminder(
            { scope: owner.scope, deviceId, taskId },
            delivery.kind,
            eligible
          )
      }
      void deliver()
        .catch(cause => {
          recordMobileDiagnosticFailure('[TaskNotifications] Delivery failed', cause)
          if (currentDelivery()) {
            delivery.failed?.()
            setting.reportDeliveryFailure(cause)
          }
        })
        .finally(delivery.finish)
    })
    return () => {
      active = false
      stopListed()
      stopRevocations()
      stopRunning()
      stop()
    }
  }, [runtime.pendingSignals, runtime.subscribeRevocations, check])

  const navigation = useTaskTap(options, phone?.owner.scope, remote?.owner.scope)
  return {
    onReady: navigation.onReady,
    onNavigate: navigation.onNavigate,
    settings: {
      phone,
      remote,
      error: navigation.error ?? error,
      permission,
      enabled,
      retry: navigation.error ? navigation.retry : () => void check(false),
      allow: () => {
        if (permission === 'blocked')
          void Linking.openSettings().catch(cause =>
            showErrorAlert(cause, { title: '无法打开系统设置' })
          )
        else void authorize()
      },
    },
  }
}

export type TaskNotificationSettings = ReturnType<typeof useTaskNotifications>['settings']

function useTaskTap({ runtime, open, restoring }: Options, phone?: string, remote?: string) {
  const ready = useRef(false)
  const intent = useRef<NotificationTarget | undefined>(undefined)
  const [tap, setTap] = useState<NotificationTarget>()
  const [error, setError] = useState<unknown>()
  const [attempt, setAttempt] = useState(0)
  const onOpen = useRef(open)
  useLayoutEffect(() => {
    onOpen.current = open
  })
  const clear = useCallback(() => {
    if (!intent.current) return
    intent.current = undefined
    setTap(undefined)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void listenForTaskTaps(controller.signal, target => {
      intent.current = target
      if (ready.current) setTap(target)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause)
    })
    return () => controller.abort()
  }, [attempt])

  const local = tap && isPhoneLocalDeviceId(tap.deviceId)
  const scope = local ? phone : remote
  const device = tap && runtimeDeviceIndex(runtime.devices).onlineById.get(tap.deviceId)
  const deviceName = device?.name
  const { api, subscribeRevocations } = runtime
  const waitingForAuth = !local && restoring
  useLayoutEffect(() => {
    if (!tap || waitingForAuth) return
    if ((scope && tap.scope !== scope) || (!scope && !local)) {
      clear()
      return
    }
    if (!scope || deviceName === undefined) {
      // A cold tap can precede both profile restoration and device discovery.
      const timer = setTimeout(() => {
        if (tap !== intent.current) return
        clear()
        showErrorAlert(new Error('设备当前不可用'), { title: '无法打开原会话' })
      }, 15000)
      return () => clearTimeout(timer)
    }
    const { deviceId, taskId } = tap
    const controller = new AbortController()
    const active = () => intent.current === tap && !controller.signal.aborted
    const stop = subscribeRevocations(ids => {
      if (active() && ids.has(deviceId)) {
        controller.abort()
        clear()
      }
    })
    // Rebuild the address from the authorized executor. A tap never supplies a path or a grant.
    void api
      .collaborationTask(deviceId, taskId, controller.signal)
      .then(task => {
        if (!active()) return
        if (
          !task ||
          task.taskId !== taskId ||
          task.status === 'archived' ||
          !task.runtime ||
          !task.workspacePath
        )
          throw new Error('原会话已不可用')
        const address = taskAddress({ deviceId, workspacePath: task.workspacePath }, task)
        onOpen.current(
          fromTaskLookup(assistantConversationItem(address, task.title, deviceName), task)
        )
      })
      .catch(cause => {
        if (active()) showErrorAlert(cause, { title: '无法打开原会话' })
      })
      .finally(() => {
        if (active()) clear()
      })
    return () => {
      controller.abort()
      stop()
    }
  }, [tap, waitingForAuth, local, scope, deviceName, api, subscribeRevocations, clear])

  return {
    error,
    retry: () => {
      setError(undefined)
      setAttempt(value => value + 1)
    },
    onReady: () => {
      ready.current = true
      if (intent.current) setTap(intent.current)
    },
    onNavigate: clear,
  }
}
