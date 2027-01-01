import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppState, Linking } from 'react-native'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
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
  const checking = useRef(0)
  const check = useCallback(async (ask: boolean) => {
    if (asking.current) return false
    asking.current = ask
    const id = ++checking.current
    try {
      const result = await taskNotificationPermission(ask)
      if (id !== checking.current) return false
      setPermission(result)
      setError(undefined)
      return result === 'granted'
    } catch (cause) {
      if (id === checking.current) {
        setPermission(undefined)
        setError(cause)
      }
      return false
    } finally {
      if (ask) asking.current = false
    }
  }, [])
  const authorize = useCallback(() => check(true), [check])
  const phone = useTaskNotificationPreference(phoneIdentity, authorize)
  const remote = useTaskNotificationPreference(backendIdentity, authorize, runtime.api)
  const enabled = Boolean(phone?.enabled || remote?.enabled)
  const current = useRef({ phone, remote, runtime, permission })
  useLayoutEffect(() => {
    current.current = { phone, remote, runtime, permission }
  })

  useEffect(() => {
    if (enabled && !permission) void check(false)
    if (!enabled && !permission) return
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') void check(false)
    })
    return () => listener.remove()
  }, [check, enabled, permission])

  useLayoutEffect(() => {
    let active = true
    const preference = (deviceId: string) =>
      isPhoneLocalDeviceId(deviceId) ? current.current.phone : current.current.remote
    const stop = runtime.pendingSignals.subscribe((address, event, answered, reminder) => {
      if (!reminder && !answered && event !== 'terminal') return
      const { deviceId, taskId } = address
      const owner = preference(deviceId)?.owner
      if (!owner) return
      // Keep receipts only for live turns. An answer may precede the matching block.
      const key = runtimeTaskKey(address)
      if (event === 'terminal') owner.questions.delete(key)
      let receipt: { answered: boolean } | undefined
      if (answered || reminder?.kind === 'question') {
        const questions = owner.questions.get(key) ?? new Map<string, { answered: boolean }>()
        owner.questions.set(key, questions)
        if (answered) {
          const entry = questions.get(answered)
          if (entry) entry.answered = true
          else questions.set(answered, { answered: true })
          return
        }
        if (reminder?.kind !== 'question' || questions.has(reminder.id)) return
        receipt = { answered: false }
        questions.set(reminder.id, receipt)
      }
      if (!reminder) return
      const eligible = () => {
        const setting = preference(deviceId)
        return (
          active &&
          !receipt?.answered &&
          AppState.currentState === 'background' &&
          setting?.owner === owner &&
          setting.enabled === true &&
          !setting.busy &&
          current.current.permission === 'granted' &&
          runtimeDeviceIndex(current.current.runtime.devices).onlineById.has(deviceId)
        )
      }
      if (!eligible()) return
      void deliverTaskReminder(
        { scope: owner.scope, deviceId, taskId },
        reminder.kind,
        eligible
      ).catch(cause => {
        if (
          reminder.kind === 'question' &&
          !receipt?.answered &&
          owner.questions.get(key)?.get(reminder.id) === receipt
        )
          owner.questions.get(key)?.delete(reminder.id)
        recordMobileDiagnosticFailure('[TaskNotifications] Delivery failed', cause)
        if (active && preference(deviceId)?.owner === owner) setError(cause)
      })
    })
    return () => {
      active = false
      stop()
    }
  }, [runtime.pendingSignals])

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
