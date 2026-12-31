import { createQuestionReceipts } from './questionReceipts'
import { dequal } from 'dequal'
import {
  createQuestionIssueIndex,
  EMPTY_ISSUE_KEYS,
  issueKey,
  type ProjectIssueKeys,
} from './projectIssueMembership'
import { createRuntimeInteractionSettlements } from './runtimeInteractionSettlements'
import { createNativeInteractionReplies } from './nativeInteractionReplies'
import { selectPendingRuntimeInteractions } from './runtimeInteractionsProjection'
import { createRuntimeInteractionInboxState } from './runtimeInteractionInboxState'
import type { TFunction } from 'i18next'
import { requestUserInputResponseAttachments } from '@wegent/chat-core/runtime-user-input'
import { isMainWindowFocused, subscribeMainWindowFocus } from '@/desktop/windowFocus'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import type { TaskSource } from './NotificationTaskSourceContext'
import {
  isResolvedIssueQuestion,
  issueQuestionIdentity,
  issueQuestionHandoff,
  hasRecordedIssueResolution,
} from './issueHumanInteractions'
import { createIssueQuestionEnricher } from './enrichIssueQuestions'
import {
  interactionReplyTarget,
  commandApprovalKey,
  interactionId,
  interactionSource,
  canReplyToInteraction,
  interactionAllowsNativeReply,
  readRuntimeInteractions,
  type RuntimeInteraction,
} from './runtimeInteractions'
import {
  INTERACTIONS_PATH,
  type InteractionHistory,
  type RuntimeInteractionsValue,
} from './RuntimeInteractionsContext'
import { openRuntimeInteractionsTab } from './runtimeInteractionsNavigation'
import { createStandInRecordStore } from './standInNotificationStorage'
import { readActiveNotificationPreferences } from './notificationPreferences'
import { sendSystemNotification } from '@/features/workbench/runtimeTaskSystemNotifications'
import { isPersonalStandInTask } from '@/features/workbench/runtimeTaskNotificationContent'
import { weworkInteractionScheme } from './scheme'
import { createInteractionDelivery } from './interactionDelivery'
import { readInteractionTaskInventory, sameDiscoveryItems } from './interactionTaskInventory'
import { logInteractionLoadFailure } from './interactionDiagnostics'
import {
  archiveClosedQuestions,
  interactionHistoryEntry,
  persistInteractionArchive,
} from './interactionArchive'
import type { useInteractionDrafts } from './useInteractionDrafts'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { isRuntimeConversationArchived } from '@/features/workbench/runtimeConversationCacheStore'
import {
  readInteractionHistory,
  readInteractionDismissal,
  saveInteractionState,
  pendingInteractionCache,
} from './interactionStorage'

type InteractionSnapshot = Omit<
  RuntimeInteractionsValue,
  'drafts' | 'replyDrafts' | 'setDraft' | 'discardDraft'
>
interface InteractionSourceOptions {
  source: TaskSource | null
  tabs: WorkspaceTabsContextValue
  t: TFunction
  setDraft: RuntimeInteractionsValue['setDraft']
  retainDraft: ReturnType<typeof useInteractionDrafts>['retainDraft']
  retainedReply: ReturnType<typeof useInteractionDrafts>['retainedReply']
}

// Keep reply authority and workspace metadata without retaining sibling tasks across refreshes.
function requestData(item: RuntimeInteraction): RuntimeInteraction {
  const { task } = item
  if (!task.workspace.tasks.length) return item
  return { ...item, task: { ...task, workspace: { ...task.workspace, tasks: [] } } }
}

const sameRequests = (previous: RuntimeInteraction[] | undefined, next: RuntimeInteraction[]) =>
  previous?.length === next.length &&
  next.every((item, index) => dequal(requestData(item), requestData(previous[index])))

