// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useMemo, useState } from 'react'
import {
  Building2,
  ChevronDown,
  Database,
  Layers,
  Loader2,
  Plus,
  Search,
  User,
  Users,
  XIcon,
} from 'lucide-react'
import type { TFunction } from 'i18next'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { SelectionIndicator } from '@/components/ui/selection-indicator'
import { TruncatedText } from '@/components/common/long-text'
import { getKnowledgeLevelSources } from '@/features/knowledge/knowledgeLevelSources'
import { useTranslation } from '@/hooks/useTranslation'
import { useUser } from '@/features/common/UserContext'
import { useKnowledgeCatalog } from '@/features/knowledge/useKnowledgeCatalog'
import { useIsMobile } from '@/features/layout/hooks/useMediaQuery'
import { KnowledgeBaseIcon } from '@/features/knowledge/document/components/KnowledgeBaseIcon'
import {
  KnowledgeBaseCategoryFilter,
  type KnowledgeBaseCategory,
} from '@/features/knowledge/document/components/KnowledgeBaseCategoryFilter'
import { useAdvancedKnowledgeMode } from '@/features/knowledge/document/hooks/useAdvancedKnowledgeMode'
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

const pickerRowColumns =
  'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-4 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_2rem]'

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
  selected: boolean
  onToggle: (item: KnowledgeBaseOption) => void
  t: TFunction
}

