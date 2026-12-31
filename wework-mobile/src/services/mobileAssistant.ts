import {
  assistantDefinitions,
  newMobileAssistantRole,
  assistantRoleKey,
  assistantConversationItem,
  assistantConversationRole,
  assistantDeviceWritable,
  canReadAssistantDevice,
  findAssistantDevice,
  type AssistantDefinitionInput,
  type AssistantRoleSettings,
  type MobileAssistant,
  type PersonalAssistantAccount,
  type PersonalStandInSettings,
} from '@/domain/mobileAssistant'
import { nextInventorySnapshot, indexConversations, withInboxWorkspace } from '@/domain/work'
import type { RuntimeApi } from './runtimeApi'
import { isPhoneLocalDeviceId } from './localRuntime'
import type { ConversationItem, DeviceInfo, RuntimeWorkListResponse } from '@/types/runtime'

type AssistantConversation = { roleId: string; item: ConversationItem }

export interface AssistantDirectory {
  account: PersonalAssistantAccount | null
  assistants: MobileAssistant[]
  latest: Map<string, ConversationItem>
  conversations: AssistantConversation[]
  byDevice: Map<string, { ownerId: number; tasks: ReadonlyMap<string, AssistantConversation> }>
  failures: unknown[]
}

export type CaptureAssistantWork = (deviceId: string) =>
  | {
      taskId: string
      onListed?: (taskId: string) => void
      record(item: ConversationItem, work: RuntimeWorkListResponse): void
    }
  | undefined

