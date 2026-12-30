// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { TabsRoot, TabsList, TabsPanel, TabsTab } from '../controls/Tabs'
import { useState, type ReactNode } from 'react'

export type ParticipantTab = 'members' | 'agents' | 'groups'

export function CollaborationParticipantsTabs({
  className,
  appearance = 'underline',
  hint,
  agentsContent,
  agentsLabel,
  ariaLabel,
  groupsContent,
  groupsLabel,
  initialTab = 'agents',
  membersContent,
  membersLabel,
  testIdPrefix = 'collaboration-participants',
  tabOrder = ['agents', 'members', 'groups'],
  onTabChange,
}: {
  className?: string
  appearance?: 'underline' | 'surface'
  hint?: string
  agentsContent: ReactNode
  agentsLabel: string
  ariaLabel: string
  groupsContent: ReactNode
  groupsLabel: string
  initialTab?: ParticipantTab
  membersContent?: ReactNode
  membersLabel?: string
  testIdPrefix?: string
  tabOrder?: readonly ParticipantTab[]
  onTabChange?(tab: ParticipantTab): void
}) {
  const [selectedTab, setSelectedTab] = useState<ParticipantTab>(initialTab)
  const availableTabs: Array<{ id: ParticipantTab; label: string }> = [
    {
      id: 'agents',
      label: agentsLabel,
    },
    ...(membersContent && membersLabel
      ? [
          {
            id: 'members' as const,
            label: membersLabel,
          },
        ]
      : []),
    {
      id: 'groups',
      label: groupsLabel,
    },
  ]
  const tabs = tabOrder.flatMap(id => availableTabs.filter(tab => tab.id === id))
  const content = {
    members: membersContent,
    agents: agentsContent,
    groups: groupsContent,
  }
  const value = tabs.some(tab => tab.id === selectedTab) ? selectedTab : tabs[0]?.id
  return (
    <TabsRoot
      className={className}
      value={value}
      onValueChange={next => {
        if (next !== null) {
          setSelectedTab(next)
          onTabChange?.(next)
        }
      }}
    >
      <TabsList
        appearance={appearance}
        aria-label={ariaLabel}
        className={
          appearance === 'surface'
            ? 'w-fit max-w-full overflow-x-auto rounded-lg bg-muted p-1'
            : 'mb-6'
        }
      >
        {tabs.map(tab => (
          <TabsTab
            key={tab.id}
            value={tab.id}
            id={`${testIdPrefix}-tab-${tab.id}`}
            data-testid={`${testIdPrefix}-tab-${tab.id}`}
            appearance={appearance}
            className={
              appearance === 'surface'
                ? 'min-h-9 rounded-md aria-selected:bg-background aria-selected:shadow-sm keyboard:focus-visible:ring-inset'
                : '-mb-px'
            }
          >
            {tab.label}
          </TabsTab>
        ))}
      </TabsList>
      {hint && <p className="mt-3 mb-5 text-sm text-text-secondary">{hint}</p>}
      {tabs.map(tab => (
        <TabsPanel
          key={tab.id}
          value={tab.id}
          id={`${testIdPrefix}-panel-${tab.id}`}
          data-testid={`${testIdPrefix}-panel-${tab.id}`}
        >
          {content[tab.id]}
        </TabsPanel>
      ))}
    </TabsRoot>
  )
}
