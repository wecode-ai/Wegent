import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useCallback, useState } from 'react'
import type { Format, Result } from './cad.worker'
import { cadSession } from './cadSession'
import { CadViewport } from './CadViewport'

type Model = Extract<Result, { mesh: unknown }>
type Failure = Extract<Result, { error: string }>['error']
interface Props {
  name: string
  content: string
  onSave?: () => void
  onChange?: (content: string) => void
}
const formats: Format[] = ['stl', '3mf', 'step']

export default function CadPreview({ name, content, onChange, onSave }: Props) {
  const { t } = useTranslation('common')
  const [model, setModel] = useState<Model>()
  const [error, setError] = useState<Failure>()
  const [busy, setBusy] = useState(true)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [session] = useState(() =>
    cadSession(content, (data, edited) => {
      setBusy(false)
      if ('error' in data) {
        setError(data.error)
        return
      }
      if ('blob' in data) {
        void saveBlobToDownloads(data.blob, name.replace(/\.cad\.json$/i, '.' + data.format)).catch(
          () => setError('export')
        )
        return
      }
      setModel(data)
      setDraft({})
      if (edited) {
        onChange?.(data.content)
        onSave?.()
      }
    })
  )
  const request = useCallback(
    (options: { format?: Format; parameters?: Record<string, number> } = {}) => {
      setBusy(true)
      setError(undefined)
      session.send(options)
    },
    [session]
  )
  const mount = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return
      request()
      return session.stop
    },
    [session, request]
  )

  const pending = Object.keys(draft).length > 0
  const disabled = busy || error === 'engine'
  return (
    <section
      ref={mount}
      data-testid="cad-preview"
      aria-busy={busy}
      className="flex min-w-0 flex-1 flex-col overflow-y-auto text-sm text-text-primary"
    >
      {model && <CadViewport mesh={model.mesh} />}
      {busy && (
        <p role="status" className="p-3 text-text-secondary">
          {t('cad.processing')}
        </p>
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 px-3 py-2 text-destructive">
          {t(`cad.${error}`)}
          {(error === 'engine' || !model) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="cad-retry"
              onClick={() => request()}
            >
              {t('workbench.workspace_file_retry')}
            </Button>
          )}
        </div>
      )}
      {model && (
        <>
          {Object.keys(model.parameters).length > 0 && (
            <form
              className="flex max-h-56 shrink-0 flex-wrap items-end gap-2 overflow-y-auto px-3 py-2"
              onSubmit={event => {
                event.preventDefault()
                if (disabled || !pending || !onChange) return
                const parameters = { ...model.parameters }
                for (const [key, value] of Object.entries(draft)) parameters[key] = Number(value)
                request({ parameters })
              }}
            >
              {Object.entries(model.parameters).map(([key, n], i) => (
                <label key={key} className="flex w-28 flex-col gap-1 text-xs text-text-secondary">
                  <span className="truncate" title={key}>
                    {key} (mm)
                  </span>
                  <TextField
                    data-testid={`cad-parameter-${i}`}
                    density="compact"
                    type="number"
                    step="any"
                    required
                    min={-100000}
                    max={100000}
                    value={Object.hasOwn(draft, key) ? draft[key] : n}
                    disabled={disabled}
                    readOnly={!onChange}
                    onChange={e => {
                      const next = { ...draft, [key]: e.target.value }
                      if (e.target.value !== '' && Number(e.target.value) === n) delete next[key]
                      setDraft(next)
                      if (error === 'build') setError(undefined)
                    }}
                  />
                </label>
              ))}
              {onChange && (
                <>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={disabled || !pending}
                    data-testid="cad-apply"
                  >
                    {t('cad.apply')}
                  </Button>
                  {pending && (
                    <Button
                      size="sm"
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      data-testid="cad-cancel"
                      onClick={() => {
                        setDraft({})
                        if (error === 'build') setError(undefined)
                      }}
                    >
                      {t('cad.cancel')}
                    </Button>
                  )}
                </>
              )}
            </form>
          )}
          <div className="flex flex-wrap items-center gap-1 border-t border-border px-3 py-2">
            <span className="mr-1 text-text-secondary">{t('cad.download')}</span>
            {formats.map(format => (
              <Button
                key={format}
                size="sm"
                type="button"
                variant="outline"
                disabled={disabled || pending}
                data-testid={`cad-export-${format}`}
                onClick={() => request({ format })}
              >
                {format.toUpperCase()}
              </Button>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
