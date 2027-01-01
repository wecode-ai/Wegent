import { createFocusRecovery } from '@ui-sdk/core'
import {
  Combobox,
  ComboboxContent,
  type ComboboxContentProps,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '@ui-sdk/react/combobox'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Button } from '../markdown/Button'
import { IconButton } from './IconButton'
import { Tooltip } from './Tooltip'
import { useChoiceSearch } from './choiceSearch'
import { useCollaborationPortalTheme } from '../theme'
import {
  controlOption,
  controlPopup,
  selectionTriggerClasses,
  controlInput,
  type ControlDensity,
  type SelectionTriggerAppearance,
} from './recipes'

export interface SearchableSelectOption<T extends string = string> {
  value: T
  label: string
  accessibleLabel?: string
  description?: string
  group?: string
  section?: string
  searchText?: string
  icon?: ReactNode
  badge?: ReactNode
  disabled?: boolean
  testId?: string
  attributes?: Record<`data-${string}`, string>
}

export interface SearchableSelectAction {
  label: string
  icon?: ReactNode
  testId: string
  onSelect(): void
}

interface SearchableSelectCommonProps<T extends string> {
  options: SearchableSelectOption<T>[]
  actions?: SearchableSelectAction[]
  testId: string
  menuTestId?: string
  searchTestId?: string
  clearSearch?: { label: string; testId: string }
  accessibleLabel: string
  className?: string
  density?: ControlDensity
  appearance?: SelectionTriggerAppearance
  disabled?: boolean
  searchPlaceholder: string
  emptyLabel: string
  emptyTestId?: string
  searchInvalid?: boolean
  searchDescriptionId?: string
  triggerContent?: ReactNode
  triggerTitle?: string
  tooltip?: string
  footer?: ReactNode
  contentClassName?: string
  side?: ComboboxContentProps['side']
  modal?: boolean
  groupLimit?: number
  open?: boolean
  onOpenChange?(open: boolean): void
  /** A selection can drill into another list in the same picker. */
  keepOpenOnSelect?: boolean
  /** The complete option set stays stable while the caller controls query text. */
  indexedSearch?: boolean
  showAllLabel?(group: string, count: number): string
  onSearchChange?(query: string): void
  searchStatus?: ReactNode
  query?: string
  filter?: boolean
  renderOptions?(list: ReactNode): ReactNode
  portalContainer?: Element | null
  anchor?: HTMLElement | null
  hideTrigger?: boolean
  header?: ReactNode
  preview?: ReactNode
  autoHighlight?: boolean | 'always' | 'selected'
  onHighlight?(option: SearchableSelectOption<T> | null): void
}

export type SearchableSelectProps<T extends string> = SearchableSelectCommonProps<T> &
  (
    | {
        multiple?: false
        value: T | null
        activateSelected?: boolean
        onChange(value: T): void
      }
    | {
        multiple: true
        value: T[]
        activateSelected?: never
        onChange(value: T[]): void
      }
  )

const optionGroup = (option: SearchableSelectOption) => option.group
const optionText = (option: SearchableSelectOption) =>
  [option.label, option.description, option.searchText, option.group, option.section]
    .filter(Boolean)
    .join(' ')
const optionFields = (option: SearchableSelectOption) => [optionText(option)]
const emptyOptions: SearchableSelectOption<never>[] = []
const collapsedGroups: ReadonlySet<string> = new Set()

// A directory snapshot is shared by all recipient rows. Its array identity
// changes when the inventory refreshes, releasing both indexes together.
type Directory<T extends string> = {
  groups: Map<string, SearchableSelectOption<T>[]>
  position: Map<T, number>
}
const groupedDirectories = new WeakMap<SearchableSelectOption[], Directory<string>>()

