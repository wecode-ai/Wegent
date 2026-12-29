import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { useMobileModels } from './useMobileModels'
import { reasoningEfforts, resolvedReasoningEffort } from '@/domain/modelSelection'
import type { RuntimeApi } from '@/services/runtimeApi'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let renderer: ReactTestRenderer
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount())
})

it('loads the selected computer catalog and reasoning before a task or model picker is opened', async () => {
  const load = vi.fn().mockResolvedValue({
    models: [
      {
        runtime: 'codex',
        provider: 'openai',
        model_id: 'future-device-model',
        local_model_id: 'future-device-model',
        label: 'Future model',
        is_default: true,
        default_reasoning_effort: 'medium',
        supported_reasoning_efforts: ['low', 'medium', 'high', 'ultra'],
      },
    ],
  })
  const api = { listNativeModels: load } as unknown as RuntimeApi
  let state!: ReturnType<typeof useMobileModels>
  function Harness() {
    state = useMobileModels({
      api,
      devices: [
        {
          id: 11,
          device_id: 'computer',
          name: 'Computer',
          status: 'online',
          device_type: 'app',
          bind_shell: 'claudecode',
        },
      ],
      address: null,
      selectedDeviceId: 'computer',
      cloudModels: [],
      backendIdentity: 'account',
      permissionMode: 'full-access',
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  expect(load).toHaveBeenCalledExactlyOnceWith(11, 'computer')
  expect(state.selectedModel?.name).toBe('future-device-model')
  expect(reasoningEfforts(state.selectedModel!)).toEqual(['low', 'medium', 'high', 'ultra'])
  expect(resolvedReasoningEffort(state.selectedModel, state.selectedModelOptions.reasoning)).toBe(
    'medium'
  )
})

it('does not leak remote commandApproval onto phone-local devices and strips inherited commandApproval outside full-access', async () => {
  const api = {
    listNativeModels: vi.fn().mockResolvedValue({ models: [] }),
  } as unknown as RuntimeApi
  const cloudModels = [
    {
      name: 'cloud-model',
      type: 'public' as const,
      provider: 'cloud' as const,
      isActive: true,
    },
  ]
  const phoneDevice = {
    id: 1,
    device_id: 'mobile-local:phone',
    name: '这台手机',
    status: 'online' as const,
    device_type: 'local' as const,
    bind_shell: 'claudecode' as const,
  }
  const remoteDevice = {
    id: 2,
    device_id: 'remote-pc',
    name: 'MacBook Pro',
    status: 'online' as const,
    device_type: 'app' as const,
    bind_shell: 'claudecode' as const,
  }
  let state!: ReturnType<typeof useMobileModels>
  function Harness(props: {
    selectedDeviceId: string | null
    devices?: (typeof phoneDevice | typeof remoteDevice)[]
    address?: { deviceId: string; taskId: string } | null
    permissionMode: 'read-only' | 'workspace-write' | 'full-access'
    taskSelectionOptions?: Record<string, string>
  }) {
    state = useMobileModels({
      api,
      devices: props.devices ?? [phoneDevice, remoteDevice],
      address:
        props.address !== undefined
          ? props.address
          : props.taskSelectionOptions && props.selectedDeviceId
            ? { deviceId: props.selectedDeviceId, taskId: 'task-1' }
            : null,
      task: props.taskSelectionOptions
        ? {
            taskId: 'task-1',
            runtime: props.taskSelectionOptions.providerInstanceId ? 'acp' : 'codex',
            title: 'Task',
            status: 'completed',
            workspacePath: '/work',
            updatedAt: '2026-12-23T00:00:00Z',
            modelSelection: {
              modelName: props.taskSelectionOptions.providerInstanceId
                ? 'native-model'
                : 'cloud-model',
              modelType: props.taskSelectionOptions.providerInstanceId ? 'runtime' : 'public',
              options: props.taskSelectionOptions,
            },
          }
        : null,
      selectedDeviceId: props.selectedDeviceId,
      cloudModels,
      backendIdentity: 'account',
      permissionMode: props.permissionMode,
      commandApproval: 'automatic',
    })
    return null
  }

  // Phone-local device must never silently inherit hidden remote commandApproval: 'automatic'.
  await act(() => {
    renderer = create(
      <Harness selectedDeviceId="mobile-local:phone" permissionMode="full-access" />
    )
  })
  expect(state.modelSelection?.options?.permissionMode).toBe('full-access')
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()

  // Null selectedDeviceId auto-resolving to phone-local or an unresolved device fails closed.
  await act(() => {
    renderer.update(
      <Harness selectedDeviceId={null} devices={[phoneDevice]} permissionMode="full-access" />
    )
  })
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()

  await act(() => {
    renderer.update(
      <Harness
        selectedDeviceId={null}
        devices={[]}
        address={{ deviceId: 'mobile-local:phone', taskId: 'local-1' }}
        permissionMode="full-access"
      />
    )
  })
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()

  // Remote full-access attaches commandApproval.
  await act(() => {
    renderer.update(<Harness selectedDeviceId="remote-pc" permissionMode="full-access" />)
  })
  expect(state.modelSelection?.options?.commandApproval).toBe('automatic')

  await act(() => {
    renderer.update(
      <Harness
        selectedDeviceId="remote-pc"
        permissionMode="full-access"
        taskSelectionOptions={{
          providerInstanceId: 'example-provider',
          commandApproval: 'automatic',
        }}
      />
    )
  })
  expect(state.selectedModel?.runtime?.family).toBe('acp')
  expect(state.modelSelection?.options?.permissionMode).toBe('full-access')
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()

  // Switching out of full-access strips any inherited commandApproval from the task snapshot.
  await act(() => {
    renderer.update(
      <Harness
        selectedDeviceId="remote-pc"
        permissionMode="workspace-write"
        taskSelectionOptions={{ permissionMode: 'full-access', commandApproval: 'automatic' }}
      />
    )
  })
  expect(state.modelSelection?.options?.permissionMode).toBe('workspace-write')
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()

  // When selectedDeviceId is a non-creatable remote app device and phone-local is creatable,
  // new-chat target resolution aligns with ConversationScreen/send() and omits commandApproval.
  const viewOnlyRemote = {
    ...remoteDevice,
    device_id: 'remote-readonly',
    execution_target_id: 'remote-readonly',
    runtime_features: {
      schemaVersion: 4,
      remoteTaskAccess: { version: 1, enabled: true, taskCreation: false },
    },
  }
  const creatablePhone = {
    ...phoneDevice,
    runtime_features: {
      schemaVersion: 4,
      embeddedRuntime: { version: 1, enabled: true },
    },
  }
  await act(() => {
    renderer.update(
      <Harness
        selectedDeviceId="remote-readonly"
        devices={[viewOnlyRemote, creatablePhone]}
        permissionMode="full-access"
      />
    )
  })
  expect(state.device?.device_id).toBe('mobile-local:phone')
  expect(state.modelSelection?.options?.commandApproval).toBeUndefined()
})
