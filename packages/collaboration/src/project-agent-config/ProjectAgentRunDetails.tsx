// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { Cpu, Monitor } from 'lucide-react'
import type { CollaborationTranslate } from '../i18n'
import type { CollaborationExecutionEnvironment } from '../types'
import type { ProjectAgentConfigurationRecord } from './model'
import styles from './ProjectAgentConfiguration.module.css'

export function indexDeviceNames(devices: readonly CollaborationExecutionEnvironment[] | null) {
  const names = new Map<string, string>()
  for (const device of devices ?? []) {
    names.set(device.id, device.name)
    if (device.device_key) names.set(device.device_key, device.name)
    if (device.device_id != null) names.set(String(device.device_id), device.name)
  }
  return names
}

export function ProjectAgentRunDetails({
  agent,
  deviceNames,
  translate,
}: {
  agent: ProjectAgentConfigurationRecord
  deviceNames: ReadonlyMap<string, string>
  translate: CollaborationTranslate
}) {
  if (agent.executorType === 'external') {
    return (
      <span className={styles.agentDetails}>
        {translate('todo.project_run_external', '由外部系统运行')}
      </span>
    )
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
  return (
    <span className={styles.agentDetails}>
      <span className="inline-flex min-w-0 items-center gap-1 break-words text-xs text-text-secondary">
        <Monitor className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="shrink-0">{translate('todo.project_run_device', '设备')}</span>
        <span className="min-w-0 break-words text-text-primary">{device}</span>
      </span>
      <span className="inline-flex min-w-0 items-center gap-1 break-words text-xs text-text-secondary">
        <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="shrink-0">{translate('todo.project_run_model', '模型')}</span>
        <span className="min-w-0 break-words text-text-primary">{model}</span>
      </span>
    </span>
  )
}