function useSelectOptions<T extends string>(
  options: SearchableSelectOption<T>[],
  values: T[],
  query: string,
  limit: number | undefined,
  expanded: ReadonlySet<string>,
  localSearch: boolean
) {
  const { groups, position } = useMemo(() => {
    const cached = limit && groupedDirectories.get(options)
    if (cached) return cached as Directory<T>
    const position = new Map<T, number>()
    const groups = new Map<string, SearchableSelectOption<T>[]>()
    for (const [index, option] of options.entries()) {
      if (!position.has(option.value)) position.set(option.value, index)
      if (!limit) continue
      const group = option.group ?? ''
      const bucket = groups.get(group)
      if (bucket) bucket.push(option)
      else groups.set(group, [option])
    }
    const directory = { groups, position }
    if (limit) groupedDirectories.set(options, directory)
    return directory
  }, [options, limit])
  // Query-driven callers replace their options on each input. Only build
  // an index for a local search over the same grouped directory.
  const index = useChoiceSearch<SearchableSelectOption<T>>(
    limit && localSearch ? options : undefined,
    optionFields,
    Boolean(query),
    optionGroup
  )
  return useMemo(() => {
    const byValue = (value: T) => options[position.get(value) ?? -1]
    const order = (left: SearchableSelectOption<T>, right: SearchableSelectOption<T>) =>
      position.get(left.value)! - position.get(right.value)!
    const selected = values.map(byValue).filter(Boolean).sort(order)
    const matches = (option: SearchableSelectOption<T>) =>
      !query || optionText(option).toLocaleLowerCase().includes(query)
    const collapsedCounts = new Map<string, number>()
    const visible: SearchableSelectOption<T>[] = []
    if (limit) {
      for (const [group, all] of groups) {
        const choices = !query ? all : localSearch ? index.find(query, group) : all.filter(matches)
        const count = choices.length
        const from = visible.length
        const cap = group && !expanded.has(group) ? limit : count
        for (let i = 0; i < Math.min(cap, count); i++) visible.push(choices[i])
        if (count <= cap) continue
        for (const option of selected) {
          if (option.group === group && order(option, choices[cap - 1]) > 0 && matches(option))
            visible.push(option)
        }
        if (visible.length - from < count) collapsedCounts.set(group, count)
      }
      // Groups can be interleaved with recent choices or section headers.
      visible.sort(order)
    }
    const collapsed = new Map<number, { group: string; count: number }>()
    if (collapsedCounts.size) {
      const lastIndexByGroup = new Map<string, number>()
      for (let index = 0; index < visible.length; index++) {
        const group = visible[index].group
        if (group && collapsedCounts.has(group)) lastIndexByGroup.set(group, index)
      }
      for (const [group, index] of lastIndexByGroup) {
        const count = collapsedCounts.get(group)
        if (count !== undefined) collapsed.set(index, { group, count })
      }
    }
    return {
      byValue,
      selected: selected[0],
      visible: limit ? visible : query ? options.filter(matches) : options,
      collapsed,
      pending: index.pending,
    }
  }, [options, position, groups, values, query, limit, expanded, localSearch, index])
}

