// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Check, ChevronDown, ListFilter, ArrowUpDown } from 'lucide-react'
import { createContext, memo, useState } from 'react'
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../controls/MenuParts'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { Tooltip } from '../controls/Tooltip'
import { Button } from '../markdown/Button'
import { CompositedSpinner } from '../issue-detail/CompositedSpinner'
import type { PersonalHomeIssueOrder } from './usePersonalHomeIssues'
import type { PersonalIssueScope } from './personalIssuesApi'
import type { CollaborationPlatformRootView } from './types'
import toolbar from './PersonalHomeToolbar.module.css'

const scopes = ['assigned', 'participating', 'created'] as const
const statuses = ['open', 'completed', 'all', 'archived'] as const
export type MyWorkStatus = (typeof statuses)[number]
type Translator = (key: string) => string

export const MyWorkRouteContext = createContext<((scope: PersonalIssueScope) => void) | null>(null)

export function isMyWorkView(view: CollaborationPlatformRootView | null) {
  return view === 'home' || scopes.some(scope => view === 'issues-' + scope)
}

export function MyWorkScopes({
  scope,
  onSelect,
  translate: t,
  counts,
  routed = false,
}: {
  scope: PersonalIssueScope
  onSelect(scope: PersonalIssueScope): void
  translate: Translator
  counts?: Partial<Record<PersonalIssueScope, string>>
  routed?: boolean
}) {
  return (
    <div role="group" aria-label={t('personalHome.issueScope')} className={toolbar.scopes}>
      {scopes.map(key => {
        const selected = key === scope
        return (
          <Button
            key={key}
            variant="unstyled"
            type="button"
            data-testid={
              routed ? 'collaboration-primary-issues-' + key : 'personal-home-scope-' + key
            }
            aria-current={routed && selected ? 'page' : undefined}
            aria-pressed={routed ? undefined : selected}
            onClick={() => {
              if (!selected) onSelect(key)
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-none border-b-2 border-transparent font-medium text-text-secondary transition-colors hover:text-text-primary aria-pressed:border-b-text-primary aria-pressed:text-text-primary aria-[current=page]:border-b-text-primary aria-[current=page]:text-text-primary"
          >
            <span>{t('personalIssues.' + key)}</span>
            {counts?.[key] && (
              <span className="inline-grid min-h-5 min-w-5 place-items-center rounded-md bg-muted px-1 text-xs tabular-nums text-text-secondary">
                {counts[key]}
              </span>
            )}
          </Button>
        )
      })}
    </div>
  )
}

export const MyWorkFilters = memo(function MyWorkFilters({
  prefix,
  translate: t,
  loading,
  scope,
  status,
  setStatus,
  order,
  setOrder,
  allowArchived,
  excludeAssigned,
  setExcludeAssigned,
}: {
  prefix: 'personal-home' | 'personal-issues'
  translate: Translator
  loading: boolean
  scope: PersonalIssueScope
  status: MyWorkStatus
  setStatus(status: MyWorkStatus): void
  order: PersonalHomeIssueOrder
  setOrder(order: PersonalHomeIssueOrder): void
  allowArchived: boolean
  excludeAssigned: boolean
  setExcludeAssigned(value: boolean): void
}) {
  const [open, setOpen] = useState(false)
  const hasExclusion = scope === 'participating' && excludeAssigned
  const filterId = prefix + '-filter'
  const label = t('personalHome.' + status)
  return (
    <>
      <CompositedSpinner
        role="img"
        aria-label={t('personalHome.loading')}
        aria-hidden={!loading}
        className={`mr-1 size-3 text-text-secondary ${loading ? '' : 'invisible animate-none will-change-auto'}`}
      />
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger
          render={<Button variant="ghost" size="sm" type="button" />}
          data-testid={filterId}
          data-value={status}
          aria-label={t('personalHome.filter') + ' · ' + label}
          className={`${toolbar.status} gap-1 px-2 text-sm ${status !== 'open' || hasExclusion ? 'bg-muted text-text-primary' : 'text-text-secondary'}`}
        >
          <ListFilter aria-hidden="true" className="size-4 shrink-0" />
          <span>{label}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
        </MenuTrigger>
        <MenuContent align="end" aria-label={t('personalHome.filter')} className="min-w-40">
          <MenuRadioGroup
            value={status}
            onValueChange={value => {
              const next = statuses.find(key => key === value)
              if (next) setStatus(next)
              setOpen(false)
            }}
          >
            {statuses.map(
              key =>
                (key !== 'archived' || allowArchived) && (
                  <MenuRadioItem
                    value={key}
                    key={key}
                    data-testid={filterId + '-' + key}
                    data-value={key}
                  >
                    <span className="min-w-0 flex-1">
                      {key === 'archived'
                        ? t('independentIssues.showArchived')
                        : t('personalHome.' + key)}
                    </span>
                    <MenuItemIndicator>
                      <Check aria-hidden="true" className="size-4" />
                    </MenuItemIndicator>
                  </MenuRadioItem>
                )
            )}
          </MenuRadioGroup>
          {scope === 'participating' && (
            <>
              <MenuSeparator />
              <MenuCheckboxItem
                value="exclude-assigned"
                checked={excludeAssigned}
                closeOnSelect={false}
                onCheckedChange={setExcludeAssigned}
                data-testid={filterId + '-exclude-assigned'}
              >
                <span className="min-w-0 flex-1">{t('personalHome.excludeAssigned')}</span>
                <MenuItemIndicator>
                  <Check aria-hidden="true" className="size-4" />
                </MenuItemIndicator>
              </MenuCheckboxItem>
            </>
          )}
        </MenuContent>
      </Menu>
      <SelectRoot<PersonalHomeIssueOrder>
        value={order}
        onValueChange={value => {
          if (value) setOrder(value)
        }}
      >
        <Tooltip label={t('personalHome.sort_' + order)}>
          <SelectTrigger
            density="compact"
            appearance="plain"
            leadingIcon={<ArrowUpDown aria-hidden="true" className="size-3.5 shrink-0" />}
            aria-label={t('personalHome.sort')}
            data-testid={prefix + '-sort'}
            className={`${toolbar.sort} wework-native-select rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary`}
          />
        </Tooltip>
        <SelectContent align="end" className="min-w-36 p-1">
          {(['attention', 'assignment', 'activity', 'priority'] as const).map(key => (
            <SelectItem key={key} value={key} className="px-2 py-1 text-xs md:min-h-8">
              {t('personalHome.sort_' + key)}
            </SelectItem>
          ))}
        </SelectContent>
      </SelectRoot>
    </>
  )
})
