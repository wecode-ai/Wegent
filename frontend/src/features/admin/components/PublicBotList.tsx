// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useMemo, useState } from 'react'
import { Bot, Loader2 } from 'lucide-react'
import { adminApis, type AdminPublicBot } from '@/apis/admin'
import { SelectField } from '@/components/common/SelectField'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { SelectItem } from '@/components/ui/select'
import { KnowledgeBaseMultiSelector } from '@/features/settings/components/knowledge/KnowledgeBaseMultiSelector'
import { useTranslation } from '@/hooks/useTranslation'
import { useScopedResource } from '@/hooks/useScopedResource'
import type { KnowledgeBaseDefaultRef } from '@/types/api'
import PublicConfigList, { ConfigEditor, type EditorProps } from './PublicConfigList'

const organizationSources: 'organization'[] = ['organization']
const none = '__none__'
const loadGhosts = (signal: AbortSignal) => adminApis.getPublicGhosts(1, 100, signal)
const loadShells = (signal: AbortSignal) => adminApis.getPublicShells(1, 100, signal)
const loadModels = (signal: AbortSignal) => adminApis.getPublicModels(1, 100, undefined, signal)

function readSpec(config?: Record<string, unknown> | null): Record<string, unknown> {
  const spec = config?.spec
  return spec && typeof spec === 'object' && !Array.isArray(spec)
    ? (spec as Record<string, unknown>)
    : {}
}

function refName(ref: unknown) {
  if (typeof ref === 'string') return ref
  return ref && typeof ref === 'object' && 'name' in ref && typeof ref.name === 'string'
    ? ref.name
    : ''
}

type ResourceOption = {
  id: number
  name: string
  namespace: string
  display_name: string | null
  is_active: boolean
}
function useOptions<T extends ResourceOption>(
  load: (signal: AbortSignal) => Promise<{ items: T[] }>,
  isCurrent: () => boolean
) {
  const catalog = useScopedResource(load, isCurrent)
  const options = useMemo(
    () =>
      catalog.data?.items
        .filter(item => item.is_active)
        .map(item => (
          <SelectItem key={item.id} value={item.name}>
            {item.display_name || item.name}
            {item.namespace !== 'default' && (
              <span className="text-text-muted ml-1">({item.namespace})</span>
            )}
          </SelectItem>
        )),
    [catalog.data]
  )
  return { ...catalog, options }
}

function BotEditor(props: EditorProps<AdminPublicBot>) {
  const { t } = useTranslation('admin')
  const { editing, isCurrent } = props
  const [refs, setRefs] = useState<KnowledgeBaseDefaultRef[]>(
    editing?.default_knowledge_base_refs ?? []
  )
  const ghosts = useOptions(loadGhosts, isCurrent)
  const shells = useOptions(loadShells, isCurrent)
  const models = useOptions(loadModels, isCurrent)
  const shellTypes = useMemo(() => {
    const byName = new Map<string, string | null>()
    for (const shell of shells.data?.items ?? []) {
      if (shell.is_active && !byName.has(shell.name)) byName.set(shell.name, shell.shell_type)
    }
    return byName
  }, [shells.data])
  function isDify(name: string) {
    const original = editing?.shell_name ? shellTypes.get(editing.shell_name) : null
    return (shellTypes.get(name) ?? (name === 'Dify' ? 'Dify' : original)) === 'Dify'
  }
  function knowledgeBindings(config?: Record<string, unknown>) {
    return { default_knowledge_base_refs: isDify(refName(readSpec(config).shellRef)) ? [] : refs }
  }

  return (
    <ConfigEditor
      {...props}
      editDescription={t('public_bots.edit_description')}
      create={data => props.create({ ...data, ...knowledgeBindings(data.json) })}
      update={(id, data) => props.update(id, { ...data, ...knowledgeBindings(data.json) })}
    >
      {(config, change) => {
        const spec = readSpec(config)
        return (
          <>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {(
                [
                  ['ghost', ghosts],
                  ['shell', shells],
                  ['model', models],
                ] as const
              ).map(([kind, catalog]) => {
                const id = (editing ? 'edit-' : '') + kind
                const key = kind + 'Ref'
                function choose(value: string) {
                  if (!config) return
                  const next = { ...spec }
                  if (value === none) delete next[key]
                  else next[key] = { name: value, namespace: 'default' }
                  change({ ...config, spec: next })
                  if (kind === 'shell' && shellTypes.get(value) === 'Dify') setRefs([])
                }
                return (
                  <div key={kind} className="space-y-2">
                    <Label htmlFor={id}>{t('public_bots.form.' + kind)}</Label>
                    {catalog.status === 'loading' ? (
                      <div className="flex items-center">
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        {t('common.loading')}
                      </div>
                    ) : catalog.status === 'failed' ? (
                      <div role="alert">
                        {t('public_' + kind + 's.errors.load_failed')}
                        <Button
                          variant="outline"
                          data-testid={'bot-retry-' + kind}
                          onClick={catalog.reload}
                        >
                          {t('common:actions.retry')}
                        </Button>
                      </div>
                    ) : (
                      <SelectField
                        id={id}
                        data-testid={'bot-' + id}
                        value={refName(spec[key]) || none}
                        onValueChange={choose}
                        placeholder={t('public_bots.form.' + kind + '_placeholder')}
                      >
                        <SelectItem value={none}>
                          {t('public_bots.form.' + kind + '_none')}
                        </SelectItem>
                        {catalog.options}
                      </SelectField>
                    )}
                  </div>
                )
              })}
            </div>
            {(!refName(spec.shellRef) || shells.status !== 'loading') &&
              !isDify(refName(spec.shellRef)) && (
                <div className="space-y-2">
                  <Label>{t('common:bot.default_knowledge_bases')}</Label>
                  <KnowledgeBaseMultiSelector
                    value={refs}
                    onChange={setRefs}
                    allowedSources={organizationSources}
                  />
                </div>
              )}
          </>
        )
      }}
    </ConfigEditor>
  )
}

export default function PublicBotList() {
  return (
    <PublicConfigList
      resource="bot"
      icon={Bot}
      list={adminApis.getPublicBots}
      create={adminApis.createPublicBot}
      update={adminApis.updatePublicBot}
      remove={adminApis.deletePublicBot}
      editor={BotEditor}
      summary={bot =>
        [
          bot.ghost_name && 'Ghost: ' + bot.ghost_name,
          bot.shell_name && 'Shell: ' + bot.shell_name,
          bot.model_name && 'Model: ' + bot.model_name,
        ]
          .filter(Boolean)
          .join(' * ')
      }
    />
  )
}