export function SearchableSelect<T extends string>(props: SearchableSelectProps<T>) {
  const {
    multiple = false,
    query: controlledQuery,
    filter = true,
    renderOptions = list => list,
    portalContainer,
    anchor,
    hideTrigger = false,
    header,
    preview,
    autoHighlight,
    onHighlight,
    value,
    options,
    actions = [],
    testId,
    menuTestId,
    searchTestId,
    clearSearch,
    accessibleLabel,
    className,
    density = 'default',
    appearance = 'outline',
    disabled,
    searchPlaceholder,
    emptyLabel,
    emptyTestId,
    searchInvalid,
    searchDescriptionId,
    triggerContent,
    triggerTitle,
    tooltip,
    footer,
    contentClassName,
    side,
    modal = false,
    groupLimit,
    showAllLabel,
    open: controlledOpen,
    onOpenChange,
    onSearchChange,
    searchStatus,
  } = props
  const theme = useCollaborationPortalTheme()
  const [localTrigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const trigger = anchor ?? localTrigger
  const searchRef = useRef<HTMLInputElement>(null)
  const restoreTrigger = useRef(false)
  const selectionFocus = useRef<HTMLElement | null>(null)
  const [content, setContent] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (!hideTrigger || !content) return
    const recovery = createFocusRecovery({
      fallback: () =>
        restoreTrigger.current && trigger?.isConnected && !trigger.closest('[hidden], [inert]')
          ? trigger
          : undefined,
    })
    return recovery.bind(content, {
      key: 'external-picker-content',
      props: {},
    })
  }, [content, hideTrigger, trigger])
  const [internalOpen, setInternalOpen] = useState(false)
  const [internalQuery, setInternalQuery] = useState('')
  const query = controlledQuery ?? internalQuery
  const setQuery = (next: string) => {
    setInternalQuery(next)
    onSearchChange?.(next)
  }
  const open = controlledOpen ?? internalOpen
  // Keep rows through the popup's exit transition, including focus restoration.
  const showContent = open || content !== null
  const values = useMemo<T[]>(
    () => (Array.isArray(value) ? value : value === null ? [] : [value]),
    [value]
  )
  const checked = useMemo(() => new Set(values), [values])
  const [expanded, setExpanded] = useState(collapsedGroups)
  const [searchExpansion, setSearchExpansion] = useState({
    query: '',
    groups: collapsedGroups,
  })
  const normalized = filter ? query.trim().toLocaleLowerCase() : ''
  const openGroups = !normalized
    ? expanded
    : searchExpansion.query === normalized
      ? searchExpansion.groups
      : collapsedGroups
  const { byValue, selected, visible, collapsed, pending } = useSelectOptions(
    options.length ? options : emptyOptions,
    values,
    normalized,
    showAllLabel ? groupLimit : undefined,
    openGroups,
    props.indexedSearch ?? (controlledQuery === undefined && !onSearchChange)
  )
  const setOpen = (next: boolean) => {
    setInternalOpen(next)
    onOpenChange?.(next)
  }
  const renderGroupExpansion = (index: number) => {
    const expansion = collapsed.get(index)
    if (!expansion) return null
    return (
      <Button
        type="button"
        variant="ghost"
        data-testid={`${testId}-show-all-${expansion.group}`}
        onClick={() => {
          const groups = new Set([...openGroups, expansion.group])
          if (normalized) setSearchExpansion({ query: normalized, groups })
          else setExpanded(groups)
          searchRef.current?.focus()
        }}
        className="w-full shrink-0 justify-start text-text-secondary"
      >
        {showAllLabel?.(expansion.group, expansion.count)}
      </Button>
    )
  }
  return (
    <Combobox<T, boolean>
      items={visible}
      autoHighlight={autoHighlight}
      onHighlight={next => onHighlight?.(next === null ? null : (byValue(next) ?? null))}
      multiple={multiple}
      value={props.activateSelected ? null : value}
      disabled={disabled}
      open={open}
      modal={modal}
      query={query}
      filter={false}
      itemToLabel={key => byValue(key)?.label ?? key}
      onValueChange={(next, details) => {
        if (details.reason === 'item-press') restoreTrigger.current = true
        const focusedBefore = trigger?.ownerDocument.activeElement
        if (props.multiple) {
          if (Array.isArray(next)) props.onChange(next)
        } else if (next !== null && !Array.isArray(next)) props.onChange(next)
        const focused = trigger?.ownerDocument.activeElement
        selectionFocus.current =
          focused instanceof HTMLElement &&
          focused !== focusedBefore &&
          focused !== trigger?.ownerDocument.body &&
          !content?.contains(focused)
            ? focused
            : null
      }}
      onQueryChange={(next, details) => {
        if (['input-change', 'clear-press'].includes(details.reason)) setQuery(next)
      }}
      onOpenChangeComplete={open => {
        if (hideTrigger || open || !restoreTrigger.current) return
        restoreTrigger.current = false
        const focused = trigger?.ownerDocument.activeElement
        const explicitFocus = selectionFocus.current
        selectionFocus.current = null
        if (explicitFocus?.isConnected && focused === explicitFocus) return
        const focusedDialog = focused?.closest('[role="dialog"], [role="alertdialog"]')
        if (
          focusedDialog &&
          focusedDialog !== trigger?.closest('[role="dialog"], [role="alertdialog"]')
        )
          return
        if (trigger?.isConnected && !trigger.closest('[hidden], [inert]')) trigger.focus()
      }}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'item-press' && props.keepOpenOnSelect) {
          details.cancel()
          setQuery('')
          searchRef.current?.focus()
          return
        }
        if (
          !next &&
          hideTrigger &&
          anchor &&
          details.reason === 'outside-press' &&
          details.event?.target instanceof Node &&
          anchor.contains(details.event.target)
        ) {
          details.cancel()
          return
        }
        restoreTrigger.current =
          !next && ['escape-key', 'item-press', 'close-press'].includes(details.reason)
        setOpen(next)
        if (next) {
          setQuery('')
          setExpanded(collapsedGroups)
          setSearchExpansion({ query: '', groups: collapsedGroups })
        }
      }}
    >
      {!hideTrigger &&
        (() => {
          const explicitTooltip = tooltip && !disabled ? tooltip : ''
          const fallbackLabel =
            triggerTitle ??
            (selected
              ? [selected.group, selected.label, selected.description].filter(Boolean).join(' · ')
              : values.join(', '))
          const activeLabel = explicitTooltip || fallbackLabel
          return (
            <Tooltip
              label={activeLabel}
              disabled={!activeLabel || (controlledOpen ?? internalOpen)}
              side={explicitTooltip ? 'bottom' : 'top'}
              onlyWhenTruncated={!explicitTooltip}
            >
              <ComboboxTrigger
                ref={setTrigger}
                data-testid={testId}
                data-value={values.join(',')}
                aria-label={accessibleLabel}
                className={cn(selectionTriggerClasses(appearance, density), className)}
              >
                {triggerContent ?? (
                  <>
                    <span className="min-w-0 flex-1 truncate">
                      {selected?.label ?? searchPlaceholder}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 text-text-secondary"
                    />
                  </>
                )}
              </ComboboxTrigger>
            </Tooltip>
          )
        })()}
      <ComboboxContent
        ref={setContent}
        {...theme}
        container={portalContainer ?? trigger?.closest('[role="dialog"][aria-modal="true"]')}
        anchor={trigger}
        data-testid={menuTestId ?? `${testId}-menu`}
        data-embedded-browser-occlusion
        aria-label={accessibleLabel}
        side={side}
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          theme.className,
          controlPopup,
          'flex w-72 flex-col overflow-hidden',
          contentClassName
        )}
      >
        {showContent && (
          <>
            {header}
            <div
              className={cn(
                controlInput,
                'flex shrink-0 items-center gap-2 px-2.5 text-text-secondary keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/40'
              )}
            >
              <Search aria-hidden="true" className="h-4 w-4 shrink-0" />
              <ComboboxInput
                autoFocus
                ref={searchRef}
                data-testid={searchTestId ?? `${testId}-search`}
                aria-invalid={searchInvalid || undefined}
                aria-describedby={searchDescriptionId}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="min-w-0 flex-1 self-stretch bg-transparent text-sm text-text-primary outline-none placeholder:text-text-secondary"
              />
              {clearSearch && query && (
                <IconButton
                  type="button"
                  density="compact"
                  aria-label={clearSearch.label}
                  data-testid={clearSearch.testId}
                  onClick={() => {
                    setQuery('')
                    searchRef.current?.focus()
                  }}
                >
                  <X aria-hidden="true" />
                </IconButton>
              )}
            </div>
            {searchStatus}
            {renderOptions(
              <ComboboxList
                aria-label={accessibleLabel}
                aria-busy={pending || undefined}
                className="mt-1 min-h-0 overflow-y-auto overscroll-contain"
              >
                {visible.map((option, index) => (
                  <Fragment key={option.value}>
                    {index > 0 &&
                      visible[index - 1].section &&
                      option.section !== visible[index - 1].section && (
                        <div
                          aria-hidden="true"
                          data-testid={`${testId}-section-divider-${index}`}
                          className="mx-2 my-1 border-t border-border"
                        />
                      )}
                    {option.section && option.section !== visible[index - 1]?.section && (
                      <p className="px-2.5 pb-1 pt-2 text-xs font-medium text-text-secondary">
                        {option.section}
                      </p>
                    )}
                    {option.group && option.group !== visible[index - 1]?.group && (
                      <p className="px-2.5 pb-1 pt-2 text-xs font-medium text-text-secondary">
                        {option.group}
                      </p>
                    )}
                    <ComboboxItem
                      {...option.attributes}
                      render={(props, state) => <div {...props} data-active={state.highlighted} />}
                      value={option.value}
                      label={option.label}
                      aria-label={option.accessibleLabel}
                      disabled={option.disabled}
                      aria-current={
                        props.activateSelected && checked.has(option.value) ? true : undefined
                      }
                      data-testid={option.testId ?? `${testId}-option-${option.value || 'empty'}`}
                      className={cn(
                        controlOption,
                        option.section && 'mb-0.5',
                        checked.has(option.value) && 'font-medium'
                      )}
                    >
                      {option.icon}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{option.label}</span>
                        {option.description && (
                          <span className="block truncate text-xs text-text-secondary">
                            {option.description}
                          </span>
                        )}
                      </span>
                      {option.badge}
                      {checked.has(option.value) && (
                        <Check aria-hidden="true" className="h-4 w-4 shrink-0" />
                      )}
                    </ComboboxItem>
                    {renderGroupExpansion(index)}
                  </Fragment>
                ))}
              </ComboboxList>
            )}
            {!visible.length && !searchStatus && !pending && (
              <p
                data-testid={emptyTestId}
                className="px-3 py-6 text-center text-sm text-text-secondary"
              >
                {emptyLabel}
              </p>
            )}
            {!!actions.length && (
              <div className="mt-1 shrink-0 border-t border-border pt-1">
                {actions.map(action => (
                  <Button
                    key={action.testId}
                    variant="ghost"
                    data-testid={action.testId}
                    onClick={() => {
                      setOpen(false)
                      action.onSelect()
                    }}
                    className="w-full justify-start"
                  >
                    {action.icon}
                    {action.label}
                  </Button>
                ))}
              </div>
            )}
            {preview}
            {footer && <div className="mt-1 shrink-0 border-t border-border pt-1">{footer}</div>}
          </>
        )}
      </ComboboxContent>
    </Combobox>
  )
}
