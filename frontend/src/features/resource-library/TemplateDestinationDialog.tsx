// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react'
import { useRouter } from 'next/navigation'
import type { CollaborationLocale } from '@wegent/collaboration'
import {
  TemplateDestinationDialog as SharedTemplateDestinationDialog,
  templateIdentity,
  type TemplateRecord,
} from '@wegent/collaboration/templates'
import apiClient from '@/apis/client'
import { createWebSharedWorkspaceApi } from '@/features/collaboration/shared-api'
import { webProjectAgentConfigurationHost } from '@/features/collaboration/ProjectAgentConfigurationHost'
import { canOpenProject, collaborationLocationPath } from '@/features/collaboration/routes'

export function TemplateDestinationDialog({
  record,
  locale,
  ownerId,
  onClose,
}: {
  record: TemplateRecord
  locale: CollaborationLocale
  ownerId: number
  onClose(): void
}) {
  const router = useRouter()
  const api = useMemo(() => createWebSharedWorkspaceApi(apiClient), [])
  return (
    <SharedTemplateDestinationDialog
      record={record}
      api={api}
      canOpenProject={canOpenProject}
      agentConfiguration={webProjectAgentConfigurationHost}
      locale={locale}
      currentUserId={ownerId}
      onClose={onClose}
      onCreate={() => {
        router.push(`/collaboration?template=${encodeURIComponent(templateIdentity(record))}`)
      }}
      onApplied={project => {
        onClose()
        router.push(
          collaborationLocationPath({
            platformView: 'spaces',
            workspaceId: project.workspace_id ?? null,
            workspaceView: 'projects',
            projectId: project.id,
            projectView: 'board',
            issueId: null,
          })
        )
      }}
    />
  )
}