export async function loadAssistants(
  api: RuntimeApi,
  userId: number,
  devices: DeviceInfo[],
  signal?: AbortSignal,
  captureWork?: CaptureAssistantWork
): Promise<AssistantDirectory> {
  const directory: AssistantDirectory = {
    account: null,
    assistants: [],
    conversations: [],
    byDevice: new Map(),
    latest: new Map(),
    failures: [],
  }
  const phone = devices.find(device => isPhoneLocalDeviceId(device.device_id))
  if (userId) {
    try {
      directory.account = await api.assistantAccount(signal)
    } catch (error) {
      if (signal?.aborted) throw error
      directory.failures.push(error)
    }
  }
  const definitions = directory.account ? assistantDefinitions(directory.account) : []
  const primaryDevice = definitions.find(item => item.roleId === '@primary')?.executionDeviceId
  const hosts = new Map<string, number>()
  if (phone && canReadAssistantDevice(phone)) hosts.set(phone.device_id, 0)
  for (const definition of definitions) {
    const id = definition.executionDeviceId ?? primaryDevice
    if (
      id &&
      !isPhoneLocalDeviceId(id) &&
      canReadAssistantDevice(findAssistantDevice(devices, id))
    ) {
      hosts.set(id, userId)
    }
  }

  const settings = new Map<string, PersonalStandInSettings>()
  const reads = await Promise.allSettled(
    [...hosts].map(async ([deviceId, ownerId]) => {
      const value = await api.assistantSettings(ownerId, deviceId)
      if (value.userId !== ownerId || value.executionDeviceId !== deviceId)
        throw new Error('助理配置归属与目标设备不匹配')
      settings.set(deviceId, value)
    })
  )
  for (const read of reads) if (read.status === 'rejected') directory.failures.push(read.reason)

  const local = phone && settings.get(phone.device_id)
  if (phone && local) {
    if (local.primary)
      directory.assistants.push({
        id: '@primary',
        name: '本机助理',
        ownerId: 0,
        deviceId: phone.device_id,
        settings: local.primary,
      })
    for (const role of local.roles) {
      if (role.executionDeviceId !== phone.device_id) continue
      directory.assistants.push({
        id: role.id,
        name: role.name,
        ownerId: 0,
        deviceId: phone.device_id,
        settings: role,
      })
    }
  }

  for (const definition of definitions) {
    const deviceId = definition.executionDeviceId ?? primaryDevice ?? ''
    if (isPhoneLocalDeviceId(deviceId)) continue
    const host = settings.get(deviceId)
    directory.assistants.push({
      id: definition.roleId,
      name: definition.name || '个人助理',
      definitionPrompt: definition.prompt,
      ownerId: userId,
      deviceId,
      settings:
        definition.roleId === '@primary'
          ? host?.primary
          : host?.roles.find(role => role.id === definition.roleId),
    })
  }

  const conversations = await Promise.allSettled(
    [...hosts].map(async ([deviceId, ownerId]) => {
      const device = findAssistantDevice(devices, deviceId)!
      // The shared device read cannot verify observations made while its inbox is in flight.
      const inventorySnapshot = nextInventorySnapshot()
      const active = captureWork?.(deviceId)
      const { work, inbox } = await api.assistantWork(
        ownerId,
        deviceId,
        device.name ?? deviceId,
        active?.onListed
      )
      const items = new Map<string, AssistantConversation>()
      const inventory = indexConversations(work)
      for (const item of inventory.items) {
        if (item.address.deviceId !== deviceId) continue
        const roleId = assistantConversationRole(item.address, ownerId)
        if (roleId) items.set(item.address.taskId, { item: { ...item, inventorySnapshot }, roleId })
      }
      for (const row of inbox.items) {
        if (items.has(row.taskId)) continue
        const task = row.task
        if (task && task.taskId !== row.taskId) continue
        const address = {
          taskId: row.taskId,
          deviceId,
          runtime: task?.runtime,
          threadId: task?.threadId,
          workspacePath: task?.workspacePath,
          workspaceKind: task?.workspaceKind,
          runtimeHandle: task?.runtimeHandle,
        }
        const origin = address.runtimeHandle?.origin as Record<string, unknown> | undefined
        if (
          origin &&
          ((origin.userId !== undefined && origin.userId !== ownerId) ||
            (origin.deviceId !== undefined && origin.deviceId !== deviceId) ||
            origin.publicConversation ||
            origin.cloudProjectId ||
            origin.loopItemId ||
            origin.type === 'issue_dispatch')
        )
          continue
        const item = withInboxWorkspace(
          assistantConversationItem(address, row.title, device.name ?? deviceId),
          inventory.tasks,
          ownerId,
          row.roleId
        )
        if (!item) continue
        items.set(row.taskId, {
          roleId: row.roleId,
          item: {
            ...item,
            inventorySnapshot,
            updatedAt: Date.parse(row.updatedAt) || 0,
          },
        })
      }
      if (active && !signal?.aborted) {
        const entry = items.get(active.taskId)
        if (entry && !entry.item.unlistedInboxTask) active.record(entry.item, work)
      }
      return { deviceId, ownerId, tasks: items }
    })
  )
  for (const read of conversations) {
    if (read.status === 'rejected') directory.failures.push(read.reason)
    else {
      const { deviceId, ownerId, tasks } = read.value
      directory.byDevice.set(deviceId, { ownerId, tasks })
      for (const entry of tasks.values()) {
        directory.conversations.push(entry)
        const { item, roleId } = entry
        const key = assistantRoleKey(item.address.deviceId, roleId)
        const previous = directory.latest.get(key)
        if (!previous || item.updatedAt > previous.updatedAt) directory.latest.set(key, item)
      }
    }
  }
  directory.conversations.sort((a, b) => b.item.updatedAt - a.item.updatedAt)
  return directory
}

