// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from 'react'
import type { CollaborationLocale } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import {
  CollaborationTemplateStore,
  TemplateDialog,
  templateMessages,
  useRequestedTemplate,
  browserTemplatePersistence,
  createCollaborationTemplateRemote,
} from '@wegent/collaboration/templates'
import { createHttpClient } from '@/api/http'
import { getRuntimeConfig } from '@/config/runtime'

export function useCollaborationTemplates(
  cloudConnection: CloudConnectionContextValue,
  userId: number,
  locale: CollaborationLocale,
  authenticated: boolean
) {
  const templateOwnerId =
    cloudConnection.user?.id && cloudConnection.user.id > 0 ? cloudConnection.user.id : userId
  const templateBackend = cloudConnection.apiBaseUrl ?? getRuntimeConfig().apiBaseUrl
  const templateScope = `${templateBackend}:${cloudConnection.user?.id ? 'account' : 'local'}:${templateOwnerId}`
  const templateStore = useMemo(
    () =>
      new CollaborationTemplateStore({
        scope: templateScope,
        ownerId: templateOwnerId,
        persistence: browserTemplatePersistence(templateScope, localStorage),
        remote: cloudConnection.isConnected
          ? createCollaborationTemplateRemote(
              createHttpClient({
                baseUrl: templateBackend,
                getToken: () => cloudConnection.token,
                redirectOnUnauthorized: false,
              })
            )
          : undefined,
      }),
    [
      templateBackend,
      templateOwnerId,
      templateScope,
      cloudConnection.isConnected,
      cloudConnection.token,
    ]
  )
  const [key, resumeTemplate] = useState<string>()
  const request = useRequestedTemplate(templateStore, authenticated ? key : undefined, locale)
  const clear = () => resumeTemplate(undefined)
  const m = templateMessages[locale]
  return {
    templateScope,
    templateBackend,
    templateStore,
    resumeTemplate,
    projectTemplateRequest: request.data && { ...request.data, onHandled: clear },
    requestError: request.error ? (
      <TemplateDialog title={m.title} closeLabel={m.close} onClose={clear}>
        <p role="alert">{m.requestUnavailable}</p>
        <Button
          variant="outline"
          type="button"
          data-testid="template-request-retry"
          onClick={() => void request.refresh()}
        >
          {m.retry}
        </Button>
      </TemplateDialog>
    ) : null,
  }
}
