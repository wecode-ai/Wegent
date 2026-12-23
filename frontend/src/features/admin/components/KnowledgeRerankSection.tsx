// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

import { adminApis } from '@/apis/admin'
import type {
  ApprovedKnowledgeRerankModel,
  AvailableKnowledgeRerankModel,
  KnowledgeRerankModelRef,
  KnowledgeRerankPolicyResponse,
} from '@/apis/admin'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'

type ModelRow = KnowledgeRerankModelRef & {
  approved: boolean
  approval_valid: boolean
  usable: boolean
  reason?: string | null
}

function modelKey(model: KnowledgeRerankModelRef): string {
  return `${model.id}:${model.namespace}:${model.name}`
}

function modelLabel(model: KnowledgeRerankModelRef): string {
  const displayName = model.display_name?.trim()
  const reference = `${model.namespace}/${model.name}`
  return displayName ? `${displayName} (${reference})` : reference
}

function mergeModelRows(response: KnowledgeRerankPolicyResponse): ModelRow[] {
  const rows: ModelRow[] = response.available_models.map(
    (model: AvailableKnowledgeRerankModel) => ({
      id: model.id,
      name: model.name,
      namespace: model.namespace,
      display_name: model.display_name,
      approved: model.approved,
      approval_valid: model.approval_valid,
      usable: model.usable,
      reason: model.reason,
    })
  )
  const byId = new Set(rows.map(row => row.id))
  response.approved_models.forEach((model: ApprovedKnowledgeRerankModel) => {
    if (byId.has(model.id)) return
    rows.push({
      id: model.id,
      name: model.name,
      namespace: model.namespace,
      display_name: model.display_name,
      approved: true,
      approval_valid: model.valid,
      usable: false,
      reason: model.reason || 'missing',
    })
  })
  return rows.sort((a, b) => modelKey(a).localeCompare(modelKey(b)))
}

function reasonLabel(reason: string | null | undefined, t: (key: string) => string): string {
  if (!reason) return ''
  const key = `system_config.knowledge_rerank_reason_${reason}`
  const translated = t(key)
  return translated === key ? t('system_config.knowledge_rerank_reason_unavailable') : translated
}

