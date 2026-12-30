// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationTranslate } from '../i18n'
import type { CollaborationExecutionEnvironment } from '../types'
import type { ProjectAgentConfigurationRecord } from './model'

export function indexDeviceNames(
  devices: readonly CollaborationExecutionEnvironment[] | null,
  offline: string
) {
  const names = new Map<string, string>()
  for (const device of devices ?? []) {
    const name = device.status === 'offline' ? device.name + ' · ' + offline : device.name
    names.set(device.id, name)
    if (device.device_key) names.set(device.device_key, name)
    if (device.device_id != null) names.set(String(device.device_id), name)
  }
  return names
}

export function projectAgentRunDetails({
  agent,
  deviceNames,
  translate,
}: {
  agent: ProjectAgentConfigurationRecord
  deviceNames: ReadonlyMap<string, string>
  translate: CollaborationTranslate
}) {
  if (agent.executorType === 'external') {
    return {
      device: translate('todo.project_run_external', '由外部系统运行'),
      model: '—',
    }
  }
  const { executionPolicy, modelPolicy } = agent
  const deviceId = executionPolicy?.environment_id ?? agent.executionDeviceId
  const select = translate('todo.project_run_choose', '委托时选择')
  const inherited = translate('todo.project_run_from_agent', '跟随智能体配置')
  const device =
    executionPolicy?.mode === 'user_select'
      ? select
      : executionPolicy?.mode === 'project_pool'
        ? translate('todo.project_run_pool', '项目设备自动分配')
        : deviceId
          ? (deviceNames.get(deviceId) ?? translate('todo.project_run_provided_device', '自带设备'))
          : inherited
  const model =
    modelPolicy?.mode === 'user_select'
      ? select
      : modelPolicy?.model?.cloud_model?.name ||
        modelPolicy?.model?.model_id ||
        agent.model ||
        inherited
  return { device, model }
}
