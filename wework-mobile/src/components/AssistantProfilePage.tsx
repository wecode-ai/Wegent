import { useEffect, useRef, type ComponentProps } from 'react'
import {
  assistantDeviceWritable,
  canReadAssistantDevice,
  findAssistantDevice,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { saveAssistantAvatar } from '@/services/assistantAvatars'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import { rebindMobileAssistant, saveMobileAssistant } from '@/services/mobileAssistant'
import { AssistantProfileForm, type AssistantProfileSave } from './AssistantProfileForm'
import { assistantKey, avatarScope, useAssistantSession } from './AssistantSession'

type Profile = { kind: 'profile'; assistant: MobileAssistant } | { kind: 'create'; id: string }
type Props = Pick<
  ComponentProps<typeof AssistantProfileForm>,
  'active' | 'topInset' | 'bottomInset' | 'onBack'
> & {
  runtime: MobileRuntimeState
  userId: number
  page: Profile
  onChat: (assistant: MobileAssistant) => void
}
export function AssistantProfilePage({ runtime, userId, page, onChat, ...form }: Props) {
  const { scope: accountScope, directory, update, avatarOf } = useAssistantSession()
  const assistant = page.kind === 'profile' ? page.assistant : undefined
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const devices = userId
    ? runtime.devices
    : runtime.devices.filter(device => isPhoneLocalDeviceId(device.device_id))
  const usable = devices.filter(canReadAssistantDevice)
  const currentDevice =
    usable.find(
      device =>
        device.device_id === runtime.selectedDeviceId ||
        device.execution_target_id === runtime.selectedDeviceId
    ) ?? usable[0]
  const defaultDeviceId = currentDevice?.execution_target_id ?? currentDevice?.device_id ?? ''
  const deviceAvailable = (assistant: MobileAssistant) =>
    canReadAssistantDevice(findAssistantDevice(devices, assistant.deviceId))
  const canRecoverDevice = (assistant: MobileAssistant) =>
    assistant.ownerId > 0 && assistant.ownerId === userId && !deviceAvailable(assistant)
  const save = async (value: AssistantProfileSave) => {
    const previous = assistant
    const device = findAssistantDevice(devices, value.deviceId)
    const ownerId = previous?.ownerId ?? (isPhoneLocalDeviceId(value.deviceId) ? 0 : userId)
    let id = page.kind === 'profile' ? page.assistant.id : page.id
    let rebound: MobileAssistant | undefined
    const hasEdits =
      !previous ||
      value.name !== previous.name ||
      value.prompt !== (previous.definitionPrompt ?? previous.settings?.prompt ?? '') ||
      Boolean(value.settings && Object.keys(value.settings).length)
    if (previous && previous.deviceId !== value.deviceId) {
      if (
        !canRecoverDevice(previous) ||
        !canReadAssistantDevice(device) ||
        isPhoneLocalDeviceId(value.deviceId)
      )
        throw new Error('请选择在线且已授权的账号执行设备')
      rebound = await rebindMobileAssistant(runtime.api, previous, value.deviceId, value)
    } else if (hasEdits) {
      if (!device || !canReadAssistantDevice(device))
        throw new Error('请选择在线且已授权的执行设备')
      if (!ownerId && !assistantDeviceWritable(device)) throw new Error('当前执行设备无法保存助理')
      if (!previous && ownerId && !directory.account) id = '@primary'
      id = await saveMobileAssistant(runtime.api, userId, device, value.deviceId, {
        ...value,
        id,
        creating: page.kind === 'create',
      })
    }
    await saveAssistantAvatar(avatarScope(accountScope, ownerId, value.deviceId), id, value.avatar)
    if (!alive.current) return
    const updated = rebound
    update(old => ({
      ...old,
      directory:
        updated && previous
          ? {
              ...old.directory,
              assistants: old.directory.assistants.map(item =>
                assistantKey(item) === assistantKey(previous) ? updated : item
              ),
            }
          : old.directory,
      avatars: {
        ...old.avatars,
        [assistantKey({ ownerId, deviceId: value.deviceId, id })]: value.avatar,
      },
      revision: old.revision + 1,
    }))
    if (page.kind === 'create') {
      onChat({
        id,
        ownerId,
        deviceId: value.deviceId,
        name: value.name,
        ...(ownerId ? { definitionPrompt: value.prompt } : {}),
      })
    }
    return rebound
  }

  return (
    <AssistantProfileForm
      {...form}
      assistant={assistant}
      avatar={assistant ? avatarOf(assistant) : 1}
      devices={
        assistant?.ownerId
          ? usable.filter(device => !isPhoneLocalDeviceId(device.device_id))
          : usable
      }
      allowDeviceRecovery={Boolean(assistant && canRecoverDevice(assistant))}
      defaultDeviceId={defaultDeviceId}
      api={runtime.api}
      onSubmit={save}
      onChat={assistant ? rebound => onChat(rebound ?? assistant) : undefined}
    />
  )
}
