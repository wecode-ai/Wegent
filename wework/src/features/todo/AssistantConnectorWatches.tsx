import type { AssistantConnector, AssistantConnectorWatch } from '@/api/cloud/assistantConnectors'
import type { StandInRole, StandInSourceConnection } from '@/api/personalStandIn'
import { MenuSelect } from '@/components/common/MenuSelect'
import { useTranslation } from '@/hooks/useTranslation'
import { Field, FieldError, FieldLabel } from '@wegent/collaboration/controls/Field'
import { InlinePanel } from '@wegent/collaboration/controls/InlinePanel'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button } from '@wegent/collaboration/markdown/Button'
import { dequal } from 'dequal'
import { useRef, useState } from 'react'
import {
  ASSISTANT_MARKET_VIEW,
  connectorToolLabel,
  connectorWatchIndex,
} from './standInConnectionSettingsModel'

interface WatchSettings {
  role: StandInRole
  onChange(role: StandInRole): void
  item: AssistantConnector
  disabled: boolean
}

type Query = NonNullable<StandInSourceConnection['arguments']>
type Property = AssistantConnectorWatch['input_schema']['properties'][string]

interface WatchOption {
  value: string
  label: string
  trigger: string
  schema: AssistantConnectorWatch['input_schema']
}

function parseValue(value: string, property: Property): Query[string] | undefined {
  if (property.type === 'boolean')
    return value === 'true' ? true : value === 'false' ? false : undefined
  if (property.type === 'integer' || property.type === 'number') {
    if (property.type === 'integer' && !/^-?\d+$/.test(value)) return
    if (property.type === 'number' && !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))
      return
    const number = Number(value)
    if (!Number.isFinite(number) || (property.type === 'integer' && !Number.isSafeInteger(number)))
      return
    if (property.minimum !== undefined && number < property.minimum) return
    if (property.maximum !== undefined && number > property.maximum) return
    return number
  }
  if (property.type !== 'string') return
  if (property.maxLength !== undefined && value.length > property.maxLength) return
  if (property.pattern) {
    try {
      if (!new RegExp(property.pattern).test(value)) return
    } catch {
      return
    }
  }
  return value
}