/** One account owns discovery, acceptance locks, cached questions and notification delivery. */
export function createRuntimeInteractionsSource(
  accountKey: string,
  cached: RuntimeInteraction[],
  initialOptions: InteractionSourceOptions
) {
  let context = initialOptions
  const inbox = createRuntimeInteractionInboxState(context.source?.services)
  let inboxSnapshot = inbox.getSnapshot()
  let issueDiscovery = { ...inboxSnapshot, refresh: inbox.refresh, discover: inbox.discover }
  let stopInbox: (() => void) | undefined
  const cacheKey = `wework.interactions:${accountKey}:pending`
  const acceptancePrefix = `wework.interactions:${accountKey}:accepted:`
  const receipts = createQuestionReceipts(acceptancePrefix)
  const historyKey = `wework.interactions:${accountKey}:history`
  let loaded: Record<string, RuntimeInteraction[]> = {}
  for (const item of cached) (loaded[item.task.key] ??= []).push(item)
  let inventory: RuntimeTaskReminderItem[] = cached.map(item => item.task)
  let errors: Record<string, string> = {}
  let busy = new Set<string>()
  const inFlight = new Set<string>()
  const deliver = createInteractionDelivery()
  const successfulReads = new Map<string, { signature: string; readAt: number }>()
  let successfulReadApi = context.source?.services?.runtimeWorkApi
  let fetching: Promise<void> | undefined
  let readEpoch = 0
  let refreshQueued = false
  let inventoryDiscovered = false
  let reportedOfflineDevices = new Set<string>()
  let loading = false
  let replyNotice: string | null = null
  let history = readInteractionHistory(historyKey)
  let submitted = new Set(history.filter(item => !item.resolvedIssueQuestion).map(item => item.id))
  const delivered = createStandInRecordStore(`wework.interactions:${accountKey}:delivered`)
  let noticeIds: string[] = []
  let focused = isMainWindowFocused()
  let preferences = readActiveNotificationPreferences()
  const views = new Map<string, string>()
  const listeners = new Set<() => void>()
  const active = () => listeners.size > 0
  const setLoaded = (key: string, requests: RuntimeInteraction[]) => {
    const next = requests.map(requestData)
    if (dequal(loaded[key], next)) return
    loaded = { ...loaded, [key]: next }
    publish()
  }
  const setErrors = (update: (value: typeof errors) => typeof errors) => {
    const next = update(errors)
    if (dequal(errors, next)) return
    errors = next
    publish()
  }
  const setBusy = (value: Set<string>) => {
    busy = value
    publish()
  }
  const setLoading = (value: boolean) => {
    loading = value
    publish()
  }
  const setReplyNotice = (value: string | null) => {
    replyNotice = value
    publish()
  }
  const setNoticeIds = (update: (value: string[]) => string[]) => {
    const next = update(noticeIds)
    if (next === noticeIds) return
    noticeIds = next
    publish()
  }
  const setFocused = (next: boolean) => {
    if (next === focused) return
    focused = next
    publish()
  }
  const setPreferences = (next: typeof preferences) => {
    if (next === preferences) return
    preferences = next
    publish()
  }
  const registerView = (owner: string, id: string | null) => {
    if (id) views.set(owner, id)
    else views.delete(owner)
  }
  const archive = async (
    item: RuntimeInteraction | InteractionHistory,
    answeredAt = 'task' in item ? item.createdAt : item.answeredAt,
    resolvedIssueQuestion?: InteractionHistory['resolvedIssueQuestion']
  ) => {
    await persistInteractionArchive(
      historyKey,
      {
        ...('task' in item ? interactionHistoryEntry(item, answeredAt) : { ...item, answeredAt }),
        ...(resolvedIssueQuestion ? { resolvedIssueQuestion } : {}),
      },
      next => {
        if (!active()) return
        if (resolvedIssueQuestion && submitted.has(item.id)) {
          submitted = new Set(submitted)
          submitted.delete(item.id)
        } else if (dequal(history, next)) return
        history = next
        publish()
      }
    )
  }

  const archiveResolved = (item: RuntimeInteraction) => {
    const questionIdentity = issueQuestionIdentity(item)
    return questionIdentity
      ? archive(item, Date.now(), { questionIdentity, nativeInteractionId: item.id }).catch(cause =>
          logInteractionLoadFailure('archive', cause, item.task.address)
        )
      : Promise.resolve()
  }

  const refresh = (force = true) => {
    if (fetching && (!force || refreshQueued)) return fetching
    const epoch = readEpoch
    const start = () => {
      if (epoch !== readEpoch) return Promise.resolve()
      refreshQueued = false
      return read(force, epoch).finally(() => {
        if (epoch !== readEpoch || refreshQueued) return
        fetching = undefined
        if (loading) setLoading(false)
      })
    }
    // Queue one explicit refresh behind a read or the parent subscription in this React commit.
    refreshQueued = Boolean(fetching) || (force && !active())
    fetching = refreshQueued ? Promise.resolve(fetching).then(start, start) : start()
    if (force && !loading) setLoading(true)
    return fetching
  }
  const read = async (force: boolean, epoch: number) => {
    if (!active()) return
    const current = context.source
    const api = current?.services?.runtimeWorkApi
    const attached = () =>
      active() && epoch === readEpoch && context.source?.services?.runtimeWorkApi === api
    if (!api) {
      if (force) {
        await issueDiscovery.refresh()
        if (attached()) await Promise.all(issueDiscovery.resolved.map(archiveResolved))
      } else await issueDiscovery.discover()
      return
    }
    if (successfulReadApi !== api) {
      successfulReads.clear()
      successfulReadApi = api
      inventoryDiscovered = false
    }
    if (!inventoryDiscovered && !loading) setLoading(true)
    let stage = 'inventory'
    const diagnosticTimer =
      import.meta.env.VITE_WEWORK_E2E === 'true'
        ? window.setTimeout(() => {
            void navigator.locks
              .query()
              .then(locks =>
                console.info(
                  '[interaction-refresh-stalled]',
                  JSON.stringify({ window: getDesktopWindowLabel(), stage, locks })
                )
              )
          }, 5000)
        : undefined
    try {
      if (force) await Promise.all(issueDiscovery.resolved.map(archiveResolved))
      if (!attached()) return
      const discovered = await readInteractionTaskInventory(current)
      if (!attached()) return
      inventoryDiscovered = true
      if (force) await issueDiscovery.refresh()
      else await issueDiscovery.discover(discovered.localIssueQuestionsPending)
      if (!attached()) return
      const retained = inventory.filter(
        item => !discovered.refreshedDevices.has(item.address.deviceId)
      )
      const archivedKeys = new Set(
        current.items
          .filter(
            item => item.task.status === 'archived' || isRuntimeConversationArchived(item.address)
          )
          .map(item => item.key)
      )
      const currentItems = current.items.filter(item => !archivedKeys.has(item.key))
      // Recheck expiration and cross-window markers once even when every transcript is identical.
      inventory = [
        ...new Map([...retained, ...discovered.items].map(item => [item.key, item])).values(),
      ].filter(
        item =>
          item.task.status !== 'archived' &&
          !archivedKeys.has(item.key) &&
          !isRuntimeConversationArchived(item.address)
      )
      publish()
      const failedInventoryDevices = [...discovered.failedDevices].filter(
        deviceId =>
          discovered.failedRequests.has(deviceId) ||
          inventory.some(item => item.address.deviceId === deviceId) ||
          currentItems.some(
            item => item.address.deviceId === deviceId && item.task.interactionStatus
          ) ||
          deviceId === ''
      )
      const offlineDevices = new Set(
        failedInventoryDevices.filter(deviceId =>
          current.devices?.some(
            device => device.device_id === deviceId && device.status === 'offline'
          )
        )
      )
      for (const deviceId of offlineDevices) {
        if (!reportedOfflineDevices.has(deviceId))
          logInteractionLoadFailure('inventory', 'Device is marked offline', { deviceId })
      }
      reportedOfflineDevices = offlineDevices
      // Current sources own membership; cached questions must not resurrect archived tasks.
      const candidates = new Map([...currentItems, ...inventory].map(item => [item.key, item]))
      const removedErrorKeys = new Set<string>()
      for (const [key, requests] of Object.entries(loaded)) {
        if (candidates.has(key)) continue
        removedErrorKeys.add(key)
        for (const request of requests) removedErrorKeys.add(request.id)
        successfulReads.delete(key)
      }
      if (removedErrorKeys.size) {
        loaded = Object.fromEntries(Object.entries(loaded).filter(([key]) => candidates.has(key)))
        publish()
      }
      setErrors(value => {
        const next = Object.fromEntries(
          Object.entries(value).filter(
            ([key]) => !key.startsWith('inventory:') && !removedErrorKeys.has(key)
          )
        )
        for (const deviceId of failedInventoryDevices) {
          next[`inventory:${deviceId}`] = context.t('interactions.load_failed')
        }
        return next
      })
      // Discovery owns persisted pending state; live sources supply turn identity.
      for (const item of currentItems) {
        const candidate = candidates.get(item.key)
        if (!candidate) continue
        if (item.lifecycle) candidates.set(item.key, { ...candidate, lifecycle: item.lifecycle })
      }
      const items = [...candidates.values()].filter(
        item =>
          (item.lifecycle?.interactionStatus ?? item.task.interactionStatus) ||
          loaded[item.key]?.some(request => !request.answered)
      )
      // Limit concurrent history reads without blocking unrelated tasks on one failure.
      const issueQuestions = createIssueQuestionEnricher(
        current.services,
        current.userId,
        () => issueDiscovery.items
      )
      let index = 0
      await Promise.all(
        Array.from({ length: Math.min(4, items.length) }, async () => {
          while (index < items.length && attached()) {
            const item = items[index++]
            if (
              discovered.failedDevices.has(item.address.deviceId) ||
              discovered.failedDevices.has('') ||
              (loaded[item.key]?.some(request => request.cached) &&
                !discovered.refreshedDevices.has(item.address.deviceId))
            ) {
              successfulReads.delete(item.key)
              continue
            }
            const readSignature = JSON.stringify([
              item.task.updatedAt,
              item.lifecycle?.interactionStatus,
              item.task.interactionStatus,
              item.lifecycle?.turn.id,
              item.lifecycle?.turn.latestId,
              item.lifecycle?.turn.phase,
            ])
            const previousRead = successfulReads.get(item.key)
            // Summary timestamps are not transcript revisions; bound background cache freshness.
            if (
              !force &&
              item.task.updatedAt &&
              previousRead?.signature === readSignature &&
              Date.now() - previousRead.readAt < 30_000
            )
              continue
            let operation: 'transcript' | 'archive' = 'transcript'
            try {
              stage = `transcript:${item.address.taskId}`
              const requests = await issueQuestions.enrichAll(
                await readRuntimeInteractions(item, api, current)
              )
              if (!attached()) return
              successfulReads.set(item.key, { signature: readSignature, readAt: Date.now() })
              setLoaded(item.key, requests)
              if (Object.hasOwn(errors, item.key)) {
                errors = { ...errors }
                delete errors[item.key]
                publish()
              }
              operation = 'archive'
              if (requests.some(request => request.issueClosure))
                await archiveClosedQuestions(requests, {
                  historyKey,
                  acceptancePrefix,
                  isHandled,
                  retainDraft: context.retainDraft,
                  commit: (next, ids) => {
                    if (!attached()) return
                    history = next
                    markHandled(ids)
                  },
                })
              for (const answered of requests.filter(
                request => request.answered && !request.issueClosure
              )) {
                stage = `archive:${answered.requestKey}`
                await context.retainDraft(interactionHistoryEntry(answered, answered.createdAt))
                await archive(answered)
                receipts.receive(answered.id)
                if (!readInteractionDismissal(acceptancePrefix + answered.id))
                  localStorage.removeItem(acceptancePrefix + answered.id)
              }
            } catch (error) {
              if (!attached()) return
              successfulReads.delete(item.key)
              logInteractionLoadFailure(operation, error, {
                deviceId: item.address.deviceId,
                taskId: item.address.taskId,
              })
              setErrors(value => ({ ...value, [item.key]: context.t('interactions.load_failed') }))
              if (
                !loaded[item.key]?.length &&
                (item.lifecycle?.interactionStatus ?? item.task.interactionStatus)
              ) {
                setLoaded(item.key, [
                  {
                    id: interactionId(item, 'unavailable'),
                    requestKey: 'unavailable',
                    task: item,
                    payload: { kind: 'request_user_input' },
                    question: context.t('interactions.needs_reply'),
                    createdAt: new Date(item.task.updatedAt ?? 0).getTime() || 0,
                    answered: false,
                  },
                ])
              }
            }
          }
        })
      )
    } finally {
      window.clearTimeout(diagnosticTimer)
    }
  }

  const isDismissed = (id: string, questionIdentity?: string | null, handoff?: string) =>
    history.some(
      entry =>
        entry.dismissed &&
        (questionIdentity
          ? entry.dismissedQuestionIdentity === questionIdentity &&
            (handoff === undefined || (entry.dismissedHandoff ?? 'initial') === handoff)
          : entry.id === id)
    ) ||
    readInteractionDismissal(
      acceptancePrefix +
        (questionIdentity
          ? `issue:${handoff === undefined ? questionIdentity : JSON.stringify([questionIdentity, handoff])}`
          : id)
    )

  const markHandled = (handled: string | Set<string>) => {
    const ids = typeof handled === 'string' ? new Set([handled]) : handled
    submitted = new Set(submitted)
    let nextErrors = errors
    for (const id of ids) {
      submitted.add(id)
      if (errors[id]) {
        if (nextErrors === errors) nextErrors = { ...errors }
        delete nextErrors[id]
      }
    }
    errors = nextErrors
    noticeIds = noticeIds.filter(value => !ids.has(value))
    publish()
  }

  const settle = async (item: RuntimeInteraction) => {
    if (item.issueClosure && isHandled(item.id)) return
    const at = item.issueClosure?.at ?? Date.now()
    await context.retainDraft(interactionHistoryEntry(item, at))
    await archive(item, at)
    receipts.accept(item.id)
    // A task answer settles the question, not another sender's unsent text.
    if (active()) markHandled(item.id)
  }

  const settleFromConversation = (item: RuntimeInteraction) =>
    navigator.locks.request(historyKey + ':' + item.id, () => settle(item))

  const dismiss = async (item: RuntimeInteraction | InteractionHistory) => {
    if (!active()) return
    if (inFlight.has(item.id)) return
    inFlight.add(item.id)
    setBusy(new Set(inFlight))
    try {
      await navigator.locks.request(historyKey + ':' + item.id, async () => {
        const handledAt = Date.now()
        const keepDraft = 'task' in item && interactionSource(item) === 'stand_in'
        if (keepDraft) await context.retainDraft(interactionHistoryEntry(item, handledAt))
        const questionIdentity =
          'task' in item ? issueQuestionIdentity(item) : item.dismissedQuestionIdentity
        const handoff =
          'task' in item
            ? (issueQuestionHandoff(
                issueDiscovery.items.find(
                  candidate =>
                    questionIdentity && issueQuestionIdentity(candidate) === questionIdentity
                ) ?? item
              ) ?? 'initial')
            : (item.dismissedHandoff ?? 'initial')
        await archive(
          {
            ...('task' in item ? interactionHistoryEntry(item, handledAt) : item),
            dismissed: true,
            ...(questionIdentity
              ? { dismissedQuestionIdentity: questionIdentity, dismissedHandoff: handoff }
              : {}),
          },
          handledAt
        )
        saveInteractionState(acceptancePrefix + item.id, 'dismissed')
        if (questionIdentity) {
          saveInteractionState(acceptancePrefix + `issue:${questionIdentity}`, 'dismissed')
          saveInteractionState(
            acceptancePrefix + `issue:${JSON.stringify([questionIdentity, handoff])}`,
            'dismissed'
          )
        }
        if (!active()) return
        markHandled(item.id)
        if (!keepDraft) context.setDraft(item.id, '')
      })
    } finally {
      inFlight.delete(item.id)
      if (active()) setBusy(new Set(inFlight))
    }
  }

  const respond: RuntimeInteractionsValue['respond'] = async (item, answer, options) => {
    const source = context.source
    if (!active() || !source?.services) return false
    const api = source.services.runtimeWorkApi
    if (
      (!api && !item.sharedRequest) ||
      (!answer.trim() &&
        (!options?.response || !requestUserInputResponseAttachments(options.response).length)) ||
      !canReplyToInteraction(item) ||
      inFlight.has(item.id)
    )
      return false
    inFlight.add(item.id)
    setBusy(new Set(inFlight))
    const confirmedResolved = () =>
      isResolvedIssueQuestion(item, issueDiscovery.resolved) ||
      isResolvedIssueQuestion(item, issueDiscovery.transferred) ||
      hasRecordedIssueResolution(item, readInteractionHistory(historyKey))
    try {
      if (confirmedResolved()) {
        await context.retainDraft(interactionHistoryEntry(item, Date.now())).catch(console.error)
        return false
      }
      const delivery = {
        item,
        answer,
        options,
        source,
        t: context.t,
        inbox: () => issueDiscovery.items,
        active: () => {
          if (!active() || context.source?.services?.runtimeWorkApi !== api) return false
          if (interactionReplyTarget(item) !== 'owner') return true
          const pending = pendingById.get(item.id)
          return Boolean(
            context.source?.services === source.services &&
            context.source?.userId === source.userId &&
            pending &&
            interactionReplyTarget(pending) === 'owner'
          )
        },
      }
      if (item.sharedRequest) {
        if ((await deliver(delivery)) !== 'sent') return false
        await issueDiscovery.refresh()
        void refresh()
        context.setDraft(item.id, '')
        return true
      }
      if (!api) return false
      return await navigator.locks.request(historyKey + ':' + item.id, async () => {
        if (!delivery.active()) return false
        if (confirmedResolved()) {
          await context.retainDraft(interactionHistoryEntry(item, Date.now())).catch(console.error)
          return false
        }
        // The request lock and persisted acceptance are shared by every workbench window.
        if (
          submitted.has(item.id) ||
          localStorage.getItem(acceptancePrefix + item.id) !== null ||
          readInteractionHistory(historyKey).some(
            row => !row.resolvedIssueQuestion && row.id === item.id
          )
        ) {
          submitted = new Set(submitted).add(item.id)
          publish()
          await context.retainDraft(interactionHistoryEntry(item, Date.now())).catch(console.error)
          return false
        }
        const result = await deliver(delivery)
        if (result !== 'sent') {
          if (result !== 'inactive') await settle(result.settled)
          return false
        }
        receipts.accept(item.id)
        // Delivery is already accepted. Archive failure must never reclassify it as unsent.
        await archive(item, Date.now()).catch(error =>
          logInteractionLoadFailure('archive', error, item.task.address)
        )
        if (!active()) return true
        markHandled(item.id)
        context.setDraft(item.id, '')
        setReplyNotice(context.t('interactions.reply_success'))
        // Refresh failure must never turn an accepted answer into a failed send.
        void context.source?.refresh?.().catch(console.error)
        void refresh()
        return true
      })
    } catch (error) {
      console.error(
        '[Wework] Could not send interaction reply',
        JSON.stringify({
          interactionId: item.id,
          error: error instanceof Error ? error.message : String(error),
        })
      )
      if (active())
        setErrors(current => ({
          ...current,
          [item.id]:
            error instanceof Error && error.message === context.t('interactions.expired')
              ? context.t('interactions.expired')
              : context.t('interactions.failed'),
        }))
      return false
    } finally {
      inFlight.delete(item.id)
      if (active()) setBusy(new Set(inFlight))
    }
  }

  const open = (id?: string) => {
    const contentRoute = `${INTERACTIONS_PATH}${id ? `?${new URLSearchParams({ interaction: id })}` : ''}`
    openRuntimeInteractionsTab(context.tabs, context.t('interactions.title'), contentRoute)
  }

  const isHandled = (id: string) =>
    submitted.has(id) || localStorage.getItem(acceptancePrefix + id) !== null
  const isBusy = (id: string) => inFlight.has(id)
  const dismissNotice = () => setNoticeIds(current => current.filter(id => id !== notice?.id))

  const computePending = (onPending: (item: RuntimeInteraction) => void) =>
    selectPendingRuntimeInteractions({
      source: context.source,
      inventory,
      loaded,
      errors,
      submitted,
      history,
      issueInteractions: issueDiscovery,
      acceptancePrefix,
      isDismissed,
      onPending,
    })
  const deliverNotices = () => {
    if (isElectronRuntime() && getDesktopWindowLabel() !== 'main') return
    const records = delivered.getSnapshot()
    const next = { ...records }
    let changed = false
    for (const item of pending) {
      if (records[item.id]) continue
      const alreadyViewed = focused && [...views.values()].includes(item.id)
      const category = isPersonalStandInTask(item.task)
        ? 'stand_in'
        : interactionSource(item) === 'task'
          ? 'tasks'
          : 'collaboration'
      // An inactive window with system notifications disabled has delivered nothing.
      // Keep the request eligible for its in-app reminder when the user returns.
      const systemAvailable = isElectronRuntime() && preferences[category].system
      if (!alreadyViewed && !(focused ? preferences[category].in_app : systemAvailable)) continue
      next[item.id] = { version: 'delivered', savedAt: Date.now() }
      changed = true
      if (alreadyViewed) continue
      if (!focused && systemAvailable) {
        void sendSystemNotification({
          title: item.task.task.title,
          body: item.question,
          url: weworkInteractionScheme(item.task.address, item.requestKey),
          ...(canReplyToInteraction(item) && interactionAllowsNativeReply(item.payload)
            ? {
                reply: {
                  interactionId: item.id,
                  accountKey,
                  placeholder: context.t('interactions.reply_placeholder'),
                },
              }
            : {}),
        })
      } else if (focused && preferences[category].in_app)
        setNoticeIds(current => (current.includes(item.id) ? current : [...current, item.id]))
    }
    if (changed) delivered.write(next)
  }
  const logFocusState = () => {
    if (import.meta.env.VITE_WEWORK_E2E === 'true')
      console.info(
        '[interaction-focus-state]',
        JSON.stringify({ focused, pendingIds: pending.map(item => item.id), noticeIds })
      )
  }
  const handleStorage = (event: StorageEvent) => {
    if (!active()) return
    if (event.key?.startsWith(acceptancePrefix) && event.newValue !== null) {
      const id = event.key.slice(acceptancePrefix.length)
      if (event.newValue === 'true') receipts.receive(id)
      if (submitted.has(id)) return
      submitted = new Set(submitted).add(id)
      publish()
      return
    }
    if (event.key !== historyKey) return
    const next = readInteractionHistory(historyKey)
    history = next
    const qualified = new Set(next.filter(item => item.resolvedIssueQuestion).map(item => item.id))
    submitted = new Set([
      ...[...submitted].filter(id => !qualified.has(id)),
      ...next.filter(item => !item.resolvedIssueQuestion).map(item => item.id),
    ])
    publish()
  }

  const collectQuestionIssues = createQuestionIssueIndex()
  let questionIssues = EMPTY_ISSUE_KEYS
  let pending: RuntimeInteraction[] = []
  let pendingById = new Map<string, RuntimeInteraction>()
  let pendingCommandApprovals = new Map<string, RuntimeInteraction>()
  const findCommandApproval: NonNullable<RuntimeInteractionsValue['pendingCommandApproval']> = (
    address,
    project
  ) =>
    pendingCommandApprovals.get(commandApprovalKey(address, project)) ??
    pendingCommandApprovals.get(commandApprovalKey(address))
  const commandApprovalsChanged = (approvals: ReadonlyMap<string, RuntimeInteraction>) => {
    for (const [key, item] of approvals) {
      if (pendingCommandApprovals.get(key) !== item) return true
    }
    return false
  }
  let pendingCommandApproval = findCommandApproval
  let pendingInputs: unknown[] = []
  let persistedPending: RuntimeInteraction[] | undefined
  let nativeItems: RuntimeInteraction[] = []
  let nativeInputs: unknown[] = []
  let notice: RuntimeInteraction | null = null
  let value: InteractionSnapshot | undefined
  let valueInputs: unknown[] = []
  let notificationInputs: unknown[] = []
  let debugInputs: unknown[] = []
  let notificationTimer: ReturnType<typeof setTimeout> | undefined
  let discoveryTimer: ReturnType<typeof setInterval> | undefined
  let stopFocus: (() => void) | undefined
  let lastDiscoveryItems: TaskSource['items'] | undefined
  let lastApi: typeof successfulReadApi
  let lastResolved: RuntimeInteraction[] | undefined
  let lastTranslation: InteractionSourceOptions['t'] | undefined
  let lastRetainDraft: InteractionSourceOptions['retainDraft'] | undefined
  const changed = (previous: unknown[], next: unknown[]) =>
    previous.length !== next.length || next.some((item, index) => item !== previous[index])
  function buildSnapshot(): RuntimeInteractionSourceSnapshot {
    if (inboxSnapshot !== inbox.getSnapshot()) {
      inboxSnapshot = inbox.getSnapshot()
      issueDiscovery = { ...inboxSnapshot, refresh: inbox.refresh, discover: inbox.discover }
    }
    const nextPendingInputs = [
      errors,
      inventory,
      loaded,
      context.source?.items,
      submitted,
      issueDiscovery.items,
      issueDiscovery.resolved,
      issueDiscovery.transferred,
      history,
    ]
    if (changed(pendingInputs, nextPendingInputs)) {
      pendingInputs = nextPendingInputs
      const questionIndex = collectQuestionIssues()
      const approvals = new Map<string, RuntimeInteraction>()
      const byId = new Map<string, RuntimeInteraction>()
      const next = computePending(item => {
        byId.set(item.id, item)
        const project = item.project
        if (project) questionIndex.add(issueKey(project.store, project.projectId, project.issueId))
        if (
          item.answered ||
          item.cached ||
          item.replyUnavailable ||
          item.task.workspace?.available === false ||
          (item.payload.interactionKind ?? item.payload.interaction_kind) !== 'approval' ||
          (item.payload.approvalKind ?? item.payload.approval_kind) !== 'command' ||
          !item.payload.command
        )
          return
        const key = commandApprovalKey(item.task.address, item.project)
        const first = approvals.get(key)
        if (!first || item.createdAt > first.createdAt) approvals.set(key, item)
      })
      questionIssues = questionIndex.finish()
      if (!sameRequests(pending, next)) {
        pending = next
        pendingById = byId
        if (approvals.size !== pendingCommandApprovals.size || commandApprovalsChanged(approvals)) {
          pendingCommandApprovals = approvals
          pendingCommandApproval = (address, project) => findCommandApproval(address, project)
        }
      }
    }
    const nextNativeInputs = [loaded, issueDiscovery.items]
    if (changed(nativeInputs, nextNativeInputs)) {
      nativeInputs = nextNativeInputs
      nativeItems = [...Object.values(loaded).flat(), ...issueDiscovery.items]
    }
    notice = noticeIds.map(id => pendingById.get(id)).find(Boolean) ?? null
    const nextValueInputs = [pending, history, errors, issueDiscovery.errors, busy, loading, notice]
    if (!value || changed(valueInputs, nextValueInputs)) {
      valueInputs = nextValueInputs
      value = {
        pending,
        pendingCommandApproval,
        history,
        errors: { ...errors, ...issueDiscovery.errors },
        busy,
        loading,
        respond,
        dismiss,
        isDismissed,
        refresh,
        open,
        notice,
        dismissNotice,
        registerView,
      }
    }
    return { value, replyNotice, nativeItems, questionIssues, pendingById }
  }
  let snapshot = buildSnapshot()
  const nativeReplies = createNativeInteractionReplies(accountKey, {
    active,
    enabled: () => Boolean(context.source?.services?.runtimeWorkApi),
    items: () => snapshot.nativeItems,
    isHandled,
    isBusy,
    respond,
    setDraft: (id, text) => context.setDraft(id, text),
    retainDraft: (item, reply) => context.retainDraft(item, reply),
    retainedReply: id => context.retainedReply(id),
  })
  const settlements = createRuntimeInteractionSettlements({
    active,
    pending: () => pending,
    settle: settleFromConversation,
  })
  function publish() {
    const next = buildSnapshot()
    const snapshotChanged =
      next.value !== snapshot.value ||
      next.questionIssues !== snapshot.questionIssues ||
      next.replyNotice !== snapshot.replyNotice ||
      next.nativeItems !== snapshot.nativeItems
    if (snapshotChanged) snapshot = next
    if (!active()) return
    if (persistedPending !== pending) {
      persistedPending = pending
      saveInteractionState(cacheKey, pendingInteractionCache(pending))
    }
    if (snapshotChanged) listeners.forEach(listener => listener())
    settlements.synchronize()
    nativeReplies.synchronize()
    if (lastResolved !== issueDiscovery.resolved) {
      lastResolved = issueDiscovery.resolved
      for (const item of lastResolved) void archiveResolved(item)
    }
    const nextNotifications = [pending, focused, preferences]
    if (changed(notificationInputs, nextNotifications)) {
      notificationInputs = nextNotifications
      // Publish request data before delivering; the displayed page commits its viewed lease first.
      if (pending.length && notificationTimer === undefined) {
        notificationTimer = setTimeout(() => {
          notificationTimer = undefined
          if (active() && pending.length) deliverNotices()
        }, 0)
      }
    }
    const nextDebug = [focused, pending, noticeIds]
    if (changed(debugInputs, nextDebug)) {
      debugInputs = nextDebug
      logFocusState()
    }
  }
  const stop = () => {
    readEpoch++
    fetching = undefined
    refreshQueued = false
    if (loading) setLoading(false)
    pendingInputs = []
    nativeReplies.disconnect()
    settlements.disconnect()
    stopInbox?.()
    stopInbox = undefined
    stopFocus?.()
    stopFocus = undefined
    clearInterval(discoveryTimer)
    discoveryTimer = undefined
    clearTimeout(notificationTimer)
    notificationTimer = undefined
    notificationInputs = []
    lastDiscoveryItems = undefined
    lastTranslation = undefined
    lastRetainDraft = undefined
  }
  let observation:
    | { options: InteractionSourceOptions; binding: RuntimeInteractionObservation }
    | undefined
  const equalOptions = (left: InteractionSourceOptions, right: InteractionSourceOptions) =>
    left.source === right.source &&
    left.tabs === right.tabs &&
    left.t === right.t &&
    left.setDraft === right.setDraft &&
    left.retainDraft === right.retainDraft &&
    left.retainedReply === right.retainedReply
  return {
    observe(next: InteractionSourceOptions): RuntimeInteractionObservation {
      if (observation && equalOptions(observation.options, next)) return observation.binding
      const binding = {
        getSnapshot: () => snapshot,
        subscribe(listener: () => void) {
          context = next
          listeners.add(listener)
          inbox.configure(context.source?.services)
          if (!stopInbox) stopInbox = inbox.subscribe(publish)
          if (!stopFocus) stopFocus = subscribeMainWindowFocus(setFocused)
          if (!discoveryTimer) discoveryTimer = setInterval(() => void refresh(false), 5000)
          publish()
          const items = context.source?.items
          const itemsChanged = !sameDiscoveryItems(lastDiscoveryItems, items)
          lastDiscoveryItems = items
          const api = context.source?.services?.runtimeWorkApi
          if (
            itemsChanged ||
            lastApi !== api ||
            lastTranslation !== context.t ||
            lastRetainDraft !== context.retainDraft
          ) {
            lastApi = api
            lastTranslation = context.t
            lastRetainDraft = context.retainDraft
            void refresh(false)
          }
          return () => {
            listeners.delete(listener)
            queueMicrotask(() => {
              if (!active()) stop()
            })
          }
        },
      }
      observation = { options: next, binding }
      return binding
    },
    observeQuestionReceipts: receipts.observe,
    handleStorage,
    refreshPreferences: () => setPreferences(readActiveNotificationPreferences()),
    clearReplyNotice: () => setReplyNotice(null),
  }
}

interface RuntimeInteractionSourceSnapshot {
  pendingById: ReadonlyMap<string, RuntimeInteraction>
  questionIssues: ProjectIssueKeys
  value: InteractionSnapshot
  replyNotice: string | null
  nativeItems: RuntimeInteraction[]
}
interface RuntimeInteractionObservation {
  getSnapshot(): RuntimeInteractionSourceSnapshot
  subscribe(listener: () => void): () => void
}
