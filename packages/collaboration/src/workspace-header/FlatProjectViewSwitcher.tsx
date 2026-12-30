// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  CalendarDays,
  ChartGantt,
  Columns3,
  FolderOpen,
  List,
  Milestone,
  Settings,
  type LucideIcon,
} from 'lucide-react'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { normalizeSelectValue } from '../controls/selectValue'
import { TabsList, TabsRoot, TabsTab } from '../controls/Tabs'
import { Button as ControlButton } from '../markdown/Button'
import type { ProjectViewSwitcherProps } from './ProjectViewSwitcher'
import type {
  CollaborationProjectView,
  CollaborationProjectViewOption,
} from './projectViewNavigation'

const workbenchViews: Record<CollaborationProjectView, LucideIcon> = {
  board: Columns3,
  table: List,
  calendar: CalendarDays,
  gantt: ChartGantt,
  milestones: Milestone,
  files: FolderOpen,
  manage: Settings,
}

function orderWorkbenchViews<View extends CollaborationProjectView>(
  options: CollaborationProjectViewOption<View>[]
) {
  const available = new Map<string, CollaborationProjectViewOption<View>>(
    options.map(option => [option.id, option])
  )
  return Object.keys(workbenchViews).flatMap(id => available.get(id) ?? [])
}

export function FlatProjectViewSwitcher<View extends CollaborationProjectView>({
  ariaLabel,
  compact,
  compactIcon,
  containerRef,
  onChange,
  options,
  value,
  workbench,
}: ProjectViewSwitcherProps<View>) {
  const views = workbench ? orderWorkbenchViews(options) : options
  if (compact) {
    return (
      <span
        ref={containerRef}
        className={
          workbench
            ? 'inline-flex max-w-full items-center'
            : 'electron-titlebar-interactive-region relative z-10 ml-2 inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-2.5 text-xs text-text-secondary md:min-h-8'
        }
      >
        <SelectRoot
          value={normalizeSelectValue(value)}
          onValueChange={selectedValue => {
            if (selectedValue !== null) return onChange(selectedValue as View)
          }}
        >
          <SelectTrigger
            data-testid="collaboration-project-view-select"
            data-available-views={views.map(option => option.id).join(' ')}
            density="compact"
            appearance={workbench ? 'outline' : 'plain'}
            aria-label={ariaLabel ?? '视图切换'}
            className="min-w-0 flex-1 cursor-pointer"
          />
          <SelectContent>
            {views.map(option => (
              <SelectItem key={option.id} value={String(option.id)}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </SelectRoot>
        {!workbench && compactIcon}
      </span>
    )
  }

  if (workbench) {
    return (
      <nav ref={containerRef} aria-label={ariaLabel}>
        <TabsRoot
          value={value}
          onValueChange={next => {
            if (next !== null) onChange(next as View)
          }}
        >
          <TabsList aria-label={ariaLabel} className="project-workbench-tabs">
            {views.map(option => {
              const Icon: LucideIcon = workbenchViews[option.id]
              return (
                <TabsTab
                  key={option.id}
                  value={option.id}
                  type="button"
                  data-testid={option.testId}
                  aria-current={value === option.id ? 'page' : undefined}
                  className="inline-flex items-center gap-1.5 keyboard:focus-visible:ring-inset"
                >
                  <Icon aria-hidden="true" className="size-4" />
                  {option.label}
                </TabsTab>
              )
            })}
          </TabsList>
        </TabsRoot>
      </nav>
    )
  }

  return (
    <nav
      ref={containerRef}
      aria-label={ariaLabel}
      className="electron-titlebar-interactive-region relative z-10 ml-8 flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5"
    >
      {options.map(option => (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={option.testId}
          key={option.id}
          aria-current={value === option.id ? 'page' : undefined}
          onClick={() => onChange(option.id)}
          className={
            value === option.id
              ? 'rounded-md bg-background px-3.5 py-1 text-sm font-medium text-text-primary shadow-sm'
              : 'rounded-md px-3.5 py-1 text-sm text-text-secondary hover:text-text-primary'
          }
        >
          {option.label}
        </ControlButton>
      ))}
    </nav>
  )
}
