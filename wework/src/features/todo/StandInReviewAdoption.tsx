import { StandInPromptDiff } from './StandInPromptDiff'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { sha256Hex } from '@/api/fileHash'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Check } from 'lucide-react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { PersonalAssistantDefinitionSaveError } from './personalAssistantDeviceSettings'
import { StandInSettingsError } from './StandInSettingsLayout'

export function StandInReviewUndo({
  current,
  previous,
  testId,
  disabled,
  onConfirm,
}: {
  current: string
  previous: string
  testId: string
  disabled: boolean
  onConfirm(): void
}) {
  const { t } = useTranslation('common', { keyPrefix: 'standIn.workspace' })
  return (
    <>
      <p className="text-xs text-text-secondary">{t('ghost_restore_to')}</p>
      <StandInPromptDiff before={current} after={previous} testId={testId + '-diff'} />
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 md:min-h-8"
        data-testid={testId}
        disabled={disabled}
        onClick={onConfirm}
      >
        {t('ghost_undo')}
      </Button>
    </>
  )
}

export function StandInReviewAdoption({
  name,
  baseline,
  current,
  candidate,
  receiptKey,
  version,
  linked,
  reload,
  requestLeave,
  save,
}: {
  name: string
  baseline: string
  current?: string
  candidate: string
  receiptKey: string
  version: number
  linked: boolean
  reload(): void
  requestLeave(action: () => void): void
  save(previous: string, next: string, expectedVersion?: number): Promise<number>
}) {
  const { t } = useTranslation('common', { keyPrefix: 'standIn.workspace.learning_report' })
  const [expanded, setExpanded] = useState(true)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [edited, setEdited] = useState(candidate)
  const [confirmed, setConfirmed] = useState<{
    version: number
    prompt: string
    pendingFromVersion?: number
  } | null>(null)
  const next = edited
  const matchesConfirmed = Boolean(
    confirmed && version === confirmed.version && current === confirmed.prompt
  )
  const awaitingReload = Boolean(
    confirmed &&
    confirmed.pendingFromVersion !== undefined &&
    version === confirmed.pendingFromVersion &&
    current === baseline
  )
  if (confirmed) {
    if (matchesConfirmed && confirmed.pendingFromVersion !== undefined) {
      setConfirmed({ version: confirmed.version, prompt: confirmed.prompt })
    } else if (!matchesConfirmed && !awaitingReload) {
      setConfirmed(null)
      setExpanded(true)
    }
  }
  // A cloud edit can change the prompt without advancing the device version.
  const [savedReceipt, setSavedReceipt] = useState(() => localStorage.getItem(receiptKey))
  const receipt = useMemo(
    () =>
      createAsyncResource(receiptKey, async () => {
        if (current === undefined || current === baseline) return
        if (!savedReceipt?.startsWith(version + ':')) return
        if (matchesConfirmed || savedReceipt === version + ':' + (await sha256Hex(current)))
          return current
      }),
    [receiptKey, savedReceipt, version, current, baseline, matchesConfirmed]
  )
  const { data: adopted, settled } = useSyncExternalStore(receipt.subscribe, receipt.getSnapshot)
  const hasReceipt = adopted !== undefined && adopted === current
  const applied =
    matchesConfirmed ||
    awaitingReload ||
    hasReceipt ||
    (current !== undefined && current !== baseline && current === candidate)
  const stale = current !== undefined && current !== baseline && !applied
  const recordReceipt = (value: string) => {
    localStorage.setItem(receiptKey, value)
    setSavedReceipt(value)
  }
  const saveReview = async (restoreFrom?: string) => {
    setSaving(true)
    setError(null)
    try {
      if (restoreFrom !== undefined) {
        await save(restoreFrom, baseline, version)
        setSavedReceipt(null)
        localStorage.removeItem(receiptKey)
        setConfirmed(null)
        setExpanded(true)
        return
      }
      const digest = await sha256Hex(next)
      const savedVersion = await save(baseline, next)
      setConfirmed({
        version: savedVersion,
        prompt: next,
        pendingFromVersion: savedVersion !== version ? version : undefined,
      })
      recordReceipt(savedVersion + ':' + digest)
      setExpanded(false)
    } catch (cause) {
      setError(getStandInErrorMessage(cause))
      if (
        restoreFrom !== undefined &&
        cause instanceof PersonalAssistantDefinitionSaveError &&
        cause.code === 'cloud_definition_save_unconfirmed' &&
        cause.saved.version === version + 1 &&
        savedReceipt &&
        localStorage.getItem(receiptKey) === savedReceipt
      ) {
        // Advance only the device version. The original digest must still match after reload.
        recordReceipt(cause.saved.version + savedReceipt.slice(savedReceipt.indexOf(':')))
        reload()
      }
    } finally {
      setSaving(false)
    }
  }
  if (!settled && stale) return <p role="status">{t('standIn.loading', { keyPrefix: '' })}</p>
  return (
    <section
      className="my-3 space-y-3 rounded-xl border border-border p-4"
      data-testid="stand-in-review-adoption"
    >
      <h3 className="flex items-center gap-2 text-base font-medium" role="status">
        {applied && <Check className="size-4" aria-hidden="true" />}
        {t(applied ? 'applied' : 'candidate_title')}
      </h3>
      <p className="text-sm text-text-secondary">
        {t(applied ? 'applied_to' : stale ? 'stale' : 'apply_scope', { name })}
      </p>
      <StandInSettingsError error={error} />
      {hasReceipt && !linked && (
        <StandInReviewUndo
          current={adopted}
          previous={baseline}
          testId="stand-in-review-undo"
          disabled={saving}
          onConfirm={() => requestLeave(() => void saveReview(adopted))}
        />
      )}
      {!applied &&
        !stale &&
        (expanded ? (
          <>
            {editing ? (
              <label className="block space-y-1 text-sm">
                <span className="font-medium">{t('new_duties')}</span>
                <Textarea
                  data-testid="stand-in-review-editor"
                  rows={9}
                  value={edited}
                  disabled={saving}
                  onChange={e => setEdited(e.target.value)}
                />
              </label>
            ) : (
              <StandInPromptDiff before={baseline} after={edited} testId="stand-in-review-diff" />
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              data-testid="stand-in-review-toggle-editor"
              onClick={() => setEditing(!editing)}
            >
              {t(editing ? 'show_diff' : 'edit_candidate')}
            </Button>
            {edited !== candidate && (
              <p className="text-sm text-text-secondary">{t('edited_scores')}</p>
            )}
            {linked && <p className="text-sm text-text-secondary">{t('copy_team_notice')}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={saving || current === undefined || next === baseline}
                data-testid="stand-in-review-confirm"
                onClick={() => void saveReview()}
              >
                {t(saving ? 'applying' : next.trim() ? 'confirm_apply' : 'confirm_clear')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                data-testid="stand-in-review-cancel"
                onClick={() => {
                  setEditing(false)
                  setExpanded(false)
                }}
              >
                {t('cancel_apply')}
              </Button>
            </div>
          </>
        ) : (
          <Button size="sm" data-testid="stand-in-review-preview" onClick={() => setExpanded(true)}>
            {t('preview_apply')}
          </Button>
        ))}
    </section>
  )
}
