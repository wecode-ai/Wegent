// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Folder, LayoutTemplate } from 'lucide-react'
import { useState, type ComponentProps } from 'react'
import { CollaborationTemplatePage } from '../templates/CollaborationTemplatePage'
import { TemplateDestinationDialog } from '../templates/TemplateDestinationDialog'
import type { TemplateRecord } from '../templates/types'
import type { CollaborationProject } from '../types'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import section from './CollaborationSection.module.css'
import { platformMessages } from './platformMessages'

type Destination = ComponentProps<typeof TemplateDestinationDialog>

export function ProjectTemplates({
  store,
  onBack,
  onCreate,
  onApplied,
  ...destination
}: Pick<
  Destination,
  'api' | 'navigationApis' | 'canOpenProject' | 'agentConfiguration' | 'locale' | 'catalog'
> & {
  store: ComponentProps<typeof CollaborationTemplatePage>['store']
  onBack(): void
  onCreate(record: TemplateRecord): void
  onApplied(project: CollaborationProject, hasRule: boolean): void
}) {
  const { locale, api } = destination
  const messages = platformMessages[locale]
  const [selected, setSelected] = useState<TemplateRecord>()
  return (
    <div className="flex h-full min-w-0 flex-col">
      <CollaborationSectionHeader
        icon={LayoutTemplate}
        title={messages.templates}
        parent={{
          icon: Folder,
          label: messages.projects,
          testId: 'collaboration-templates-back',
          onBack,
        }}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={section.body}>
          <CollaborationTemplatePage
            inSection
            store={store}
            locale={locale}
            onUse={onCreate}
            onUseExisting={api.projects.createCollaborationGroup ? setSelected : undefined}
          />
        </div>
      </div>
      {selected && (
        <TemplateDestinationDialog
          {...destination}
          intent="existing"
          currentUserId={store.library.ownerId}
          record={selected}
          onCreate={() => {
            setSelected(undefined)
            onCreate(selected)
          }}
          onClose={() => setSelected(undefined)}
          onApplied={project => {
            setSelected(undefined)
            onApplied(
              project,
              Boolean(selected.document.spec.resources.collaboration.project.taskAssignment)
            )
          }}
        />
      )}
    </div>
  )
}
