// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { CollaborationParentLink } from '../platform/CollaborationSectionHeader'
import {
  CollaborationCollapsedSidebarControl,
  useCollaborationSidebarControl,
} from '../platform/CollaborationSidebarControl'
import { Folder } from 'lucide-react'
import { createContext, useContext, useState, type ComponentType, type ReactNode } from 'react'
import { TabsList, TabsRoot, TabsTab } from '../controls/Tabs'
import studio from '../agent-form/AgentManagementPage.module.css'
import { Button as ControlButton } from '../markdown/Button'
import { ActiveProjectSettingsPages, type ProjectSettingsPagesProps } from './ProjectSettingsPages'

export interface ProjectSettingsSection {
  content: ReactNode
  group?: { id: string; label: string; testId?: string }
  id: string
  label: string
  testId: string
}

export const ProjectSettingsNavigation = createContext<{
  name: ReactNode
  backLabel: string
  backTestId: string
  activeTestId: string
  onBack(): void
} | null>(null)

export function ProjectSettingsShell({
  ariaLabel,
  layout = 'tabs',
  onSectionChange,
  selectedSectionId,
  sections,
  testId = 'project-settings-shell',
  pageRenderer: Pages = ActiveProjectSettingsPages,
  scopeKey,
}: {
  ariaLabel: string
  layout?: 'tabs' | 'sidebar'
  onSectionChange?(sectionId: string): void
  selectedSectionId?: string
  sections: ProjectSettingsSection[]
  testId?: string
  pageRenderer?: ComponentType<ProjectSettingsPagesProps>
  scopeKey?: string
}) {
  const project = useContext(ProjectSettingsNavigation)
  const sidebarControl = useCollaborationSidebarControl()
  const showSidebarExpand = Boolean(sidebarControl?.collapsed && sidebarControl.onExpand)
  const [internalSelectedId, setInternalSelectedId] = useState(sections[0]?.id ?? '')
  const selectedId = selectedSectionId ?? internalSelectedId
  const selected =
    sections.find(section => section.id === selectedId) ??
    sections.find(section => section.group?.id === selectedId) ??
    sections[0]
  if (!selected) return null

  const navigation = new Map<string, { label: string; testId: string }>()
  for (const section of sections) {
    const group = section.group ?? section
    const entry = navigation.get(group.id) ?? {
      label: group.label,
      testId: group.testId ?? section.testId,
    }
    navigation.set(group.id, entry)
  }
  const activeId = selected.group?.id ?? selected.id
  function navigate(id: string) {
    setInternalSelectedId(id)
    onSectionChange?.(id)
  }

  return (
    <div
      className={`collaboration-project-settings flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [--color-text-muted:var(--color-text-secondary)] ${layout === 'sidebar' ? 'md:flex-row' : ''}`}
      data-testid={testId}
    >
      {layout === 'tabs' ? (
        <aside className={studio.settingsMenu}>
          {showSidebarExpand && <CollaborationCollapsedSidebarControl />}
          {project && (
            <CollaborationParentLink
              icon={Folder}
              label={
                <span
                  data-testid={
                    testId === 'project-settings-shell' ? 'cloud-project-header-title' : undefined
                  }
                >
                  {project.name || project.backLabel}
                </span>
              }
              backLabel={project.backLabel}
              testId={project.backTestId}
              onBack={project.onBack}
            />
          )}
          <h2
            className={project ? studio.settingsTitle : 'sr-only'}
            data-testid={testId + '-group-settings'}
          >
            <span data-testid={project?.activeTestId} aria-current={project ? 'page' : undefined}>
              {ariaLabel}
            </span>
          </h2>
          <nav aria-label={ariaLabel} className="min-w-0">
            <TabsRoot
              value={activeId}
              onValueChange={value => {
                if (typeof value === 'string') navigate(value)
              }}
            >
              <TabsList className={studio.tabs} aria-label={ariaLabel}>
                {[...navigation].map(([id, entry]) => (
                  <TabsTab
                    type="button"
                    key={id}
                    value={id}
                    aria-current={activeId === id ? 'page' : undefined}
                    data-testid={entry.testId}
                  >
                    {entry.label}
                  </TabsTab>
                ))}
              </TabsList>
            </TabsRoot>
          </nav>
        </aside>
      ) : (
        <aside className="collaboration-workspace-menu w-full shrink-0 overflow-x-auto border-b border-border px-3 py-2 md:w-44 md:overflow-y-auto md:border-b-0 md:border-r md:py-5">
          {showSidebarExpand && (
            <CollaborationCollapsedSidebarControl className="mb-2" />
          )}
          <h2
            className="sr-only px-2 pb-2 text-xs font-medium text-text-secondary md:not-sr-only"
            data-testid={`${testId}-group-settings`}
          >
            {ariaLabel}
          </h2>
          <nav aria-label={ariaLabel} className="flex gap-1 md:block md:space-y-0.5">
            {[...navigation].map(([id, entry]) => (
              <ControlButton
                variant="unstyled"
                type="button"
                aria-current={activeId === id ? 'page' : undefined}
                className="flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-left text-sm text-text-secondary hover:bg-muted hover:text-text-primary aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-text-primary keyboard:focus-visible:ring-inset md:min-h-8 md:w-full md:whitespace-normal md:px-2.5"
                data-testid={entry.testId}
                key={id}
                onClick={() => navigate(id)}
              >
                {entry.label}
              </ControlButton>
            ))}
          </nav>
        </aside>
      )}
      <main
        className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain [scrollbar-gutter:stable]"
        data-testid={`${testId}-content`}
      >
        <Pages key={scopeKey} sections={sections} selectedSectionId={selected.id} testId={testId} />
      </main>
    </div>
  )
}
