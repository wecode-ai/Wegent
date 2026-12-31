// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { LocalDeviceApp, LocalDeviceSkill } from '@wegent/chat-core/runtime-composer-catalog'
import { BookOpen } from 'lucide-react'
import { useCallback, useMemo, useRef } from 'react'

import { ComposerAutocompleteInput } from '../composer/ComposerAutocompleteInput'
import type { ComposerInputHandle } from '../composer/composerInputTypes'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import type { AgentFormField } from './AgentFormDialog'
import type { UnifiedAgentPluginRef } from './types'

export function AgentPromptEditor({
  busy,
  field,
  reference,
  onFocus,
  plugins,
  skills,
  translate,
}: {
  busy: boolean
  field: AgentFormField
  reference?: { label: string; hint: string }
  onFocus?(): void
  plugins: UnifiedAgentPluginRef[]
  skills: AgentCapabilitySkill[]
  translate: CollaborationTranslate
}) {
  const editorRef = useRef<HTMLElement | null>(null)
  const input = useRef<ComposerInputHandle | null>(null)
  const composerSkills = useMemo(() => skills.map(toComposerSkill), [skills])
  const composerPlugins = useMemo(() => plugins.map(toComposerPlugin), [plugins])
  const listSkills = useCallback(async () => composerSkills, [composerSkills])
  const listPlugins = useCallback(async () => composerPlugins, [composerPlugins])

  return (
    <div className="min-w-0 space-y-1.5 text-sm text-text-secondary" onFocus={onFocus}>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="font-medium text-text-primary">{field.label}</span>
        {reference ? (
          <Button
            type="button"
            variant="unstyled"
            className="inline-flex min-h-7 items-center gap-1 rounded-md text-focus hover:underline"
            disabled={busy || field.disabled}
            data-testid={`${field.testId}-reference`}
            onClick={() => {
              const editor = input.current
              editor?.captureInsertion?.()?.insertText(editor.getValue() ? ' $' : '$')
            }}
          >
            <BookOpen aria-hidden="true" className="h-4 w-4" />
            {reference.label}
          </Button>
        ) : null}
      </div>
      <ComposerAutocompleteInput
        ref={input}
        ariaLabel={field.label}
        canSend={false}
        className={`${reference ? 'min-h-[9.7em] md:min-h-[10.8em] max-h-72' : 'min-h-24 max-h-48'} overflow-y-auto rounded-lg border border-border bg-background px-3 py-2.5 text-base leading-relaxed text-text-primary outline-none transition-[border-color,box-shadow] placeholder:text-text-secondary keyboard:focus:border-focus keyboard:focus:ring-2 keyboard:focus:ring-focus/15`}
        disabled={busy || field.disabled}
        onChange={field.onChange}
        onListLocalApps={listPlugins}
        onListLocalSkills={listSkills}
        onSubmit={() => undefined}
        placeholder={field.placeholder ?? ''}
        rows={reference ? 7 : 5}
        sendKey="cmd_enter"
        skillMenuClassName="w-[var(--anchor-width)]"
        testId={field.testId}
        textareaRef={editorRef}
        translate={translate}
        value={field.value}
      />
      {reference ? <p className="leading-5">{reference.hint}</p> : null}
    </div>
  )
}

export function toComposerSkill(skill: AgentCapabilitySkill): LocalDeviceSkill {
  const namespace = skill.namespace || 'default'
  return {
    name: skill.name,
    description: skill.displayName || skill.name,
    path: `skill:///${namespace}/${skill.name}/SKILL.md`,
    source: 'agents',
    scope: 'system',
    source_label: namespace,
    origin: 'wegent',
  }
}

export function toComposerPlugin(plugin: UnifiedAgentPluginRef): LocalDeviceApp {
  return {
    id: plugin.id,
    name: plugin.displayName || plugin.pluginName,
    pluginKey: plugin.pluginName,
    description: plugin.description || plugin.marketplaceId,
    isAccessible: true,
    isEnabled: true,
    source: 'codex-app',
    skillPath: `plugin://${plugin.pluginName}@${plugin.marketplaceId}`,
  }
}
