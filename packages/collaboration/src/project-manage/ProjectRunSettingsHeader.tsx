// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useContext } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { useRuntimeConfiguration } from '../runtime-profile/context'
import type { CollaborationExecutionEnvironment, CollaborationProject } from '../types'
import { ProjectAgentRunDevicesContext, ProjectRosterContext } from './projectRunSettingsContext'

export function ProjectRunSettingsHeader({
  api,
  devices,
  project,
  translate,
}: {
  api: SharedWorkspaceApi
  devices: CollaborationExecutionEnvironment[]
  project?: Pick<CollaborationProject, 'project_store' | 'access_role'>
  translate: CollaborationTranslate
}) {
  const agentSettings = useContext(ProjectRosterContext)?.agentSettings
  const configureRuntime = useRuntimeConfiguration()
  const isRunSettings = Boolean(project && agentSettings)
  const canSetDefault =
    isRunSettings &&
    project?.project_store !== 'local' &&
    project?.access_role !== 'Viewer' &&
    api.runtimeProfiles &&
    api.automationExecutionCatalog &&
    configureRuntime

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="heading-base text-text-primary">
            {isRunSettings
              ? translate('todo.project_run_arrangements', '运行安排')
              : translate(
                  project
                    ? 'todo.project_execution_environments'
                    : 'todo.workspace_execution_environments',
                  '执行环境'
                )}
          </h1>
          <p className="mt-1 text-sm text-text-secondary">
            {isRunSettings
              ? translate(
                  'todo.project_run_arrangements_hint',
                  '查看智能体使用的设备和模型。项目目录会在首次运行时自动准备。'
                )
              : translate(
                  project
                    ? 'todo.project_execution_environments_intro'
                    : 'todo.workspace_execution_environments_intro',
                  project
                    ? '选择此项目可以使用的执行环境，项目目录会在首次运行时自动准备。'
                    : '管理共享给分组内项目的执行环境。'
                )}
          </p>
        </div>
        {canSetDefault && (
          <Button
            data-testid="project-run-settings-default"
            onClick={() => configureRuntime()}
            size="sm"
            type="button"
            variant="outline"
          >
            {translate('todo.project_run_personal_default', '我的调度器配置')}
          </Button>
        )}
      </div>
      {isRunSettings && (
        <ProjectAgentRunDevicesContext.Provider value={devices}>
          <div className="mt-6">{agentSettings}</div>
        </ProjectAgentRunDevicesContext.Provider>
      )}
    </>
  )
}
