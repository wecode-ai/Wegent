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
    current.stopPending !== definition.stopPending ||
    current.startPending !== definition.startPending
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
  if (!configured && !stopping) {
    throw new Error('Assistant executor is unavailable')
  }
  if (stopping && !current.stopPending) {
    await save({ stopped: true, stopPending: true })
  } else if (!stopping) {
    const requiresReceipt = !activationPending.has(configured)
    confirmed.delete(configured)
    activationPending.add(configured)
    if (!current.startPending || requiresReceipt) {
      await save({
        stopped: false,
        startPending: true,
        stoppedDeviceIds: [...confirmed],
        activationPendingDeviceIds: [...activationPending],
      })
    }
  }
  const history =
    account.definitions.find(row => row.roleId === roleId)?.executionDeviceHistory ?? []
  const candidates = [
    ...(assignedDevice ? [canonicalDevice(assignedDevice)] : []),
    ...history.map(canonicalDevice),
    ...activationPending,
  ]
  const deviceIds = stopping
    ? [...new Set(candidates.filter(id => id && !confirmed.has(id)))]
    : [configured]
  const revision = account.revision
  let pending = false
  for (let index = 0; index < deviceIds.length; index += 4) {
    const results = await Promise.allSettled(
      deviceIds.slice(index, index + 4).map(async deviceId => {
        const result = await apply(
          userId,
          deviceId,
          roleId,
          stopping ? 'stopAssistant' : 'startAssistant',
          revision
        )
        if (result.roleId !== roleId || result.stopped !== stopping) {
          throw new Error('Assistant lifecycle response was not confirmed')
        }
      })
    )
    results.forEach((result, offset) => {
      const deviceId = deviceIds[index + offset]
      if (result.status === 'fulfilled') {
        if (stopping) {
          confirmed.add(deviceId)
          activationPending.delete(deviceId)
        }
      } else {
        pending = true
        reportStandInError(stopping ? 'stop_assistant' : 'start_assistant', result.reason, deviceId)
      }
    })
  }
  if (stopping) {
    await save({
      stopPending: pending,
      stoppedDeviceIds: [...confirmed],
      activationPendingDeviceIds: [...activationPending],
    })
  } else if (!pending) {
    activationPending.delete(configured)
    await save({ startPending: false, activationPendingDeviceIds: [...activationPending] })
  }
  if (pending)
    throw Object.assign(new Error('Assistant executor did not confirm'), {
      code: stopping ? 'stand_in_role_stop_pending' : 'stand_in_role_start_pending',
    })
}

export function StandInRoleLifecycle(props: Props) {
  const { t } = useTranslation('common')
  const { definition } = props
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const running = useRef(false)
  const stopping =
    (!definition.stopped && !definition.startPending) || Boolean(definition.stopPending)
  const apply = async (stop: boolean) => {
    if (running.current) return
    running.current = true
    setConfirm(false)
    setPending(true)
    setError(undefined)
    try {
      await changeLifecycle(props, stop)
    } catch (cause) {
      setError(getStandInErrorMessage(cause, 'save_settings_failed'))
    } finally {
      setPending(false)
      running.current = false
    }
  }

  const action = definition.stopPending
    ? 'retry_stop'
    : definition.startPending
      ? 'retry_start'
      : stopping
        ? 'stop'
        : 'start'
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
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            data-testid={`stand-in-role-${action}`}
            onClick={() => {
              if (stopping && !definition.stopPending) setConfirm(true)
              else void apply(stopping)
            }}
          >
            {t(`standIn.roleLifecycle.${action}`)}
          </Button>
          {definition.startPending && !definition.stopPending && (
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
