// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Building2, Clock3, Database, Loader2, Plus, User, Users, XIcon } from 'lucide-react'
import type { TFunction } from 'i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  getCompanyLevelSource,
  getKnowledgeLevelSources,
} from '@/features/knowledge/knowledgeLevelSources'
import { useTranslation } from '@/hooks/useTranslation'
import { useUser } from '@/features/common/UserContext'
import { useKnowledgeCatalog } from '@/features/knowledge/useKnowledgeCatalog'
import { KnowledgeBaseIcon } from '@/features/knowledge/document/components/KnowledgeBaseIcon'
import {
  KnowledgeBaseCategoryFilter,
  type KnowledgeBaseCategory,
} from '@/features/knowledge/document/components/KnowledgeBaseCategoryFilter'
import { useAdvancedKnowledgeMode } from '@/features/knowledge/document/hooks/useAdvancedKnowledgeMode'
import { formatDocumentCount } from '@/lib/i18n-helpers'
import { cn } from '@/lib/utils'
import type { KnowledgeBaseDefaultRef } from '@/types/api'
import {
  KnowledgeBaseOption,
  KnowledgeBaseOptionSource,
  toCatalogKnowledgeBaseOption,
  useKnowledgeBindingValidation,
  type KnowledgeBindingValidation,
  useKnowledgeBaseOptions,
} from '../../hooks/useKnowledgeBaseOptions'

interface KnowledgeBaseMultiSelectorProps {
  value: KnowledgeBaseDefaultRef[]
  onChange: (value: KnowledgeBaseDefaultRef[]) => void
  disabled?: boolean
  allowedSources?: KnowledgeBaseOptionSource[]
  allowedGroupNamespaces?: string[]
  helperText?: string | null
  bindingValidation?: KnowledgeBindingValidation
}

interface GroupedKnowledgeBaseOption {
  option: KnowledgeBaseOption
  group: KnowledgeBaseOptionSource
  headerKey: string
  headerLabel: string
}

function formatUpdatedAt(value: string): string {
  if (!value) {
    return ''
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }

  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')

  return `${year}-${month}-${day} ${hours}:${minutes}`
}

function matchesSearch(option: KnowledgeBaseOption, search: string): boolean {
  const normalizedSearch = search.trim().toLowerCase()
  if (!normalizedSearch) {
    return true
  }

  return option.name.toLowerCase().includes(normalizedSearch)
}

function getSourceIcon(source: KnowledgeBaseOptionSource) {
  switch (source) {
    case 'personal':
      return User
    case 'group':
      return Users
    case 'organization':
      return Building2
  }
}

function getSourceLabel(source: KnowledgeBaseOptionSource, t: TFunction) {
  switch (source) {
    case 'personal':
      return t('common:bot.default_knowledge_bases_source_personal', '个人')
    case 'group':
      return t('common:bot.default_knowledge_bases_source_group', '群组')
    case 'organization':
      return t('common:bot.default_knowledge_bases_source_organization', '公司')
  }
}

function getGroupTitle(source: KnowledgeBaseOptionSource, t: TFunction) {
  switch (source) {
    case 'personal':
      return t('common:bot.default_knowledge_bases_group_personal', '个人知识库')
    case 'group':
      return t('common:bot.default_knowledge_bases_group_group', '群组知识库')
    case 'organization':
      return t('common:bot.default_knowledge_bases_group_organization', '公司知识库')
  }
}

function buildFallbackOption(item: KnowledgeBaseDefaultRef): KnowledgeBaseOption {
  return {
    id: item.id,
    name: item.name,
    description: null,
    namespace: 'default',
    documentCount: 0,
    updatedAt: '',
    groupName: 'Personal',
    source: 'personal',
    isShared: false,
  }
}

