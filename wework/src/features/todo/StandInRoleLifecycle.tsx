import {
  assistantDefinitionInput,
  assistantDefinitionName,
  type PersonalAssistantAccount,
  type PersonalAssistantDefinition,
} from '@/api/personalAssistantAccount'
import { Button } from '@/components/ui/button'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { createWorkbenchDeviceResolver, isLocalWorkbenchDeviceAlias } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { dequal } from 'dequal'
import { useRef, useState } from 'react'

type Props = {
  definition: PersonalAssistantDefinition
  userId: number
  localDeviceId: string
  primaryDeviceId?: string
  devices: DeviceInfo[]
  services: WorkbenchServices
  publishAccount(account: PersonalAssistantAccount): void
}

// A settings drawer can close while the same assistant is opened in chat.
const activeOperations = new WeakMap<WorkbenchServices, Map<string, Promise<void>>>()

async function runLifecycle(props: Props, stopping: boolean) {
  const { services, userId, definition } = props
  const key = JSON.stringify([userId, definition.roleId])
  const operations = activeOperations.get(services) ?? new Map<string, Promise<void>>()
  activeOperations.set(services, operations)
  const previous = operations.get(key)
  const run = () => changeLifecycle(props, stopping)
  const operation = previous ? previous.then(run, run) : run()
  operations.set(key, operation)
  try {
    await operation
  } finally {
    if (operations.get(key) === operation) operations.delete(key)
  }
}

async function changeLifecycle(props: Props, stopping: boolean) {
  const { definition, services, userId, localDeviceId, primaryDeviceId, publishAccount } = props
  const cloud = services.personalAssistantAccountApi
  const apply = services.standInApi?.assistantLifecycle
  if (!cloud || !apply) throw new Error('Assistant lifecycle is unavailable')
  const roleId = definition.roleId
  let account = await cloud.get()
  const current = account?.definitions.find(row => row.roleId === roleId)
  if (
    !account ||
    !current ||
    current.stopped !== definition.stopped ||
    (current.startPending !== definition.startPending && !(stopping && definition.startPending))
  ) {
    if (account) publishAccount(account)
    throw Object.assign(new Error('Assistant changed'), { code: 'version_conflict' })
  }

  const save = async (change: {
    stopped?: boolean
    stopPending?: boolean
    startPending?: boolean
    stoppedDeviceIds?: string[]
    activationPendingDeviceIds?: string[]
  }) => {
    const snapshot = account!
    const next = await cloud.updateDefinitions(
      snapshot.revision,
      snapshot.definitions.map(row => ({
        ...assistantDefinitionInput(row),
        ...(row.roleId === roleId && change),
      }))
    )
    account = next
    publishAccount(next)
  }

  // A lost response may mean the write already committed. Only replay the
  // receipt against the exact intent revision that authorized the device RPC.
  const saveReceipt = async (change: Parameters<typeof save>[0]) => {
    const revision = account!.revision
    try {
      await save(change)
    } catch (cause) {
      reportStandInError('save_assistant_receipts', cause)
      const latest = await cloud.get()
      if (!latest) throw cause
      if (latest.revision === revision) return save(change)
      publishAccount(latest)
      const role = latest.definitions.find(row => row.roleId === roleId)
      if (
        !role ||
        Boolean(role.stopped) !== stopping ||
        role.startPending ||
        Boolean(role.stopPending) !== Boolean(change.stopPending) ||
        !dequal(role.activationPendingDeviceIds ?? [], change.activationPendingDeviceIds ?? []) ||
        (stopping && !dequal(role.stoppedDeviceIds ?? [], change.stoppedDeviceIds))
      )
        throw cause
    }
  }

  const resolver = createWorkbenchDeviceResolver(props.devices)
  const canonicalDevice = (id: string) =>
    isLocalWorkbenchDeviceAlias(id) && localDeviceId
      ? localDeviceId
      : (resolver.resolve(id)?.device_id ?? id)
  const accountPrimaryDevice = account.definitions.find(row => row.roleId === '@primary')?.bot.spec
    ?.execution_policy?.environment_id
  const assignedDevice = current.bot.spec?.execution_policy?.environment_id ?? accountPrimaryDevice
  const configured = canonicalDevice(assignedDevice ?? primaryDeviceId ?? localDeviceId)
  // An executor remains stopped until it is explicitly started again.
  const confirmed = new Set((current.stoppedDeviceIds ?? []).map(canonicalDevice))
  const activationPending = new Set((current.activationPendingDeviceIds ?? []).map(canonicalDevice))

  if (current.stopPending) {
    // Older stop attempts may have saved only the confirmed devices.
    for (const device of current.executionDeviceHistory ?? []) {
      const id = canonicalDevice(device)
      if (!confirmed.has(id)) activationPending.add(id)
    }
  }

  const startFailure = () =>
    Object.assign(new Error('Assistant unavailable'), {
      code: 'stand_in_role_start_pending',
    })
  const send = async (deviceId: string, stop: boolean) => {
    try {
      const result = await apply(
        userId,
        deviceId,
        roleId,
        stop ? 'stopAssistant' : 'startAssistant',
        account!.revision
      )
      if (result.roleId !== roleId || result.stopped !== stop)
        throw new Error('Assistant lifecycle response was not confirmed')
      return true
    } catch (cause) {
      reportStandInError(stop ? 'stop_assistant' : 'start_assistant', cause, deviceId)
      return false
    }
  }

  // Publish the account decision first. Receipts only govern safe reactivation.
  if (stopping) {
    await save({ stopped: true, stopPending: true, startPending: false })
    const history =
      account.definitions.find(row => row.roleId === roleId)?.executionDeviceHistory ?? []
    const targets = new Set([configured, ...history.map(canonicalDevice), ...activationPending])
    const outstanding = [...targets].filter(id => id && !confirmed.has(id))
    let incomplete = false
    for (let index = 0; index < outstanding.length; index += 4) {
      await Promise.all(
        outstanding.slice(index, index + 4).map(async id => {
          if (await send(id, true)) {
            confirmed.add(id)
            activationPending.delete(id)
          } else {
            incomplete = true
            activationPending.add(id)
          }
        })
      )
    }
    await saveReceipt({
      stopPending: incomplete,
      stoppedDeviceIds: [...confirmed],
      activationPendingDeviceIds: [...activationPending],
    })
    return
  }

  if (!configured) throw startFailure()
  // Only the target needs a receipt before activation. The account keeps
  // unconfirmed former devices fenced on rebind through activationPendingDeviceIds.
  if (!confirmed.has(configured) && (current.stopPending || activationPending.has(configured))) {
    if (!current.stopped) await save({ stopped: true, stopPending: true, startPending: false })
    if (!(await send(configured, true))) throw startFailure()
  }
  confirmed.delete(configured)
  activationPending.add(configured)
  await save({
    stopped: false,
    stopPending: false,
    startPending: true,
    stoppedDeviceIds: [...confirmed],
    activationPendingDeviceIds: [...activationPending],
  })
  if (!(await send(configured, false))) throw startFailure()
  activationPending.delete(configured)
  await saveReceipt({ startPending: false, activationPendingDeviceIds: [...activationPending] })
}

