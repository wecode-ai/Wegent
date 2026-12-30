// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from 'react'
import { AgentFormDialog, type AgentFormField } from '../agent-form/AgentFormDialog'
import { agentEditorMessages } from '../agent-form/agentEditorMessages'
import type { CollaborationLocale } from '../i18n'
import type { AgentProfile, CollaborationAgentAccess } from '../ports/SharedWorkspaceApi'
import { agentAccessMessages } from './agentAccessMessages'
import { usePanelData } from './usePanelData'

interface Props {
  access: CollaborationAgentAccess
  teamId: number
  ownerLabel: string
  locale: CollaborationLocale
  onClose(): void
  onSaved(): Promise<void>
}

// A maintainer can only load the public profile and this team's instructions.
// Never initialize the owner's Bot, device, model or credential editor here.
export function MaintainedAgentForm({
  access,
  teamId,
  ownerLabel,
  locale,
  onClose,
  onSaved,
}: Props) {
  const load = useCallback(() => access.profile(teamId), [access, teamId])
  const profile = usePanelData(load)
  const [draft, setDraft] = useState<AgentProfile>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const value = draft ?? profile.data
  const copy = agentAccessMessages[locale]
  const labels = agentEditorMessages[locale]
  const field = (key: Exclude<keyof AgentProfile, 'version'>, label: string): AgentFormField => ({
    label,
    testId: 'agent-profile-' + key,
    value: value?.[key] ?? '',
    onChange: next => {
      if (value) setDraft({ ...value, [key]: next })
    },
  })
  async function save() {
    if (!draft || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await access.saveProfile(teamId, draft)
    } catch {
      setFailed(true)
      setBusy(false)
      return
    }
    await onSaved()
  }
  return (
    <AgentFormDialog
      title={copy.edit}
      description={copy.hintProfile}
      busy={busy}
      loading={profile.loading}
      loadingLabel={copy.loading}
      error={profile.error ? copy.failed : failed ? copy.saveError : null}
      retry={profile.error ? { label: copy.retry, onClick: profile.refresh } : undefined}
      labels={{
        profile: labels.profile,
        owner: copy.owner,
        cancel: copy.cancel,
        close: copy.cancel,
        advanced: labels.tools,
        advancedDescription: copy.hintProfile,
      }}
      displayName={field('display_name', copy.name)}
      introduction={{ ...field('description', labels.introduction), placeholder: labels.introHint }}
      category={{
        ...field('category', labels.category),
        options: Object.entries(labels.categories).map(([value, label]) => ({ value, label })),
      }}
      prompt={field('instructions', copy.instructions)}
      advanced={<p className="mt-2 text-sm text-text-secondary">{copy.hintProfile}</p>}
      ownerLabel={ownerLabel}
      onClose={onClose}
      onSave={() => void save()}
      saveDisabled={!draft?.display_name.trim()}
      saveLabel={copy.save}
      savingLabel={copy.loading}
      testIds={{
        backdrop: 'agent-profile-backdrop',
        dialog: 'agent-profile',
        error: 'agent-profile-error',
        save: 'agent-profile-save',
        close: 'agent-profile-close',
      }}
    />
  )
}
