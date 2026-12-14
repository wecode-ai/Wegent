// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { LoaderCircle, Plus, Search, X } from 'lucide-react'
import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { ComposerPluginIcon } from '../composer/ComposerPluginIcon'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { Checkbox } from '../controls/Checkbox'
import { TextField as ControlInput } from '../controls/TextField'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { Button as ControlButton } from '../markdown/Button'
import type { UnifiedAgentPluginRef } from './types'

export interface AgentCapabilitySkill {
  description?: string
  displayName?: string
  id: number
  name: string
  namespace?: string
}

export interface AgentCapabilitiesLabels {
  add: string
  loadingPlugins: string
  loadingSkills: string
  noneSelected: string
  noPlugins: string
  noSkills: string
  plugins: string
  pluginsUnavailable: string
  remove: string
  fromPrompt: string
  sourceCloud: string
  sourceLocal: string
  sourceLocalCloud: string
  searchPlugins: string
  searchSkills: string
  skills: string
}

export function AgentCapabilitiesSelector({
  busy,
  collapsible = false,
  labels,
  loadingPlugins,
  loadingSkills,
  onPluginChange,
  onSkillChange,
  retry,
  skillHint,
  pluginError,
  plugins,
  pluginsEnabled = true,
  selectedPluginIds,
  selectedSkillKeys,
  requiredPluginIds = new Set<string>(),
  requiredSkillKeys = new Set<string>(),
  skillError,
  skillKey,
  skills,
  title,
  testIdPrefix,
}: {
  busy: boolean
  collapsible?: boolean
  labels: AgentCapabilitiesLabels
  loadingPlugins: boolean
  loadingSkills: boolean
  onPluginChange(pluginId: string, selected: boolean): void
  onSkillChange(skill: AgentCapabilitySkill, selected: boolean): void
  retry?: { label: string; skills(): void; plugins?(): void }
  skillHint?: string
  pluginError?: string | null
  plugins: UnifiedAgentPluginRef[]
  pluginsEnabled?: boolean
  selectedPluginIds: ReadonlySet<string>
  selectedSkillKeys: ReadonlySet<string>
  requiredPluginIds?: ReadonlySet<string>
  requiredSkillKeys?: ReadonlySet<string>
  skillError?: string | null
  skillKey(skill: AgentCapabilitySkill): string
  skills: AgentCapabilitySkill[]
  title?: string
  testIdPrefix: string
}) {
  const selectedSkills = useMemo(
    () => skills.filter(skill => selectedSkillKeys.has(skillKey(skill))),
    [skills, selectedSkillKeys, skillKey]
  )
  const selectedPlugins = useMemo(
    () => plugins.filter(plugin => selectedPluginIds.has(plugin.id)),
    [plugins, selectedPluginIds]
  )

  const content = (
    <div className="divide-y divide-border border-y border-border">
      <CapabilityPicker
        addLabel={labels.add}
        busy={busy}
        emptyLabel={labels.noSkills}
        error={skillError}
        hint={skillHint}
        retryLabel={retry?.label}
        onRetry={retry?.skills}
        getKey={skillKey}
        getLabel={skill => skill.displayName || skill.name}
        getMeta={skill => skill.namespace || 'default'}
        getDescription={skill => skill.description || skill.name}
        loading={loadingSkills}
        loadingLabel={labels.loadingSkills}
        noneSelectedLabel={labels.noneSelected}
        onChange={onSkillChange}
        options={skills}
        removeLabel={labels.remove}
        searchPlaceholder={labels.searchSkills}
        selected={selectedSkills}
        requiredKeys={requiredSkillKeys}
        requiredLabel={labels.fromPrompt}
        title={labels.skills}
        testId={`${testIdPrefix}-skills`}
        testOptionId={skill => `${testIdPrefix}-skill-${skill.id}`}
      />
      <CapabilityPicker
        addLabel={labels.add}
        busy={busy}
        disabled={!pluginsEnabled}
        disabledLabel={labels.pluginsUnavailable}
        emptyLabel={labels.noPlugins}
        error={pluginsEnabled ? pluginError : null}
        retryLabel={retry?.label}
        onRetry={retry?.plugins}
        getKey={plugin => plugin.id}
        getLabel={plugin => plugin.displayName || plugin.pluginName}
        getMeta={plugin => plugin.marketplaceId}
        getDescription={plugin => plugin.description || plugin.marketplaceId}
        getIconLabel={plugin => plugin.displayName || plugin.pluginName}
        getSourceLabel={plugin =>
          plugin.catalogSource === 'local'
            ? labels.sourceLocal
            : plugin.catalogSource === 'cloud'
              ? labels.sourceCloud
              : plugin.catalogSource === 'local_cloud'
                ? labels.sourceLocalCloud
                : ''
        }
        loading={pluginsEnabled && loadingPlugins}
        loadingLabel={labels.loadingPlugins}
        noneSelectedLabel={labels.noneSelected}
        onChange={(plugin, selected) => onPluginChange(plugin.id, selected)}
        options={plugins}
        removeLabel={labels.remove}
        searchPlaceholder={labels.searchPlugins}
        selected={selectedPlugins}
        requiredKeys={requiredPluginIds}
        requiredLabel={labels.fromPrompt}
        title={labels.plugins}
        testId={`${testIdPrefix}-plugins`}
        testOptionId={plugin => `${testIdPrefix}-plugin-${plugin.id}`}
      />
    </div>
  )

  if (!title) return content

  if (collapsible) {
    return (
      <CollapsibleRoot
        className="group overflow-visible rounded-xl border border-border"
        data-testid={`${testIdPrefix}-capabilities-disclosure`}
      >
        <CollapsibleTrigger
          className="cursor-pointer list-none px-4 py-3 text-sm font-medium text-text-primary"
          data-testid="agent-capabilities-selector-toggle"
        >
          {title}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="border-t border-border">{content}</div>
        </CollapsiblePanel>
      </CollapsibleRoot>
    )
  }

  return (
    <section className="space-y-3">
      <SectionHeading>{title}</SectionHeading>
      {content}
    </section>
  )
}

