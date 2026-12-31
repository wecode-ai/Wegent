import { parseComposerReferences } from '@wegent/collaboration/composer'
import type { useReferencedTeamPrompt } from './useReferencedTeamPrompt'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { StandInSettingsError } from './StandInSettingsLayout'
import { useMemo, useState } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  CollapsibleRoot,
  CollapsibleTrigger,
  CollapsiblePanel,
} from '@wegent/collaboration/controls/Collapsible'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import {
  ComposerCatalogContext,
  type ComposerCatalogBinding,
} from '@/components/chat/composer/ComposerCatalogContext'
import type { StandInRole } from '@/api/personalStandIn'
import { useTranslation } from '@/hooks/useTranslation'
import type { AssistantCopy } from './useAssistantCopy'

export function StandInRequirements({
  copy,
  catalog,
  role,
  teamPrompt,
  onChange,
  disabled,
  onSave,
}: {
  teamPrompt: ReturnType<typeof useReferencedTeamPrompt>
  copy: AssistantCopy
  catalog: ComposerCatalogBinding
  role: StandInRole
  onChange(update: (current: StandInRole) => StandInRole): void
  disabled: boolean
  onSave(): void
}) {
  const { t } = useTranslation('common')
  const draft = copy.imported?.edited ?? copy.imported?.draft
  const editPrompt = teamPrompt.linked
    ? teamPrompt.setPrompt
    : (prompt: string) => onChange(current => ({ ...current, prompt }))
  return (
    <div className="space-y-2">
      <h2 className="font-medium">{t('standIn.personal.requirements')}</h2>
      {teamPrompt.error != null && (
        <StandInSettingsError
          error={getStandInErrorMessage(teamPrompt.error, 'load_environment_failed')}
          retry={{ testId: 'stand-in-team-prompt-retry', onClick: teamPrompt.retry }}
        />
      )}
      {teamPrompt.ready && (
        <ComposerCatalogContext.Provider value={catalog}>
          <BufferedChatInput
            value={teamPrompt.linked ? (teamPrompt.prompt ?? role.prompt) : role.prompt}
            onChange={editPrompt}
            onDraftEdit={editPrompt}
            onSubmit={() => onSave()}
            disabled={disabled}
            clearOnSubmit={false}
            allowEmptySubmit
            inputTestId="stand-in-prompt"
            variant="desktop"
            presentation="configuration"
            placeholder={t('standIn.personal.requirements_placeholder')}
            showProjectWorkBar={false}
            showWorkspaceMenu={false}
            showExecutionTools={false}
            onSetGoal={() => onChange(current => ({ ...current, goalMode: true }))}
            goalDraftActive={Boolean(role.goalMode)}
            onCancelGoalDraft={() => onChange(current => ({ ...current, goalMode: false }))}
          />
          {draft && draft.references.size > 0 && (
            <ImportedReferences
              references={draft.references}
              prompt={role.prompt}
              edit={editPrompt}
              disabled={disabled}
            />
          )}
          {draft && draft.missing.length > 0 && !copy.error && (
            <div className="flex flex-wrap items-center gap-x-2 text-sm text-text-secondary">
              <span role="status" className="break-words">
                {t('standIn.personal.skipped_capabilities', { names: draft.missing.join(', ') })}
              </span>
              {catalog.openMarketplace && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-copy-plugins"
                  disabled={disabled}
                  onClick={catalog.openMarketplace}
                >
                  {t('standIn.personal.manage_plugins')}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="assistant-copy-refresh"
                disabled={disabled || copy.blocked}
                onClick={copy.retry}
              >
                {t('standIn.personal.retry_template')}
              </Button>
            </div>
          )}
        </ComposerCatalogContext.Provider>
      )}
    </div>
  )
}

function ImportedReferences({
  references,
  prompt,
  edit,
  disabled,
}: {
  references: ReadonlyMap<string, string>
  prompt: string
  edit(prompt: string): void
  disabled: boolean
}) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const selected = useMemo(
    () => (open ? new Set(parseComposerReferences(prompt).map(item => item.reference)) : null),
    [open, prompt]
  )
  return (
    <CollapsibleRoot className="text-sm text-text-secondary" open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        type="button"
        data-testid="assistant-imported-capabilities"
        className="cursor-pointer"
      >
        {t('standIn.personal.import_capabilities', { count: references.size })}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {selected &&
          [...references].map(([ref, label], index) => (
            <label key={ref} className="flex min-h-11 items-center gap-2 md:min-h-8">
              <Checkbox
                data-testid={'template-reference-' + index}
                disabled={disabled}
                checked={selected.has(ref)}
                onCheckedChange={checked =>
                  edit(
                    checked ? [prompt, ref].filter(Boolean).join(' ') : prompt.replaceAll(ref, '')
                  )
                }
              />
              <span className="min-w-0 break-words">{label}</span>
            </label>
          ))}
      </CollapsiblePanel>
    </CollapsibleRoot>
  )
}