export function KnowledgeRerankSection() {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const [expanded, setExpanded] = useState(false)
  const [activated, setActivated] = useState(false)
  const [response, setResponse] = useState<KnowledgeRerankPolicyResponse | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [saving, setSaving] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [approvedIds, setApprovedIds] = useState<Set<number>>(new Set())
  const [defaultKey, setDefaultKey] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoadState('loading')
    try {
      const result = await adminApis.getKnowledgeRerankPolicy()
      setResponse(result)
      setEnabled(result.enabled)
      setApprovedIds(new Set(result.approved_models.map(model => model.id)))
      setDefaultKey(result.default_model ? modelKey(result.default_model) : null)
      setLoadState('ready')
    } catch {
      setLoadState('error')
    }
  }, [])

  useEffect(() => {
    if (activated) void load()
  }, [activated, load])

  const rows = useMemo(() => (response ? mergeModelRows(response) : []), [response])
  const approvedRows = useMemo(
    () => rows.filter(row => approvedIds.has(row.id)),
    [approvedIds, rows]
  )
  const defaultRow = useMemo(
    () => rows.find(row => modelKey(row) === defaultKey) ?? null,
    [defaultKey, rows]
  )

  const toggleExpanded = () => {
    if (!expanded) setActivated(true)
    setExpanded(value => !value)
  }

  const toggleApproval = (model: ModelRow, checked: boolean) => {
    setApprovedIds(current => {
      const next = new Set(current)
      if (checked) next.add(model.id)
      else next.delete(model.id)
      return next
    })
    if (!checked && defaultKey === modelKey(model)) {
      setDefaultKey(null)
    }
  }

  const save = async () => {
    if (!response) return
    if (enabled && (!defaultKey || !defaultRow || !approvedIds.has(defaultRow.id))) {
      toast({
        title: t('system_config.knowledge_rerank_default_required'),
        variant: 'destructive',
      })
      return
    }
    const approvedModels = approvedRows.map(row => ({
      id: row.id,
      name: row.name,
      namespace: row.namespace,
    }))
    const defaultModel =
      defaultRow && approvedIds.has(defaultRow.id)
        ? {
            id: defaultRow.id,
            name: defaultRow.name,
            namespace: defaultRow.namespace,
          }
        : null
    setSaving(true)
    try {
      const result = await adminApis.updateKnowledgeRerankPolicy({
        enabled,
        default_model: defaultModel,
        approved_models: approvedModels,
        expected_version: response.version,
      })
      setResponse(result)
      setEnabled(result.enabled)
      setApprovedIds(new Set(result.approved_models.map(model => model.id)))
      setDefaultKey(result.default_model ? modelKey(result.default_model) : null)
      setLoadState('ready')
      toast({ title: t('system_config.knowledge_rerank_saved') })
    } catch {
      toast({
        title: t('system_config.knowledge_rerank_save_failed'),
        variant: 'destructive',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="mb-4 rounded-xl border border-border overflow-hidden">
      <button
        type="button"
        data-testid="knowledge-rerank-toggle"
        aria-expanded={expanded}
        className="flex min-h-11 w-full items-center justify-between bg-surface/80 p-4 text-left hover:bg-surface transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        onClick={toggleExpanded}
      >
        <div>
          <h3 className="text-sm font-semibold text-text-primary">
            {t('system_config.knowledge_rerank_title')}
          </h3>
        </div>
        {expanded ? (
          <ChevronDown className="h-4 w-4 text-text-muted" />
        ) : (
          <ChevronRight className="h-4 w-4 text-text-muted" />
        )}
      </button>
      {activated && (
        <div
          className={cn(
            'px-4 pb-4 pt-4 space-y-4 bg-white dark:bg-gray-900',
            !expanded && 'hidden'
          )}
        >
          <p className="text-sm text-text-muted">
            {t('system_config.knowledge_rerank_description')}
          </p>
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-text-primary">
            {t('system_config.knowledge_rerank_trust_notice')}
          </p>
          {loadState === 'loading' && (
            <p role="status" className="text-sm text-text-muted">
              {t('system_config.knowledge_rerank_loading')}
            </p>
          )}
          {loadState === 'error' && (
            <div className="space-y-2">
              <p className="text-sm text-warning">
                {t('system_config.knowledge_rerank_load_failed')}
              </p>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid="knowledge-rerank-retry"
                onClick={() => void load()}
              >
                {t('common:actions.retry')}
              </Button>
            </div>
          )}
          {loadState === 'ready' && response && (
            <div className="space-y-4">
              <div className="flex min-h-11 items-center gap-3">
                <Switch
                  id="knowledge-rerank-enabled"
                  data-testid="knowledge-rerank-enabled"
                  checked={enabled}
                  disabled={saving}
                  onCheckedChange={setEnabled}
                  aria-label={t('system_config.knowledge_rerank_enabled')}
                />
                <label
                  htmlFor="knowledge-rerank-enabled"
                  className="text-sm font-medium text-text-primary"
                >
                  {t('system_config.knowledge_rerank_enabled')}
                </label>
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="knowledge-rerank-default-model"
                  className="text-sm font-medium text-text-primary"
                >
                  {t('system_config.knowledge_rerank_default_model')}
                </label>
                <select
                  id="knowledge-rerank-default-model"
                  data-testid="knowledge-rerank-default-model"
                  className="min-h-11 w-full rounded-md border border-border bg-background px-2 text-sm"
                  value={defaultKey ?? ''}
                  disabled={saving}
                  onChange={event => setDefaultKey(event.target.value || null)}
                >
                  <option value="">
                    {t('system_config.knowledge_rerank_default_model_placeholder')}
                  </option>
                  {approvedRows.map(row => (
                    <option key={modelKey(row)} value={modelKey(row)}>
                      {modelLabel(row)}
                    </option>
                  ))}
                  {defaultKey && !approvedRows.some(row => modelKey(row) === defaultKey) && (
                    <option value={defaultKey}>
                      {response.default_model ? modelLabel(response.default_model) : defaultKey}
                    </option>
                  )}
                </select>
                {response.default_model && !response.default_model_valid && (
                  <p className="text-xs text-warning">
                    {t('system_config.knowledge_rerank_default_invalid')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <div className="text-sm font-medium text-text-primary">
                  {t('system_config.knowledge_rerank_approved_scope')}
                </div>
                {rows.length === 0 ? (
                  <p className="text-sm text-text-muted">
                    {t('system_config.knowledge_rerank_no_models')}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {rows.map(row => {
                      const checked = approvedIds.has(row.id)
                      return (
                        <div
                          key={row.id}
                          className="flex items-start gap-3 rounded-md border border-border p-3"
                        >
                          <Checkbox
                            data-testid={`knowledge-rerank-model-${row.id}`}
                            aria-label={modelLabel(row)}
                            checked={checked}
                            disabled={saving || (!row.usable && !checked)}
                            onCheckedChange={value => toggleApproval(row, value === true)}
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="text-sm font-medium text-text-primary break-all">
                              {modelLabel(row)}
                            </div>
                            {!row.usable && (
                              <div className="text-xs text-warning">
                                {reasonLabel(row.reason, t)}
                              </div>
                            )}
                            {checked && !row.approval_valid && (
                              <div className="text-xs text-warning">
                                {t('system_config.knowledge_rerank_needs_reapproval')}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <Button
                type="button"
                variant="primary"
                className="min-h-11"
                disabled={saving}
                data-testid="save-knowledge-rerank-policy"
                onClick={() => void save()}
              >
                {saving
                  ? t('system_config.knowledge_rerank_saving')
                  : t('system_config.knowledge_rerank_save')}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