export async function rebindMobileAssistant(
  api: RuntimeApi,
  assistant: MobileAssistant,
  deviceId: string,
  edits: { name: string; prompt: string }
): Promise<MobileAssistant> {
  const account = await api.assistantAccount()
  const definitions = account ? assistantDefinitions(account) : []
  const current = definitions.find(entry => entry.roleId === assistant.id)
  if (!account || !current || account.retiredRoleIds.includes(assistant.id))
    throw new Error('助理已变更，请刷新列表')
  const boundDevice =
    current.executionDeviceId ??
    definitions.find(entry => entry.roleId === '@primary')?.executionDeviceId ??
    ''
  if (boundDevice !== assistant.deviceId && boundDevice !== deviceId)
    throw new Error('助理已换绑，请刷新列表')
  const next = {
    ...current,
    executionDeviceId: deviceId,
    name: edits.name === assistant.name ? current.name : edits.name,
    prompt: edits.prompt === (assistant.definitionPrompt ?? '') ? current.prompt : edits.prompt,
  }
  const matches = (entry: AssistantDefinitionInput) =>
    entry.roleId === next.roleId &&
    entry.executionDeviceId === deviceId &&
    entry.name === next.name &&
    entry.prompt === next.prompt
  let saved = account
  if (!matches(current)) {
    try {
      saved = await api.saveAssistantDefinitions(
        definitions.map(entry => (entry.roleId === assistant.id ? next : entry)),
        account.revision
      )
    } catch (error) {
      const latest = await api.assistantAccount().catch(() => null)
      if (!latest || !assistantDefinitions(latest).some(matches)) throw error
      saved = latest
    }
  }
  const definition = assistantDefinitions(saved).find(matches)
  if (!definition) throw new Error('未确认助理的新设备，请刷新列表')
  return {
    id: assistant.id,
    ownerId: assistant.ownerId,
    deviceId,
    name: definition.name || assistant.name,
    definitionPrompt: definition.prompt,
  }
}

export async function saveMobileAssistant(
  api: RuntimeApi,
  userId: number,
  device: DeviceInfo,
  deviceId: string,
  input: {
    id: string
    creating: boolean
    name: string
    prompt: string
    settings?: Partial<NonNullable<MobileAssistant['settings']>>
  }
) {
  const local = isPhoneLocalDeviceId(deviceId)
  const ownerId = local ? 0 : userId
  if (!local && !ownerId) throw new Error('请先登录以配置云端助理')
  const account = local ? null : await api.assistantAccount()
  if (account?.retiredRoleIds.includes(input.id)) throw new Error('该助理已删除，请刷新列表')
  const writable = assistantDeviceWritable(device)
  if (!writable && (local || input.settings))
    throw new Error('请在助理所属的执行设备上修改运行设置')
  const current = writable ? await api.assistantSettings(ownerId, deviceId) : null
  if (
    writable &&
    (!current || current.userId !== ownerId || current.executionDeviceId !== deviceId)
  )
    throw new Error('助理配置归属与目标设备不匹配')

  const actualId = !local && !account ? '@primary' : input.id
  const definitions = account ? assistantDefinitions(account) : []
  const hasDefinition = definitions.some(entry => entry.roleId === actualId)
  const creationDefaults = { taskPermissions: { permissionMode: 'full-access' } }
  const creating = input.creating && !hasDefinition
  if (current) {
    if (actualId === '@primary') {
      const defaults = newMobileAssistantRole(deviceId, '@primary')
      const primary = current.primary ?? { ...defaults, preferences: '' }
      await api.saveAssistantSettings(
        {
          ...current,
          primary: {
            ...primary,
            ...(creating && !current.primary ? creationDefaults : {}),
            ...input.settings,
            enabled: input.settings?.enabled ?? current.primary?.enabled ?? true,
            prompt: input.prompt,
          },
        },
        deviceId
      )
    } else {
      const existing = current.roles.find(role => role.id === actualId)
      const role: AssistantRoleSettings = {
        ...(existing ?? newMobileAssistantRole(deviceId, actualId)),
        ...(creating && !existing ? creationDefaults : {}),
        ...input.settings,
        id: actualId,
        executionDeviceId: deviceId,
        enabled: input.settings?.enabled ?? existing?.enabled ?? true,
        name: input.name,
        prompt: input.prompt,
      }
      const roles = existing
        ? current.roles.map(item => (item.id === actualId ? role : item))
        : [...current.roles, role]
      await api.saveAssistantSettings({ ...current, roles }, deviceId)
    }
  }
  if (!local) {
    const next = {
      roleId: actualId,
      name: input.name,
      prompt: input.prompt,
      executionDeviceId: deviceId,
    }
    const updated = hasDefinition
      ? definitions.map(entry => (entry.roleId === actualId ? next : entry))
      : [...definitions, next]
    await api.saveAssistantDefinitions(updated, account?.revision)
  }
  return actualId
}
