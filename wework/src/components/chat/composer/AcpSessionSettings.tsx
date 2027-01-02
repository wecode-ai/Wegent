import { useId, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import type {
  AcpConfigChange,
  AcpConfigValues,
  AcpSessionConfig,
  AcpSessionOption,
} from '@wegent/chat-core/runtime-composer-api'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Field, FieldDescription, FieldLabel } from '@wegent/collaboration/controls/Field'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

function SessionField({
  option,
  value,
  onChange,
  disabled,
}: {
  option: AcpSessionOption
  value: boolean | string
  onChange: (value: string | boolean) => void
  disabled: boolean
}) {
  const { t } = useTranslation('common')
  const label = option.name || (option.mode ? t('acpConfig.mode') : option.id)
  const testId = 'acp-config-' + (option.mode ? 'mode' : option.id)
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      {typeof value === 'boolean' ? (
        <Switch
          data-testid={testId}
          aria-label={label}
          checked={value}
          disabled={disabled}
          onCheckedChange={onChange}
        />
      ) : (
        <SelectField
          testId={testId}
          accessibleLabel={label}
          value={value}
          disabled={disabled}
          options={Object.values(option.choices).map(item => ({
            value: item.value,
            label: item.group ? item.group + ' · ' + item.name : item.name,
            description: item.description ?? undefined,
          }))}
          onChange={onChange}
        />
      )}
      {option.description && <FieldDescription>{option.description}</FieldDescription>}
    </Field>
  )
}

export function AcpSessionSettings({
  busy,
  sessionConfig,
}: {
  busy: boolean
  sessionConfig: (change?: AcpConfigChange) => Promise<AcpSessionConfig>
}) {
  const { t } = useTranslation('common')
  const titleId = useId()
  const [state, setState] = useState<'closed' | 'loading' | 'ready' | 'saving' | 'error'>('closed')
  const [snapshot, setSnapshot] = useState<AcpSessionConfig>()
  const [changes, setChanges] = useState<AcpConfigValues>({})
  const [dirty, setDirty] = useState(false)
  const title = t('acpConfig.title')
  const open = async () => {
    setState('loading')
    setSnapshot(undefined)
    setDirty(false)
    try {
      const next = await sessionConfig()
      setSnapshot(next)
      setChanges(next.pending ?? {})
      setState('ready')
    } catch {
      setState('error')
    }
  }
  const save = async () => {
    if (!snapshot?.revision) return
    setState('saving')
    try {
      await sessionConfig({ revision: snapshot.revision, changes })
      setState('closed')
    } catch {
      setState('error')
    }
  }
  const close = () => setState('closed')
  const saving = state === 'saving'
  const options = state === 'closed' ? [] : Object.values(snapshot?.options ?? {})
  return (
    <>
      <Tooltip label={title}>
        <IconButton
          type="button"
          density="compact"
          aria-label={title}
          data-testid="acp-session-config"
          disabled={busy}
          pending={state === 'loading'}
          onClick={() => void open()}
        >
          <SlidersHorizontal aria-hidden="true" />
        </IconButton>
      </Tooltip>
      {state !== 'closed' && state !== 'loading' && (
        <DialogSurface
          inline={false}
          onClose={dirty || saving ? undefined : close}
          onOutsidePress={dirty || saving ? undefined : close}
          render={
            <div
              aria-labelledby={titleId}
              className="flex max-h-[85dvh] w-[min(520px,92vw)] flex-col gap-4 rounded-[20px] border border-border bg-background p-5 text-text-primary shadow-lg"
            />
          }
        >
          <h2 id={titleId} className="text-base font-medium">
            {title}
          </h2>
          {state === 'error' && (
            <p role="alert" className="text-sm text-destructive">
              {t('acpConfig.error')}
            </p>
          )}
          {snapshot && (
            <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
              <p className="text-sm text-text-secondary">
                {t(options.length ? 'acpConfig.help' : 'acpConfig.empty')}
              </p>
              {options.map(item => (
                <SessionField
                  key={item.id}
                  option={item}
                  disabled={saving}
                  value={Object.hasOwn(changes, item.id) ? changes[item.id] : item.current}
                  onChange={value => {
                    const next = { ...changes, [item.id]: value }
                    if (value === item.current) delete next[item.id]
                    setChanges(next)
                    setDirty(true)
                  }}
                />
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              className="max-md:min-h-11"
              data-testid="acp-config-cancel"
              disabled={saving}
              onClick={close}
            >
              {t(dirty ? 'acpConfig.discard' : 'acpConfig.close')}
            </Button>
            {options.length > 0 && (
              <Button
                type="button"
                className="max-md:min-h-11"
                data-testid="acp-config-save"
                disabled={saving || !dirty || busy}
                onClick={() => void save()}
              >
                {t('acpConfig.save')}
              </Button>
            )}
          </div>
        </DialogSurface>
      )}
    </>
  )
}
