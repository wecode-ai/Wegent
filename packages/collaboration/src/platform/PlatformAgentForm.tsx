// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import type { ResourceSource } from './resourceCatalogModel'

export type RootAgentForm = {
  mode: 'create' | 'edit'
  source: ResourceSource
  namespace: string
  ownerLabel: string
  ownerOptions?: Array<{ namespace: string; label: string }>
  resourceId?: string
  teamId?: number
}

export function PlatformAgentForm({
  form,
  configuration,
  onClose,
  onSaved,
}: {
  form: RootAgentForm
  configuration?: ProjectAgentConfigurationHost
  onClose(): void
  onSaved(): Promise<void>
}) {
  if (!configuration) return null
  if (form.source === 'local') {
    return form.mode === 'create'
      ? configuration.renderLocalAgentCreator?.({ onClose, onCreated: onSaved })
      : configuration.renderProjectAgentEditor?.({
          resourceId: form.resourceId ?? '',
          onClose,
          onSaved,
        })
  }
  const props = { namespace: form.namespace, workspaceName: form.ownerLabel, onClose }
  if (form.mode === 'create') {
    return configuration.renderAgentCreator?.({
      ...props,
      ownerOptions: form.ownerOptions,
      onCreated: onSaved,
    })
  }
  return form.teamId
    ? configuration.renderAgentEditor?.({ ...props, agent: { teamId: form.teamId }, onSaved })
    : null
}