export function WatchTargets({
  role,
  onChange,
  disabled,
  targets,
  options,
  testId,
}: Omit<WatchSettings, 'item'> & {
  targets: StandInSourceConnection[]
  options?: WatchOption[]
  testId: string
}) {
  const { t } = useTranslation('common')
  const byAction = options && new Map(options.map(option => [option.value, option]))
  return (
    <ul className="space-y-1" data-testid={testId}>
      {targets.map(target => {
        const option = byAction?.get(target.kind)
        const name = option
          ? [option.label, ...Object.values(target.arguments ?? {})].join(' · ')
          : target.name
        return (
          <li key={target.id} className="flex flex-wrap items-center justify-between gap-1 text-sm">
            <div className="min-w-0">
              <p className="break-all">{name}</p>
              {byAction && (
                <p className="text-text-secondary">
                  {option?.trigger ?? t('standIn.watch.unavailable')}
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="destructive-ghost"
              size="sm"
              disabled={disabled}
              data-testid={`assistant-watch-remove-${target.id}`}
              aria-label={t('standIn.watch.removeTarget', { target: name })}
              onClick={() =>
                onChange({
                  ...role,
                  connections: role.connections?.filter(source => source !== target),
                })
              }
            >
              {t('standIn.watch.remove')}
            </Button>
          </li>
        )
      })}
    </ul>
  )
}

export function AssistantConnectorWatches({ role, onChange, item, disabled }: WatchSettings) {
  const { t } = useTranslation('common')
  const [editing, setEditing] = useState(false)
  const { app, piece, watches } = item
  const targets = connectorWatchIndex(role.connections)?.get(app.slug) ?? []
  const ready = app.auth_type === 'none' || app.connection.status === 'connected'
  const canAdd = ready && watches.length > 0
  if (!canAdd && !targets.length) return null
  const options = watches.map(action => ({
    value: action.name,
    schema: action.input_schema,
    trigger: t(`standIn.watch.modes.${action.mode ?? 'updated'}`),
    label: connectorToolLabel(t, action.name, item.titles?.[action.name]),
  }))

  const add = (kind: string, label: string, args: Query) => {
    const name = [app.name, label, ...Object.values(args)].join(' · ')
    const source = {
      providerId: ASSISTANT_MARKET_VIEW,
      profile: app.slug,
      id: crypto.randomUUID(),
      kind,
      name: Array.from(name).slice(0, 120).join(''),
      arguments: args,
      policy: { automatic: true, askBeforeAct: true },
    }
    onChange({ ...role, connections: [...(role.connections ?? []), source] })
    setEditing(false)
  }

  return (
    <div className="space-y-2">
      {targets.length > 0 && (
        <>
          <h5 className="text-sm font-medium">{t('standIn.watch.targets')}</h5>
          <WatchTargets
            role={role}
            disabled={disabled}
            onChange={onChange}
            targets={targets}
            options={options}
            testId={`assistant-watch-targets-${piece}`}
          />
          {!ready && (
            <p className="text-sm text-text-secondary">{t('standIn.watch.disconnected')}</p>
          )}
        </>
      )}
      {canAdd &&
        (editing ? (
          <WatchEditor
            piece={piece}
            disabled={disabled}
            targets={targets}
            options={options}
            onAdd={add}
            onClose={() => setEditing(false)}
          />
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            data-testid={`assistant-watch-open-${piece}`}
            onClick={() => setEditing(true)}
          >
            {t('standIn.watch.open')}
          </Button>
        ))}
    </div>
  )
}

interface WatchQueryProps {
  piece: string
  disabled: boolean
  targets: StandInSourceConnection[]
  onAdd(kind: string, label: string, args: Query): void
  onClose(): void
}

function WatchEditor({ options, ...props }: WatchQueryProps & { options: WatchOption[] }) {
  const { t } = useTranslation('common')
  const { piece, disabled, onClose } = props
  const [selected, setSelected] = useState(options[0].value)
  const action = options.find(option => option.value === selected) ?? options[0]
  return (
    <InlinePanel
      className="space-y-3"
      onEscape={onClose}
      aria-label={t('standIn.watch.open')}
      restoreFocus={`[data-testid="assistant-watch-open-${piece}"]`}
    >
      {options.length > 1 ? (
        <MenuSelect
          field
          label={t('standIn.watch.action')}
          testId={`assistant-watch-action-${piece}`}
          disabled={disabled}
          value={action.value}
          options={options}
          onChange={setSelected}
        />
      ) : (
        <h5 className="text-sm font-medium">{action.label}</h5>
      )}
      <div className="space-y-1 text-sm">
        <p aria-live="polite" data-testid={`assistant-watch-mode-${piece}`}>
          {action.trigger}
        </p>
        <p className="text-text-secondary">{t('standIn.watch.description')}</p>
      </div>
      <WatchQuery key={action.value} {...props} action={action} />
    </InlinePanel>
  )
}

function WatchQuery({
  piece,
  disabled,
  targets,
  action,
  onAdd,
  onClose,
}: WatchQueryProps & { action: WatchOption }) {
  const { t } = useTranslation('common')
  const [values, setValues] = useState<Record<string, string>>({})
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const form = useRef<HTMLFormElement>(null)
  const [attempt, setAttempt] = useState(0)
  useFocusRequest(form, attempt, { enabled: attempt > 0, selector: '[aria-invalid="true"]' })
  const [duplicate, setDuplicate] = useState<StandInSourceConnection[]>()
  const { value: selected, schema } = action
  const args: Query = {}
  const fields = Object.entries(schema.properties ?? {}).map(([key, property]) => {
    const label = t(`standIn.watch.fields.${key}`, { defaultValue: property.description || key })
    const required = schema.required?.includes(key)
    const value = values[key] ?? ''
    const raw = value.trim()
    const parsed = raw ? parseValue(raw, property) : undefined
    if (parsed !== undefined) args[key] = parsed
    const error =
      parsed === undefined && (raw || required)
        ? t(raw ? 'standIn.watch.invalid' : 'standIn.watch.required', { field: label })
        : ''
    return {
      key,
      property,
      value,
      required,
      label: required ? label : t('standIn.watch.optional', { field: label }),
      error,
    }
  })
  const invalid = fields.some(field => field.error)
  return (
    <form
      ref={form}
      className="space-y-3"
      noValidate
      onSubmit={event => {
        event.preventDefault()
        if (disabled) return
        if (invalid) {
          setAttempt(previous => previous + 1)
          return
        }
        if (
          targets.some(target => target.kind === selected && dequal(target.arguments ?? {}, args))
        ) {
          setDuplicate(targets)
          return
        }
        onAdd(selected, action.label, args)
      }}
    >
      {fields.map(({ key, property, value, label, required, error }) => {
        const testId = `assistant-watch-field-${piece}-${key}`
        const update = (next: string) => {
          setDuplicate(undefined)
          setValues(current => ({ ...current, [key]: next }))
        }
        const message = (attempt > 0 || touched[key]) && error
        if (property.type === 'boolean')
          return (
            <MenuSelect
              field
              key={key}
              label={label}
              testId={testId}
              disabled={disabled}
              value={value}
              placeholder={t('standIn.watch.unset')}
              error={message}
              options={[
                ...(!required ? [{ value: '', label: t('standIn.watch.unset') }] : []),
                { value: 'true', label: t('standIn.watch.yes') },
                { value: 'false', label: t('standIn.watch.no') },
              ]}
              onChange={update}
            />
          )
        // A native number input can turn malformed input into an apparent empty
        // value. Keep that text so an invalid optional filter cannot be dropped.
        return (
          <Field key={key} invalid={!!message}>
            <FieldLabel>{label}</FieldLabel>
            <TextField
              data-testid={testId}
              type="text"
              inputMode={
                property.type === 'integer'
                  ? 'numeric'
                  : property.type === 'number'
                    ? 'decimal'
                    : undefined
              }
              autoComplete="off"
              required={required}
              value={value}
              disabled={disabled}
              placeholder={t(`standIn.watch.examples.${key}`, { defaultValue: '' })}
              onChange={event => update(event.currentTarget.value)}
              onBlur={() => setTouched(current => ({ ...current, [key]: true }))}
            />
            {message && <FieldError>{message}</FieldError>}
          </Field>
        )
      })}
      {duplicate === targets && (
        <p className="text-sm text-destructive" role="alert">
          {t('standIn.watch.duplicate')}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          type="button"
          data-testid={`assistant-watch-cancel-${piece}`}
          onClick={onClose}
        >
          {t('standIn.watch.cancel')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          type="submit"
          data-testid={`assistant-watch-add-${piece}`}
          disabled={disabled}
        >
          {t('standIn.watch.add')}
        </Button>
      </div>
    </form>
  )
}