export function StandInRoleLifecycle(props: Props) {
  const { t } = useTranslation('common')
  const { definition } = props
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const running = useRef(false)
  const stopped = definition.stopped || definition.startPending
  const apply = async (stop: boolean) => {
    if (running.current) return
    running.current = true
    setConfirm(false)
    setPending(true)
    setError(undefined)
    try {
      await runLifecycle(props, stop)
    } catch (cause) {
      setError(getStandInErrorMessage(cause, 'save_settings_failed'))
    } finally {
      setPending(false)
      running.current = false
    }
  }

  const action = definition.startPending && !pending ? 'retry_start' : stopped ? 'start' : 'stop'
  const name = assistantDefinitionName(definition) || t('standIn.personal.default_role')
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {confirm ? (
        <>
          <p className="basis-full text-sm">{t('standIn.roleLifecycle.confirm', { name })}</p>
          <p className="basis-full text-xs text-text-secondary">
            {t('standIn.roleLifecycle.description')}
          </p>
          <Button
            size="sm"
            variant="outline"
            data-testid="stand-in-role-stop-cancel"
            onClick={() => setConfirm(false)}
          >
            {t('standIn.cancel')}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            data-testid="stand-in-role-stop-confirm"
            onClick={() => void apply(true)}
          >
            {t('standIn.roleLifecycle.stop')}
          </Button>
        </>
      ) : (
        <>
          {stopped && <span role="status">{t('standIn.instance.stopped')}</span>}
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            data-testid={`stand-in-role-${action}`}
            onClick={() => {
              if (stopped) void apply(false)
              else setConfirm(true)
            }}
          >
            {t(`standIn.roleLifecycle.${action}`)}
          </Button>
          {definition.startPending && !pending && (
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              data-testid="stand-in-role-stop"
              onClick={() => setConfirm(true)}
            >
              {t('standIn.roleLifecycle.stop')}
            </Button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-xs text-error">
          {error}
        </p>
      )}
    </div>
  )
}
