// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useImperativeHandle, useMemo, useState, type Ref } from 'react'
import { createModelApi } from '@wegent/chat-core/model-api'
import {
  AgentModelFields,
  RunnerUiContext,
  useAgentRouting,
  type RunnerCatalogApi,
  type RunnerEnvironment,
  type RunnerModelIdentity,
} from '@wegent/collaboration'
import type { UpdateBotRequest } from '@/apis/bots'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { apiClient } from '@/apis/client'
import { useTranslation } from '@/hooks/useTranslation'
import type { Bot } from '@/types/api'

interface Props {
  bot: Bot
  runtime: RunnerModelIdentity['runtime']
  testId: string
  readOnly: boolean
  readChanges: Ref<() => UpdateBotRequest>
}

export default function BotRoutingFields(props: Props) {
  const { t } = useTranslation('common')
  return (
    <RunnerUiContext.Provider value={{ t }}>
      <ModelFields {...props} />
    </RunnerUiContext.Provider>
  )
}

function ModelFields({ bot, runtime, testId, readOnly, readChanges }: Props) {
  const { t } = useTranslation('settings')
  const deviceId = bot.execution_policy?.environment_id
  const api = useMemo<RunnerCatalogApi>(
    () => ({
      listEnvironments: async () =>
        deviceId
          ? apiClient.get<RunnerEnvironment[]>(
              '/v1/resources/execution-environments?device_id=' + encodeURIComponent(deviceId)
            )
          : [],
      listNativeModels: async environment => environment,
      listModels: async () => (await createModelApi(apiClient).listModels()).data,
    }),
    [deviceId]
  )
  const routing = useAgentRouting(api, runtime, undefined, { defer: true })
  const [useSavedPolicy, setUseSavedPolicy] = useState(false)
  const [initialized, setInitialized] = useState(false)
  if (!initialized) {
    setInitialized(true)
    routing.load(bot.execution_policy ?? undefined, bot.model_policy ?? undefined)
  }
  useImperativeHandle(readChanges, () => () => {
    if (!routing.changed) {
      if (!useSavedPolicy || readOnly) return {}
      return {
        rebind_model: true,
        execution_policy: bot.execution_policy,
        model_policy: bot.model_policy,
      }
    }
    if (!routing.valid) throw new Error(t('common:bot.errors.model_not_available_for_shell'))
    return {
      rebind_model: true,
      execution_policy: routing.executionPolicy,
      model_policy: routing.modelPolicy,
    }
  })
  const legacy = bot.agent_config?.bind_model
  const saved = bot.model_policy?.model?.cloud_model
  const conflict = legacy
    ? legacy !== saved?.name ||
      (bot.agent_config.bind_model_namespace || 'default') !== saved?.namespace ||
      (bot.agent_config.bind_model_type && bot.agent_config.bind_model_type !== saved?.type)
    : bot.has_legacy_model_ref
  return (
    <div className="space-y-2">
      {!routing.activated ? (
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="min-w-0 break-words">
            {saved?.name ||
              bot.model_policy?.model?.model_id ||
              t('common:workbench.runner_user_select')}
          </span>
          {!readOnly && (
            <Button variant="outline" type="button" data-testid={testId} onClick={routing.activate}>
              {t('bot.change_policy_model')}
            </Button>
          )}
        </div>
      ) : (
        <AgentModelFields
          routing={routing}
          disabled={readOnly}
          prefix={testId}
          testId={testId}
          canEditEnvironment={false}
        />
      )}
      {Boolean(conflict) && (
        <p role="status" className="text-sm text-text-secondary">
          {legacy ? t('bot.policy_conflict', { name: String(legacy) }) : t('bot.legacy_model_ref')}
        </p>
      )}
      {Boolean(conflict) && !readOnly && !routing.changed && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            data-testid={testId + '-use-policy'}
            checked={useSavedPolicy}
            onCheckedChange={checked => setUseSavedPolicy(checked === true)}
          />
          {t('bot.use_saved_policy')}
        </label>
      )}
      {routing.error && (
        <div role="alert">
          {routing.error}
          <Button
            variant="outline"
            type="button"
            data-testid={testId + '-retry'}
            onClick={() => routing.reloadEnvironments()}
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      )}
      {routing.activated &&
        !routing.error &&
        !routing.cloudError &&
        routing.model &&
        !routing.loading &&
        !routing.nativeLoading &&
        !routing.cloudRefreshing &&
        !routing.modelAvailable && (
          <p role="status" className="text-sm text-text-secondary">
            {t('bot.policy_not_listed')}
          </p>
        )}
    </div>
  )
}
