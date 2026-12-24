// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

import { getKnowledgeRerankOptions } from '@/apis/knowledge'
import type { TeamKnowledgeRerankOptions } from '@/apis/knowledge'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { TeamKnowledgeRerankPolicy } from '@/types/api'

interface Props {
  policy: TeamKnowledgeRerankPolicy
  onChange: (policy: TeamKnowledgeRerankPolicy) => void
  disabled?: boolean
}

function refKey(ref: { name: string; namespace: string } | null | undefined): string {
  if (!ref) return ''
  return `${ref.namespace || 'default'}/${ref.name}`
}

function optionLabel(model: {
  name: string
  namespace: string
  display_name?: string | null
}): string {
  const reference = `${model.namespace || 'default'}/${model.name}`
  const displayName = model.display_name?.trim()
  return displayName ? `${displayName} (${reference})` : reference
}

export function KnowledgeRerankSection({ policy, onChange, disabled = false }: Props) {
  const { t } = useTranslation('settings')
  const [expanded, setExpanded] = useState(false)
  const [activated, setActivated] = useState(false)
  const [options, setOptions] = useState<TeamKnowledgeRerankOptions | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')

  const load = useCallback(async () => {
    setLoadState('loading')
    try {
      setOptions(await getKnowledgeRerankOptions())
      setLoadState('ready')
    } catch {
      setLoadState('error')
    }
  }, [])

  useEffect(() => {
    if (activated) void load()
  }, [activated, load])

  const selectedRefKey = refKey(policy.modelRef)
  const storedReference = useMemo(
    () =>
      options?.models.some(model => refKey(model) === selectedRefKey)
        ? selectedRefKey
        : selectedRefKey,
    [options, selectedRefKey]
  )
  const defaultModelText = useMemo(() => {
    if (!options) return ''
    if (!options.system_enabled) return t('team.knowledge_rerank.system_disabled')
    if (options.default_model && options.default_model_valid) {
      return t('team.knowledge_rerank.inherits_model', {
        model: optionLabel(options.default_model),
      })
    }
    return t('team.knowledge_rerank.system_model_unavailable')
  }, [options, t])

  const toggleExpanded = () => {
    if (!expanded) setActivated(true)
    setExpanded(value => !value)
  }

  const setMode = (mode: TeamKnowledgeRerankPolicy['mode']) => {
    if (mode === 'override') {
      const first =
        options?.models.find(model => refKey(model) === selectedRefKey) ?? options?.models[0]
      onChange({
        mode,
        modelRef: first ? { name: first.name, namespace: first.namespace } : null,
      })
      return
    }
    onChange({ mode, modelRef: null })
  }

  const modeSummary = t(`team.knowledge_rerank.modes.${policy.mode}`)

  return (
    <section className="space-y-2 rounded-lg border border-border p-4">
      <button
        type="button"
        data-testid="team-knowledge-rerank-toggle"
        aria-expanded={expanded}
        className="flex min-h-11 w-full items-center justify-between text-left"
        onClick={toggleExpanded}
      >
        <div>
          <div className="text-sm font-medium text-text-primary">
            {t('team.knowledge_rerank.title')}
          </div>
          <div className="text-xs text-text-muted">{modeSummary}</div>
        </div>
        {expanded ? (
          <ChevronDown className="h-4 w-4 text-text-muted" />
        ) : (
          <ChevronRight className="h-4 w-4 text-text-muted" />
        )}
      </button>
      {activated && (
        <div className={expanded ? 'space-y-3' : 'hidden'}>
          <p className="text-xs text-text-muted">{t('team.knowledge_rerank.description')}</p>
          {loadState === 'loading' && (
            <p role="status" className="text-sm text-text-muted">
              {t('team.knowledge_rerank.loading')}
            </p>
          )}
          {loadState === 'error' && (
            <div className="space-y-2">
              <p className="text-sm text-warning">{t('team.knowledge_rerank.load_failed')}</p>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid="team-knowledge-rerank-retry"
                onClick={() => void load()}
              >
                {t('common:actions.retry')}
              </Button>
            </div>
          )}
          {loadState === 'ready' && options && (
            <div className="space-y-3">
              <select
                data-testid="team-knowledge-rerank-mode"
                aria-label={t('team.knowledge_rerank.mode')}
                className="min-h-11 w-full rounded-md border border-border bg-background px-2 text-sm"
                value={policy.mode}
                disabled={disabled}
                onChange={event => setMode(event.target.value as TeamKnowledgeRerankPolicy['mode'])}
              >
                <option value="inherit">{t('team.knowledge_rerank.modes.inherit')}</option>
                <option value="disabled">{t('team.knowledge_rerank.modes.disabled')}</option>
                <option value="override">{t('team.knowledge_rerank.modes.override')}</option>
              </select>
              {policy.mode === 'inherit' && (
                <p
                  className={
                    options.system_enabled && options.default_model_valid
                      ? 'text-xs text-text-muted'
                      : 'text-xs text-warning'
                  }
                >
                  {defaultModelText}
                </p>
              )}
              {policy.mode === 'disabled' && (
                <p className="text-xs text-text-muted">
                  {t('team.knowledge_rerank.disabled_hint')}
                </p>
              )}
              {policy.mode === 'override' && (
                <div className="space-y-2">
                  <select
                    data-testid="team-knowledge-rerank-model"
                    aria-label={t('team.knowledge_rerank.model')}
                    className="min-h-11 w-full rounded-md border border-border bg-background px-2 text-sm"
                    value={selectedRefKey}
                    disabled={disabled}
                    onChange={event => {
                      const selected = options.models.find(
                        model => refKey(model) === event.target.value
                      )
                      onChange({
                        mode: 'override',
                        modelRef: selected
                          ? { name: selected.name, namespace: selected.namespace }
                          : null,
                      })
                    }}
                  >
                    <option value="">{t('team.knowledge_rerank.model_placeholder')}</option>
                    {options.models.map(model => (
                      <option key={refKey(model)} value={refKey(model)}>
                        {optionLabel(model)}
                      </option>
                    ))}
                    {storedReference &&
                      !options.models.some(model => refKey(model) === storedReference) && (
                        <option value={storedReference}>
                          {t('team.knowledge_rerank.unavailable_model', {
                            model: storedReference,
                          })}
                        </option>
                      )}
                  </select>
                  {(!policy.modelRef ||
                    !options.models.some(model => refKey(model) === selectedRefKey)) && (
                    <p className="text-xs text-warning">
                      {policy.modelRef
                        ? t('team.knowledge_rerank.stored_unavailable')
                        : t('team.knowledge_rerank.model_required')}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
