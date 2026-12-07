import { vi } from 'vitest'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { type StandInExecutorApi, type StandInInstanceBinding } from '@/api/standIn'
import type { DeviceInfo } from '@/types/api'
import { qualifyLocalRuntimeSource } from '@/lib/local-runtime-sidebar-identity'

const devices: DeviceInfo[] = []

const account = { userId: 1, backendUrl: 'https://current.example/api' }

const localIdentity = (deviceId = 'local', runtimeInstanceId = 'instance-local') => ({
  deviceId,
  runtimeInstanceId,
  provenance: 'local-ipc' as const,
})
const localDevice = (deviceId = 'local', runtimeInstanceId = 'instance-local') =>
  qualifyLocalRuntimeSource(
    {
      id: 0,
      device_id: deviceId,
      name: 'Local Executor',
      device_type: 'local',
      status: 'online',
      is_default: true,
      runtime_instance_id: runtimeInstanceId,
    } as DeviceInfo,
    localIdentity(deviceId, runtimeInstanceId)
  )

const cloudDevice = (id: string, status: DeviceInfo['status'] = 'online'): DeviceInfo =>
  ({
    id: 1,
    device_id: id,
    name: id,
    device_type: 'cloud',
    status,
    is_default: id === 'cloud-1',
  }) as DeviceInfo

const makeAccount = (environmentId?: string, revision = 'rev-1'): PersonalAssistantAccount => ({
  defaultTeamRef: { name: 'primary-team', namespace: 'personal-assistant' },
  revision,
  retiredRoleIds: [],
  definitions: [
    {
      roleId: '@primary',
      team: {
        metadata: {
          name: 'primary-team',
          namespace: 'personal-assistant',
          displayName: '默认助理',
        },
        spec: {
          collaborationModel: 'solo',
          members: [
            { botRef: { name: 'primary', namespace: 'personal-assistant' }, role: 'leader' },
          ],
        },
      },
      bot: {
        metadata: { name: 'primary', namespace: 'personal-assistant', displayName: '默认助理' },
        spec: {
          execution_policy: environmentId
            ? { mode: 'fixed', environment_id: environmentId }
            : { mode: 'user_select' },
        },
      },
      ghost: {
        spec: { systemPrompt: 'Prompt' },
      },
    },
  ],
})

const makeBindingStore = () => {
  const stoppingTargets = new Set<string>()
  const generations: Record<string, number> = {}
  let nextGeneration = 0
  return vi.fn<StandInExecutorApi['binding']>(
    async (_deviceId, operation = 'get', version, target) => {
      if (operation === 'markStoppingWithGeneration' && target) {
        const key = `${target.userId}:${target.deviceId}`
        stoppingTargets.add(key)
        generations[key] = ++nextGeneration
      } else if (operation === 'clearStoppingIfGeneration' && target) {
        const key = `${target.userId}:${target.deviceId}`
        if (version !== generations[key])
          throw Object.assign(new Error('version conflict'), { code: 'version_conflict' })
        stoppingTargets.delete(key)
        delete generations[key]
      }
      return {
        version: 0,
        status: 'unbound',
        target: null,
        stoppingTargets: [...stoppingTargets],
        stoppingTargetGenerations: { ...generations },
      } satisfies StandInInstanceBinding
    }
  )
}
export { devices, account, cloudDevice, localDevice, localIdentity, makeAccount, makeBindingStore }