function groupAvailableKnowledgeBases(
  availableItems: KnowledgeBaseOption[],
  t: TFunction
): GroupedKnowledgeBaseOption[] {
  const grouped: GroupedKnowledgeBaseOption[] = []
  const groupItemsByName = new Map<string, KnowledgeBaseOption[]>()

  for (const item of availableItems) {
    if (item.source !== 'group') {
      continue
    }

    const groupName = item.groupName || item.namespace
    if (!groupItemsByName.has(groupName)) {
      groupItemsByName.set(groupName, [])
    }
    groupItemsByName.get(groupName)?.push(item)
  }

  grouped.push(
    ...availableItems
      .filter(item => item.source === 'personal')
      .map(item => ({
        option: item,
        group: 'personal' as const,
        headerKey: 'personal',
        headerLabel: getGroupTitle('personal', t),
      }))
  )

  for (const groupName of Array.from(groupItemsByName.keys()).sort()) {
    const items = groupItemsByName.get(groupName) ?? []
    grouped.push(
      ...items.map(item => ({
        option: item,
        group: 'group' as const,
        headerKey: `group-${groupName}`,
        headerLabel: `${getGroupTitle('group', t)} - ${groupName}`,
      }))
    )
  }

  grouped.push(
    ...availableItems
      .filter(item => item.source === 'organization')
      .map(item => ({
        option: item,
        group: 'organization' as const,
        headerKey: 'organization',
        headerLabel: getGroupTitle('organization', t),
      }))
  )

  return grouped
}

interface KnowledgeBaseOptionRowProps {
  item: KnowledgeBaseOption
  disabled: boolean
  selected?: boolean
  onSelect: (item: KnowledgeBaseOption) => void
  t: TFunction
}

