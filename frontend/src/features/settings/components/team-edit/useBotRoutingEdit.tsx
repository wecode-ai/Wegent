// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { lazy, Suspense, useCallback, useRef } from 'react'
import type { UpdateBotRequest } from '@/apis/bots'
import type { Bot } from '@/types/api'
import type { RunnerModelIdentity } from '@wegent/collaboration'

const BotRoutingFields = lazy(() => import('./BotRoutingFields'))

export function useBotRoutingEdit(
  bot: Bot | null | undefined,
  shell: string | undefined,
  testId: string,
  readOnly = false
) {
  const readChanges = useRef<() => UpdateBotRequest>(null)
  const active = Boolean(bot?.execution_policy && bot.model_policy)
  const runtime: RunnerModelIdentity['runtime'] =
    shell === 'Codex' ? 'codex' : shell === 'ACP' ? 'acp' : 'claude_code'
  const buildUpdate = useCallback(
    (request: UpdateBotRequest) => {
      if (!active) return request
      // The legacy controls can hold an old modelRef even when a policy is active.
      const update = { ...request }
      delete update.agent_config
      delete update.model_id
      delete update.secondary_model_id
      delete update.secondary_model_name
      delete update.secondary_model_namespace
      if (update.shell_name === bot?.shell_name) delete update.shell_name
      return { ...update, ...readChanges.current?.() }
    },
    [active, bot?.shell_name]
  )

  const fields =
    active && bot ? (
      <Suspense fallback={null}>
        <BotRoutingFields
          key={bot.id + ':' + runtime}
          bot={bot}
          runtime={runtime}
          testId={testId}
          readOnly={readOnly}
          readChanges={readChanges}
        />
      </Suspense>
    ) : null
  return { active, fields, buildUpdate }
}