function SectionHeading({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <h3 className="shrink-0 text-sm font-medium text-text-primary">{children}</h3>
      <div className="h-px flex-1 bg-border" />
    </div>
  )
}

function CapabilityPicker<T>({
  addLabel,
  busy,
  disabled = false,
  disabledLabel,
  emptyLabel,
  error,
  hint,
  onRetry,
  retryLabel,
  getKey,
  getLabel,
  getMeta,
  getDescription,
  getIconLabel,
  getSourceLabel,
  loading,
  loadingLabel,
  noneSelectedLabel,
  onChange,
  options,
  removeLabel,
  searchPlaceholder,
  selected,
  requiredKeys,
  requiredLabel,
  testId,
  testOptionId,
  title,
}: {
  addLabel: string
  busy: boolean
  disabled?: boolean
  disabledLabel?: string
  emptyLabel: string
  error?: string | null
  hint?: string
  onRetry?(): void
  retryLabel?: string
  getKey(item: T): string
  getLabel(item: T): string
  getMeta(item: T): string
  getDescription?(item: T): string
  getIconLabel?(item: T): string
  getSourceLabel?(item: T): string
  loading: boolean
  loadingLabel: string
  noneSelectedLabel: string
  onChange(item: T, selected: boolean): void
  options: T[]
  removeLabel: string
  searchPlaceholder: string
  selected: T[]
  requiredKeys: ReadonlySet<string>
  requiredLabel: string
  testId: string
  testOptionId(item: T): string
  title: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const close = useCallback(() => {
    setOpen(false)
    setQuery('')
  }, [])
  const selectedKeys = useMemo(
    () => new Set(selected.map(item => getKey(item))),
    [getKey, selected]
  )
  const visibleOptions = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    if (!normalizedQuery) return options
    return options.filter(item =>
      `${getLabel(item)} ${getMeta(item)} ${getDescription?.(item) ?? ''}`
        .toLocaleLowerCase()
        .includes(normalizedQuery)
    )
  }, [getDescription, getLabel, getMeta, options, query])

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={next => {
        if (next) setOpen(true)
        else close()
      }}
    >
      <div className="min-w-0 py-3" data-testid={testId}>
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="flex items-center gap-2 text-base font-medium text-text-primary">
            {title}
            {!disabled && selected.length > 0 ? (
              <span className="rounded-md bg-muted px-1.5 text-xs text-text-secondary">
                {selected.length}
              </span>
            ) : null}
          </span>
          <PopoverTrigger
            render={
              <ControlButton
                variant="unstyled"
                className="inline-flex min-h-7 items-center gap-1 rounded-md text-sm text-focus hover:underline"
                data-testid={`${testId}-add`}
                disabled={disabled || busy || loading || Boolean(error && !options.length)}
                type="button"
              />
            }
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
            {addLabel} {title}
          </PopoverTrigger>
        </div>
        <div className="mt-1 space-y-1 text-sm text-text-secondary">
          {disabled ? (
            <span>{disabledLabel}</span>
          ) : loading ? (
            <span className="flex items-center gap-2" role="status">
              <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              {loadingLabel}
            </span>
          ) : selected.length ? (
            selected.map(item => (
              <span
                className="flex min-h-8 min-w-0 items-center gap-2 text-sm text-text-primary"
                key={getKey(item)}
              >
                <span className="min-w-0 flex-1 truncate" title={getLabel(item)}>
                  {getLabel(item)}
                </span>
                {requiredKeys.has(getKey(item)) ? (
                  <span className="shrink-0 text-xs text-text-secondary">{requiredLabel}</span>
                ) : (
                  <ControlButton
                    variant="ghost"
                    size="icon"
                    data-testid={`${testOptionId(item)}-remove`}
                    aria-label={`${removeLabel} ${getLabel(item)}`}
                    className="shrink-0 text-text-secondary"
                    disabled={busy}
                    onClick={() => onChange(item, false)}
                    type="button"
                  >
                    <X aria-hidden="true" className="h-3 w-3" />
                  </ControlButton>
                )}
              </span>
            ))
          ) : !error && !hint ? (
            <span>{noneSelectedLabel}</span>
          ) : null}
          {hint ? <p>{hint}</p> : null}
        </div>

        {open && !disabled ? (
          <PopoverContent
            aria-label={title}
            initialFocus="input"
            align="end"
            className="w-96 max-w-[calc(100vw-1rem)] p-2"
            data-testid={`${testId}-picker`}
          >
            <label className="relative flex items-center text-text-muted">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 h-4 w-4" />
              <ControlInput
                aria-label={searchPlaceholder}
                data-testid={`${testId}-search`}
                className="w-full pl-9"
                onChange={event => setQuery(event.target.value)}
                placeholder={searchPlaceholder}
                value={query}
              />
            </label>
            <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto">
              {visibleOptions.length ? (
                visibleOptions.map(item => {
                  const key = getKey(item)
                  const checked = selectedKeys.has(key)
                  const label = getLabel(item)
                  const description = getDescription?.(item)
                  const subtitle = [getSourceLabel?.(item), description !== label && description]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <label
                      className={[
                        'grid min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 transition-colors hover:bg-muted md:min-h-10',
                        getIconLabel
                          ? 'grid-cols-[22px_minmax(0,1fr)_auto]'
                          : 'grid-cols-[auto_minmax(0,1fr)_minmax(0,auto)]',
                      ].join(' ')}
                      key={key}
                      title={description || undefined}
                    >
                      {getIconLabel ? (
                        <ComposerPluginIcon
                          className="plugin-icon-slot h-[22px] w-[22px] rounded-md"
                          logo={{
                            contrastPad: false,
                            source: 'fallback',
                            url: null,
                          }}
                          name={getIconLabel(item)}
                        />
                      ) : null}
                      <span className="min-w-0 py-1">
                        <span className="block truncate text-base leading-5 text-text-primary">
                          {label}
                        </span>
                        {subtitle ? (
                          <span className="block truncate text-sm leading-5 text-text-secondary">
                            {subtitle}
                          </span>
                        ) : null}
                      </span>
                      <Checkbox
                        checked={checked}
                        className={[
                          'h-4 w-4 shrink-0 accent-current',
                          getIconLabel ? undefined : 'order-first',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        data-testid={testOptionId(item)}
                        aria-label={
                          requiredKeys.has(key) ? `${getLabel(item)} · ${requiredLabel}` : undefined
                        }
                        disabled={busy || requiredKeys.has(key)}
                        onCheckedChange={checked => {
                          onChange(item, checked === true)
                          close()
                        }}
                      />
                      {!getIconLabel ? (
                        <span className="shrink-0 truncate text-xs text-text-muted">
                          {getMeta(item)}
                        </span>
                      ) : null}
                    </label>
                  )
                })
              ) : (
                <div className="flex min-h-10 items-center px-2 text-sm text-text-muted">
                  {emptyLabel}
                </div>
              )}
            </div>
          </PopoverContent>
        ) : null}

        {error ? (
          <div
            className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-destructive"
            data-testid={`${testId}-load-error`}
            role="alert"
          >
            {error}
            {onRetry && retryLabel ? (
              <ControlButton
                variant="outline"
                size="sm"
                type="button"
                data-testid={`${testId}-retry`}
                disabled={busy || loading}
                onClick={onRetry}
              >
                {retryLabel}
              </ControlButton>
            ) : null}
          </div>
        ) : null}
      </div>
    </Popover>
  )
}