function KnowledgeBaseOptionRow({
  item,
  disabled,
  selected,
  onToggle,
  t,
}: KnowledgeBaseOptionRowProps) {
  const { t: tKnowledge } = useTranslation('knowledge')
  const level = getKnowledgeLevelSources()?.find(source => source.key === item.knowledgeLevel)
  const levelLabel = level ? tKnowledge(level.labelKey) : getSourceLabel(item.source, t)
  const label = [
    ...new Set([levelLabel, item.organizationName, item.source === 'group' && item.groupName]),
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      className={cn(
        pickerRowColumns,
        'group min-h-14 w-full items-center border-b border-border py-2 text-left transition-colors last:border-b-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-60',
        selected ? 'bg-primary/10 hover:bg-primary/15' : 'hover:bg-muted'
      )}
      onClick={() => onToggle(item)}
      role="checkbox"
      aria-checked={selected}
      disabled={disabled}
      data-testid={`default-knowledge-base-option-${item.id}`}
    >
      <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
        <KnowledgeBaseIcon kbType={item.kbType} className="h-4 w-4 shrink-0 text-primary" />
        <TruncatedText
          text={item.name}
          focusable={false}
          className="text-sm font-medium text-text-primary"
        />
      </span>
      <TruncatedText
        text={label}
        focusable={false}
        className="col-start-1 row-start-2 pl-6 text-xs text-text-secondary md:col-start-2 md:row-start-1 md:pl-0 md:text-sm"
      />
      <span
        aria-hidden
        className="col-start-2 row-span-2 row-start-1 justify-self-end md:col-start-3 md:row-span-1"
      >
        <SelectionIndicator checked={selected} />
      </span>
    </button>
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
      <Button
        type="button"
        variant="outline"
        className="min-h-11 min-w-11"
        data-testid="knowledge-binding-validation-retry"
        onClick={validation.retry}
      >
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
  const { t: tKnowledge } = useTranslation('knowledge')
  const { user } = useUser()
  const isMobile = useIsMobile()
  const { showAdvancedKnowledge } = useAdvancedKnowledgeMode()
  const { options, loading, error } = useKnowledgeBaseOptions(user?.id === undefined)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<KnowledgeBaseCategory>('all')
  const [space, setSpace] = useState<string | undefined>()
  const levelSources = getKnowledgeLevelSources()
  const organizationOnly = allowedSources?.length === 1 && allowedSources[0] === 'organization'
  const showLevelFilter = user?.id !== undefined && !organizationOnly
  const levelOptions = levelSources
    ? levelSources
        .filter(
          source =>
            !allowedSources?.length || source.allowedBy.some(key => allowedSources.includes(key))
        )
        .map(source => ({
          key: source.key,
          label: tKnowledge(source.labelKey),
          icon: source.icon ?? Database,
        }))
    : (['personal', 'group', 'organization'] as const).map(key => ({
        key,
        label: getSourceLabel(key, t),
        icon: getSourceIcon(key),
      }))
  const activeLevel =
    showLevelFilter && levelOptions.some(option => option.key === space) ? space : undefined
  const spaceLevel = (['personal', 'group', 'organization'] as const).find(
    key => !levelSources && key === activeLevel
  )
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
      include_counts: false,
      category: showAdvancedKnowledge ? category : 'all',
      level: levelSources ? activeLevel : undefined,
      space_level: organizationOnly ? 'organization' : spaceLevel,
      binding_group: bindingGroup,
    },
    open && !disabled ? user?.id : undefined
  )
  const catalogOptions = useMemo(
    () =>
      catalog.pages.flatMap(rows =>
        rows.map(row => toCatalogKnowledgeBaseOption(row, user?.id ?? 0))
      ),
    [catalog.pages, user?.id]
  )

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

  const selectedIds = useMemo(() => new Set(draft.map(item => item.id)), [draft])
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
        filteredOptions.filter(option => matchesSearch(option, search)),
        t
      ),
    [filteredOptions, search, t]
  )

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setDraft(value)
      setSearch('')
      setSpace(undefined)
      setCategory('all')
    }
    setOpen(nextOpen)
  }

  const handleToggle = (option: KnowledgeBaseOption) => {
    setDraft(current =>
      current.some(item => item.id === option.id)
        ? current.filter(item => item.id !== option.id)
        : [...current, { id: option.id, name: option.name }]
    )
  }

  const handleDone = () => {
    if (draft !== value) onChange(draft)
    setOpen(false)
  }

  const handleRemove = (knowledgeBaseId: number) => {
    onChange(value.filter(item => item.id !== knowledgeBaseId))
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
        {search || activeLevel || (showAdvancedKnowledge && category !== 'all')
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
              disabled={disabled}
              selected={selectedIds.has(option.id)}
              onToggle={handleToggle}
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
          selected={selectedIds.has(option.id)}
          onToggle={handleToggle}
          t={t}
        />
      )
    }

    return elements
  }

  const pickerTitle = tKnowledge('picker.selectDefaultKnowledgeBases')
  const allLevelsLabel = tKnowledge('picker.allLevels')
  const levelLabel = tKnowledge('picker.levelLabel')
  const searchLabel = tKnowledge('document.navigation.search')
  const closeLabel = t('common:actions.close')
  const showTypeFilter = user?.id !== undefined && showAdvancedKnowledge

  const trigger = (
    <button
      type="button"
      className="flex min-h-11 w-full items-center justify-between rounded-md border border-border bg-base px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50 md:min-h-9"
      disabled={disabled}
      data-testid="default-knowledge-base-trigger"
    >
      <span className="flex min-w-0 items-center gap-2 text-text-muted">
        <Database aria-hidden className="h-4 w-4 shrink-0 text-primary" />
        <span>
          {t('common:bot.default_knowledge_bases_select_to_add', '选择要添加的知识库...')}
        </span>
      </span>
      <Plus aria-hidden className="h-4 w-4 shrink-0 text-text-muted" />
    </button>
  )

  const picker = (
    <>
      <div className="flex min-h-0 flex-1">
        {showLevelFilter && !isMobile && (
          <div
            role="group"
            aria-label={levelLabel}
            className="w-40 shrink-0 space-y-1 overflow-y-auto border-r border-border p-2 lg:w-44"
            data-testid="default-knowledge-base-levels"
          >
            {[{ key: undefined, label: allLevelsLabel, icon: Layers }, ...levelOptions].map(
              ({ key, label, icon: Icon }) => (
                <Button
                  key={key ?? 'all'}
                  type="button"
                  variant="ghost"
                  aria-pressed={activeLevel === key}
                  className={cn(
                    'min-h-11 w-full justify-start gap-2 px-3 text-left',
                    activeLevel === key && 'bg-primary/10 text-primary hover:bg-primary/15'
                  )}
                  onClick={() => setSpace(key)}
                  data-testid={`default-knowledge-base-level-${key ?? 'all'}`}
                >
                  <Icon aria-hidden className="h-4 w-4 shrink-0" />
                  <TruncatedText text={label} focusable={false} />
                </Button>
              )
            )}
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="shrink-0 space-y-2 border-b border-border p-3 md:px-4">
            <div className="relative">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
              />
              <Input
                aria-label={searchLabel}
                value={search}
                onChange={event => setSearch(event.target.value)}
                placeholder={searchLabel}
                className="h-11 pl-9 md:h-10"
                data-testid="default-knowledge-base-search-input"
              />
            </div>
            {((isMobile && showLevelFilter) || showTypeFilter) && (
              <div className="flex flex-wrap items-center gap-2">
                {isMobile && showLevelFilter && (
                  <div className="relative max-w-full shrink-0">
                    <select
                      aria-label={levelLabel}
                      className="block h-11 max-w-full appearance-none truncate rounded-lg border border-border bg-base pl-3 pr-9 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      value={activeLevel ?? ''}
                      onChange={event => setSpace(event.target.value || undefined)}
                      data-testid="default-knowledge-base-space-filter"
                    >
                      <option value="">{allLevelsLabel}</option>
                      {levelOptions.map(({ key, label }) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      aria-hidden
                      className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
                    />
                  </div>
                )}
                {showTypeFilter && (
                  <div className="w-max max-w-full">
                    <KnowledgeBaseCategoryFilter
                      value={category}
                      onValueChange={setCategory}
                      showCode
                    />
                  </div>
                )}
              </div>
            )}
          </div>
          {!isMobile && (
            <div
              className={cn(
                pickerRowColumns,
                'shrink-0 border-b border-border py-2 text-sm font-medium text-text-secondary'
              )}
            >
              <span>{tKnowledge('document.table.name')}</span>
              <span>{levelLabel}</span>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {renderListContent()}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
        <span
          className="text-sm text-text-secondary"
          role="status"
          data-testid="default-knowledge-base-selection-count"
        >
          {tKnowledge('picker.defaultKnowledgeBaseCount', { count: draft.length })}
        </span>
        <Button
          type="button"
          variant="primary"
          className="min-h-11 min-w-24"
          onClick={handleDone}
          data-testid="default-knowledge-base-done"
        >
          {t('common:actions.done')}
        </Button>
      </div>
    </>
  )

  return (
    <div className="space-y-2" data-testid="default-knowledge-base-selector">
      {isMobile ? (
        <Drawer
          open={open && !disabled}
          onOpenChange={handleOpenChange}
          shouldScaleBackground={false}
        >
          <DrawerTrigger asChild>{trigger}</DrawerTrigger>
          <DrawerContent
            showHandle={false}
            overlayClassName="bg-black/45"
            className="mt-0 h-[min(82dvh,42rem)] overflow-hidden rounded-t-2xl border-border"
            aria-describedby={undefined}
            data-testid="default-knowledge-base-popover"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
              <DrawerTitle className="text-base text-text-primary">{pickerTitle}</DrawerTitle>
              <DrawerClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-11 w-11 p-0"
                  aria-label={closeLabel}
                  data-testid="default-knowledge-base-close"
                >
                  <XIcon aria-hidden className="h-5 w-5" />
                </Button>
              </DrawerClose>
            </div>
            {picker}
          </DrawerContent>
        </Drawer>
      ) : (
        <Dialog open={open && !disabled} onOpenChange={handleOpenChange}>
          <DialogTrigger asChild>{trigger}</DialogTrigger>
          <DialogContent
            overlayProps={{ className: 'bg-black/45' }}
            closeButtonProps={{
              'aria-label': closeLabel,
              'data-testid': 'default-knowledge-base-close',
            }}
            className="flex h-[min(38rem,calc(100dvh-2rem))] w-[calc(100vw-2rem)] max-w-[48rem] flex-col gap-0 overflow-hidden rounded-xl border-border bg-base p-0 sm:rounded-xl"
            aria-describedby={undefined}
            data-testid="default-knowledge-base-popover"
          >
            <DialogTitle className="shrink-0 border-b border-border py-5 pl-5 pr-14">
              {pickerTitle}
            </DialogTitle>
            {picker}
          </DialogContent>
        </Dialog>
      )}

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
