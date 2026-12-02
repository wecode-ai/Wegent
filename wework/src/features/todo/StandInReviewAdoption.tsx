import { diffLines } from 'diff'
import { useMemo, useState } from 'react'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Check } from 'lucide-react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { StandInSettingsError } from './StandInSettingsLayout'

export function StandInReviewAdoption({
  name,
  baseline,
  current,
  candidate,
  receiptKey,
  version,
  linked,
  save,
}: {
  name: string
  baseline: string
  current?: string
  candidate: string
  receiptKey: string
  version: number
  linked: boolean
  save(previous: string, next: string): Promise<number>
}) {
  const { t } = useTranslation('common', { keyPrefix: 'standIn.workspace.learning_report' })
  const [expanded, setExpanded] = useState(true)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [edited, setEdited] = useState(candidate)
  const [confirmed, setConfirmed] = useState(false)
  const changes = useMemo(
    () => diffLines(baseline, edited).filter(part => part.added || part.removed),
    [baseline, edited]
  )
  const next = edited
  const applied =
    confirmed ||
    (current !== baseline &&
      (current === candidate || localStorage.getItem(receiptKey) === String(version)))
  const stale = current !== undefined && current !== baseline && !applied
  const apply = async () => {
    setSaving(true)
    setError(null)
    try {
      const savedVersion = await save(baseline, next)
      setConfirmed(true)
      localStorage.setItem(receiptKey, String(savedVersion))
      setExpanded(false)
    } catch (cause) {
      setError(getStandInErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }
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
              <div
                className="overflow-hidden rounded-lg border border-border text-sm"
                data-testid="stand-in-review-diff"
              >
                {changes.map((part, index) => (
                  <div key={index} className={part.added ? 'bg-success/10' : 'bg-destructive/10'}>
                    {part.value
                      .replace(/\n$/, '')
                      .split('\n')
                      .map((line, i) => (
                        <div key={i} className="flex gap-2 px-2 py-0.5">
                          <span className={part.added ? 'text-success' : 'text-destructive'}>
                            {part.added ? '+' : '−'}
                          </span>
                          <span className="min-w-0 whitespace-pre-wrap break-words">{line}</span>
                        </div>
                      ))}
                  </div>
                ))}
              </div>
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
            <StandInSettingsError error={error} />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={saving || current === undefined || next === baseline}
                data-testid="stand-in-review-confirm"
                onClick={() => void apply()}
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
