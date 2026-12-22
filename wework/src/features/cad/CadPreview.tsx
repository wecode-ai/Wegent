import { CadParts } from './CadParts'
import { useStableEvent } from '@/features/workbench/useStableEvent'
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
  source?: File
  onValidated?: () => void
  onDraft?: (dirty: boolean) => void
  locked?: boolean
  scratch?: boolean
  append?: (request: string) => void
  onSave?: () => void
  onChange?: (content: string) => void
}
const formats: Format[] = ['stl', '3mf', 'step']

export default function CadPreview({
  name,
  content,
  onChange,
  onSave,
  append,
  locked,
  scratch,
  source,
  onDraft,
  onValidated,
}: Props) {
  const { t } = useTranslation('common')
  const [selected, select] = useState(-1)
  const editedContent = useStableEvent((next: string) => {
    onChange?.(next)
    onSave?.()
  })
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
        void saveBlobToDownloads(
          data.blob,
          name.replace(/(?:\.cad\.json|\.[^.]+)$/i, '.' + data.format)
        ).catch(() => setError('export'))
        return
      }
      onValidated?.()
      if (edited) onDraft?.(false)
      setModel(data)
      setDraft({})
      if (edited) {
        editedContent(data.content)
      }
    })
  )
  const request = useCallback(
    (options: Parameters<typeof session.send>[0] = {}) => {
      setBusy(true)
      setError(undefined)
      session.send({ ...options, source })
    },
    [session, source]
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
  const disabled = locked || busy || error === 'engine'
  return (
    <section
      ref={mount}
      data-testid="cad-preview"
      aria-busy={busy}
      className="flex min-w-0 flex-1 flex-col overflow-y-auto text-sm text-text-primary"
    >
      {model && (
        <CadViewport
          features={model.parts}
          part={model.exploded ? -1 : selected}
          exploded={model.exploded}
          explode={
            model.parts.length > 1 && !disabled && !pending
              ? () => {
                  select(-1)
                  request({ explode: !model.exploded })
                }
              : undefined
          }
          mesh={model.mesh}
          append={model.exploded || pending || disabled ? undefined : append}
        />
      )}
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
          {!source && !model.exploded && (
            <CadParts
              parts={model.parts}
              selected={selected}
              select={select}
              disabled={Boolean(disabled || pending)}
              append={append}
              add={onChange ? feature => request({ feature }) : undefined}
            />
          )}
          {!model.exploded && Object.keys(model.parameters).length > 0 && (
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
                <label
                  key={key}
                  className={
                    selected >= 0 && !model.mesh.parts[selected].parameters.includes(key)
                      ? 'hidden'
                      : 'flex w-28 flex-col gap-1 text-xs text-text-secondary'
                  }
                >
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
                      onDraft?.(Object.keys(next).length > 0)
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
                    {t(scratch ? 'cad.applyLocal' : 'cad.apply')}
                  </Button>
                  {pending && (
                    <Button
                      size="sm"
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      data-testid="cad-cancel"
                      onClick={() => {
                        onDraft?.(false)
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
            {formats
              .filter(f => f !== 'step' || !source || /\.ste?p$/i.test(source.name))
              .map(format => (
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