function KnowledgeBaseOptionRow({
  item,
  disabled,
  selected,
  onSelect,
  t,
}: KnowledgeBaseOptionRowProps) {
  const SourceIcon = getSourceIcon(item.source)
  const updatedAt = formatUpdatedAt(item.updatedAt)
  const documentText = formatDocumentCount(item.documentCount || 0, t)

  return (
    <div
      className={cn(
        'cursor-pointer border-b border-border px-4 py-3 transition-colors last:border-b-0',
        disabled ? 'cursor-not-allowed opacity-70' : 'hover:bg-muted'
      )}
      onClick={() => {
        if (!disabled) {
          onSelect(item)
        }
      }}
      role="button"
      aria-disabled={disabled}
      tabIndex={0}
      onKeyDown={event => {
        if (disabled) {
          return
        }

        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(item)
        }
      }}
      data-testid={`default-knowledge-base-option-${item.id}`}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <KnowledgeBaseIcon kbType={item.kbType} className="h-4 w-4 flex-shrink-0 text-primary" />
          <span className="text-sm font-medium text-text-primary">{item.name}</span>
          <Badge variant="info" size="sm" className="gap-1">
            <SourceIcon className="h-3 w-3" />
            {getSourceLabel(item.source, t)}
          </Badge>
          {item.source === 'group' && item.groupName ? (
            <Badge variant="secondary" size="sm">
              {item.groupName}
            </Badge>
          ) : null}
          {item.isShared ? (
            <Badge variant="secondary" size="sm">
              {t('common:bot.default_knowledge_bases_source_shared', '共享')}
            </Badge>
          ) : null}
          <Badge variant="secondary" size="sm">
            {selected ? t('knowledge:picker.alreadySelected') : documentText}
          </Badge>
        </div>

        {item.description ? (
          <div className="pl-6 text-xs text-text-secondary line-clamp-2">{item.description}</div>
        ) : null}

        {updatedAt ? (
          <div className="flex items-center gap-1 pl-6 text-xs text-text-muted">
            <Clock3 className="h-3 w-3" />
            <span>
              {`${t('common:bot.default_knowledge_bases_updated_at', '最近更新')} ${updatedAt}`}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

interface SelectedKnowledgeBaseChipProps {
  item: KnowledgeBaseOption
  disabled: boolean
  onRemove: (knowledgeBaseId: number) => void
  invalid: boolean
}

function SelectedKnowledgeBaseChip({
  item,
  disabled,
  invalid,
  onRemove,
}: SelectedKnowledgeBaseChipProps) {
  const { t } = useTranslation('knowledge')
  return (
    <div
      className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-sm"
      data-testid={`default-knowledge-base-chip-${item.id}`}
    >
      <span>{item.name}</span>
      {invalid && <span className="text-error">{t('picker.invalidBinding')}</span>}
      <button
        type="button"
        onClick={() => onRemove(item.id)}
        disabled={disabled}
        className={cn(
          'text-text-muted hover:text-text-primary',
          disabled ? 'cursor-not-allowed opacity-50' : ''
        )}
        data-testid={`default-knowledge-base-remove-${item.id}`}
        aria-label={t('picker.removeBinding', { name: item.name })}
      >
        {invalid ? t('picker.removeBinding', { name: item.name }) : <XIcon className="h-3 w-3" />}
      </button>
    </div>
  )
}

export function KnowledgeBindingValidationError({
  validation,
}: {
  validation: KnowledgeBindingValidation
}) {
  const { t } = useTranslation('knowledge')
  if (validation.status !== 'failed') return null
  return (
    <div className="flex items-center gap-2 text-sm text-error" role="alert">
      {t('fetch_error')}
      <Button type="button" variant="outline" onClick={validation.retry}>
        {t('common:actions.retry')}
      </Button>
    </div>
  )
}

export function KnowledgeBaseMultiSelector({
  value,
  onChange,
  disabled = false,
  allowedSources,
  allowedGroupNamespaces,
  helperText,
  bindingValidation,
}: KnowledgeBaseMultiSelectorProps) {
  const { t } = useTranslation()
  const { user } = useUser()
  const { showAdvancedKnowledge } = useAdvancedKnowledgeMode()
  const { options, loading, error } = useKnowledgeBaseOptions(user?.id === undefined)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<KnowledgeBaseCategory>('all')
  const [space, setSpace] = useState<string | undefined>()
  const levelSources = getKnowledgeLevelSources()
  const spaceLevel = (['personal', 'group', 'organization'] as const).find(key => key === space)
  const organizationOnly = allowedSources?.length === 1 && allowedSources[0] === 'organization'
  const bindingGroup = allowedGroupNamespaces?.[0]
  const localValidation = useKnowledgeBindingValidation(
    value.map(item => item.id),
    user?.id,
    bindingGroup,
    organizationOnly,
    !disabled && !bindingValidation
  )
  const { invalidIds } = bindingValidation ?? localValidation
  const hasInvalidBindings = value.some(item => invalidIds.has(item.id))
  const catalog = useKnowledgeCatalog(
    {
      query: search,
      include_code: showAdvancedKnowledge,
      category: showAdvancedKnowledge ? category : 'all',
      level: levelSources ? (organizationOnly ? getCompanyLevelSource()?.key : space) : undefined,
      space_level: !levelSources ? (organizationOnly ? 'organization' : spaceLevel) : undefined,
      binding_group: bindingGroup,
    },
    open && !disabled ? user?.id : undefined
  )
  const catalogOptions = useMemo(
    () => (catalog.page?.items ?? []).map(row => toCatalogKnowledgeBaseOption(row, user?.id ?? 0)),
    [catalog.page, user?.id]
  )
  const [triggerWidth, setTriggerWidth] = useState<number>(0)
  const listRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (open && triggerRef.current) {
      setTriggerWidth(triggerRef.current.offsetWidth)
    }
  }, [open])

  const filteredOptions = useMemo(() => {
    return options.filter(option => {
      if (allowedSources && allowedSources.length > 0 && !allowedSources.includes(option.source)) {
        return false
      }

      if (
        option.source === 'group' &&
        allowedGroupNamespaces &&
        allowedGroupNamespaces.length > 0 &&
        !allowedGroupNamespaces.includes(option.namespace)
      ) {
        return false
      }

      return true
    })
  }, [options, allowedSources, allowedGroupNamespaces])

  const selectedIds = useMemo(() => new Set(value.map(item => item.id)), [value])
  const optionsById = useMemo(
    () =>
      new Map(
        (user?.id === undefined ? filteredOptions : catalogOptions).map(option => [
          option.id,
          option,
        ])
      ),
    [filteredOptions, catalogOptions, user?.id]
  )

  const selectedItems = useMemo(
    () => value.map(item => optionsById.get(item.id) ?? buildFallbackOption(item)),
    [optionsById, value]
  )

  const groupedAvailableItems = useMemo(
    () =>
      groupAvailableKnowledgeBases(
        filteredOptions.filter(
          option => !selectedIds.has(option.id) && matchesSearch(option, search)
        ),
        t
      ),
    [filteredOptions, search, selectedIds, t]
  )

  const handleSelect = (option: KnowledgeBaseOption) => {
    if (selectedIds.has(option.id)) return
    onChange([...value, { id: option.id, name: option.name }])
  }

  const handleRemove = (knowledgeBaseId: number) => {
    onChange(value.filter(item => item.id !== knowledgeBaseId))
  }

  const handleWheel = (event: React.WheelEvent) => {
    const list = listRef.current
    if (!list) {
      return
    }

    const isScrollingUp = event.deltaY < 0
    const isScrollingDown = event.deltaY > 0
    const isAtTop = list.scrollTop <= 0
    const isAtBottom = list.scrollTop + list.clientHeight >= list.scrollHeight

    if ((isScrollingUp && isAtTop) || (isScrollingDown && isAtBottom)) {
      return
    }

    event.stopPropagation()
  }

  const renderListContent = () => {
    if (user?.id === undefined ? loading : catalog.pending && !catalog.page) {
      return (
        <div className="flex items-center justify-center gap-2 py-8 text-sm text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t('common:bot.default_knowledge_bases_loading', '知识库加载中...')}</span>
        </div>
      )
    }

    if (user?.id === undefined && error) {
      return (
        <div className="py-8 text-center text-sm text-text-muted">
          {t('common:bot.default_knowledge_bases_load_failed', '知识库加载失败')}
        </div>
      )
    }

    const emptyResult = (
      <div className="py-8 text-center text-sm text-text-muted">
        {search
          ? t('common:bot.default_knowledge_bases_no_match', '没有匹配的知识库')
          : t('common:bot.default_knowledge_bases_no_options', '暂无可用知识库')}
      </div>
    )

    if (user?.id !== undefined) {
      return (
        <>
          {!catalogOptions.length && !catalog.failed && !catalog.page?.has_more && emptyResult}
          {catalogOptions.map(option => (
            <KnowledgeBaseOptionRow
              key={option.id}
              item={option}
              disabled={disabled || selectedIds.has(option.id)}
              selected={selectedIds.has(option.id)}
              onSelect={handleSelect}
              t={t}
            />
          ))}
          {(catalog.failed || catalog.page?.has_more) && (
            <div className="flex flex-col items-center gap-2 p-3">
              {catalog.failed && <p role="alert">{t('knowledge:fetch_error')}</p>}
              <Button
                type="button"
                variant="outline"
                disabled={catalog.pending}
                data-testid={
                  catalog.failed ? 'default-knowledge-base-retry' : 'default-knowledge-base-more'
                }
                onClick={catalog.failed ? catalog.retry : catalog.loadMore}
              >
                {t(catalog.failed ? 'common:actions.retry' : 'common:actions.loadMore')}
              </Button>
            </div>
          )}
        </>
      )
    }

    if (groupedAvailableItems.length === 0) {
      return emptyResult
    }

    let currentHeaderKey: string | null = null
    const elements: React.ReactNode[] = []

    for (const { option, group, headerKey, headerLabel } of groupedAvailableItems) {
      if (currentHeaderKey !== headerKey) {
        currentHeaderKey = headerKey
        const HeaderIcon = getSourceIcon(group)
        elements.push(
          <div
            key={`header-${headerKey}`}
            className="flex items-center gap-1.5 border-b border-border bg-muted/50 px-3 py-2 text-xs font-medium text-text-muted"
            data-testid={`default-knowledge-base-group-${group}`}
          >
            <HeaderIcon className="h-3 w-3" />
            {headerLabel}
          </div>
        )
      }

      elements.push(
        <KnowledgeBaseOptionRow
          key={`${option.id}-${option.namespace}`}
          item={option}
          disabled={disabled}
          onSelect={handleSelect}
          t={t}
        />
      )
    }

    return elements
  }

  return (
    <div className="space-y-2" data-testid="default-knowledge-base-selector">
      <Popover open={open && !disabled} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            className="flex h-9 w-full items-center justify-between rounded-md border border-border/50 bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={disabled}
            data-testid="default-knowledge-base-trigger"
          >
            <div className="flex items-center gap-2 text-text-muted">
              <Database className="h-4 w-4 text-primary" />
              <span>
                {t('common:bot.default_knowledge_bases_select_to_add', '选择要添加的知识库...')}
              </span>
            </div>
            <Plus className="h-4 w-4 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="flex flex-col overflow-hidden border border-border p-0"
          style={{ width: triggerWidth > 0 ? triggerWidth : '100%' }}
          align="start"
          side="bottom"
          sideOffset={4}
          data-testid="default-knowledge-base-popover"
        >
          <div className="shrink-0 border-b p-3">
            <Input
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder={t('common:bot.default_knowledge_bases_search_placeholder', '搜索知识库')}
              disabled={disabled}
              data-testid="default-knowledge-base-search-input"
            />
            {user?.id !== undefined && !organizationOnly && (
              <select
                aria-label={t('knowledge:document.navigation.filters')}
                className="mt-2 min-h-11 w-full rounded-md border border-border bg-background px-2 text-sm"
                value={space ?? ''}
                onChange={event => {
                  const value = event.target.value
                  setSpace(
                    levelSources?.some(source => source.key === value) ||
                      value === 'personal' ||
                      value === 'group' ||
                      value === 'organization'
                      ? value
                      : undefined
                  )
                }}
                data-testid="default-knowledge-base-space-filter"
              >
                <option value="">{t('knowledge:document.navigation.filters')}</option>
                {levelSources
                  ? levelSources
                      .filter(
                        source =>
                          !allowedSources ||
                          source.allowedBy.some(key => allowedSources.includes(key))
                      )
                      .map(source => (
                        <option key={source.key} value={source.key}>
                          {t(source.labelKey)}
                        </option>
                      ))
                  : [
                      <option key="personal" value="personal">
                        {t('knowledge:document.navigation.personalSpace')}
                      </option>,
                      <option key="group" value="group">
                        {t('knowledge:picker.sources.group')}
                      </option>,
                      <option key="organization" value="organization">
                        {t('knowledge:picker.sources.organization')}
                      </option>,
                    ]}
              </select>
            )}
            {user?.id !== undefined && showAdvancedKnowledge && (
              <div className="mt-2">
                <KnowledgeBaseCategoryFilter
                  value={category}
                  onValueChange={setCategory}
                  showCode
                />
              </div>
            )}
          </div>

          <div ref={listRef} className="max-h-[320px] overflow-y-auto" onWheel={handleWheel}>
            {renderListContent()}
          </div>
        </PopoverContent>
      </Popover>

      <div className="flex flex-wrap gap-1.5">
        {selectedItems.map(item => (
          <SelectedKnowledgeBaseChip
            key={item.id}
            item={item}
            disabled={disabled}
            invalid={invalidIds.has(item.id)}
            onRemove={handleRemove}
          />
        ))}
      </div>
      {hasInvalidBindings && (
        <p className="text-xs text-error" role="status">
          {t('knowledge:picker.resolveBinding')}
        </p>
      )}

      {helperText === null ? null : (
        <p className="text-xs text-text-muted">
          {helperText ||
            `${t(
              'common:bot.default_knowledge_bases_used_for_new_chats',
              '用于初始化新聊天的默认知识库。'
            )} ${t(
              'common:bot.default_knowledge_bases_append_hint',
              '聊天时手动选择的知识库会在后续追加，不会覆盖这里的默认配置。'
            )}`}
        </p>
      )}
    </div>
  )
}
