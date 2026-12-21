import { Check } from 'lucide-react'
import { WorkbenchPreview } from './WorkbenchPreview'
import type { PreparePreview } from './preview'
import { InvocationBindings } from './InvocationBindings'
import { invocationBindings } from './parseBindings'
import { useState } from 'react'
import { Checkbox } from '../controls/Checkbox'
import { DialogForm } from '../controls/DialogForm'
import { TextField } from '../controls/TextField'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import { type Installation, type Release, type WorkbenchParams } from './client'
import type { DiscoverConnectors } from './feeds/bindings'
import type { Labels } from './messages'

export interface Editor {
  created?: boolean
  installation?: Installation
  release: Release
}

interface SettingField {
  title?: string
  type: string
  default?: unknown
  enum?: string[]
  minimum?: number
  maximum?: number
}

interface SettingsSchema {
  properties?: Record<string, SettingField>
  required?: string[]
}

function Setting({
  label,
  field,
  value,
  onChange,
  required,
  id,
}: {
  label: string
  field: SettingField
  value: unknown
  onChange(value: unknown): void
  required: boolean
  id: string
}) {
  if (field.type === 'boolean')
    return (
      <label className="flex items-center gap-2">
        <Checkbox
          data-testid={id}
          checked={value === true}
          onCheckedChange={next => onChange(next === true)}
        />
        {label}
      </label>
    )
  if (Array.isArray(field.enum) && field.enum.every(item => typeof item === 'string'))
    return (
      <label className="grid gap-1">
        {label}
        <SelectField
          accessibleLabel={label}
          testId={id}
          options={field.enum.map(item => ({ value: item, label: item }))}
          value={String(value ?? '')}
          onChange={onChange}
        />
      </label>
    )
  const numeric = field.type === 'number' || field.type === 'integer'
  return (
    <label className="grid gap-1">
      {label}
      <TextField
        data-testid={id}
        required={required}
        type={numeric ? 'number' : 'text'}
        step={field.type === 'integer' ? 1 : 'any'}
        min={field.minimum}
        max={field.maximum}
        value={String(value ?? '')}
        onChange={event => {
          const input = event.currentTarget
          onChange(numeric ? (input.value === '' ? undefined : input.valueAsNumber) : input.value)
        }}
      />
    </label>
  )
}

export function InstallationForm({
  prepare,
  discoverConnectors,
  editor,
  labels,
  onSubmit,
  onCancel,
}: {
  prepare: PreparePreview
  discoverConnectors?: DiscoverConnectors
  editor: Editor
  labels: Labels
  onSubmit(input: WorkbenchParams): void
  onCancel(): void
}) {
  const { installation, release } = editor
  const action = !installation
    ? 'install'
    : installation.release.id === release.id
      ? 'configure'
      : 'upgrade'
  const [name, setName] = useState(installation?.name ?? release.name)
  const { manifest } = release
  const fields = manifest.settingsSchema as SettingsSchema | undefined
  const properties = Object.entries(fields?.properties ?? {}).filter(
    ([key]) => key !== 'connectors' && key !== 'agentIds'
  )
  const [settings, setSettings] = useState<WorkbenchParams>(() =>
    Object.fromEntries(
      properties.map(([key, field]) => [
        key,
        installation?.settings[key] ??
          field.default ??
          (field.type === 'boolean' ? false : undefined),
      ])
    )
  )
  const [selected, setSelected] = useState(() => new Set(installation?.approved))
  const [invalid, setInvalid] = useState(false)
  const optional = manifest.optional ?? []
  const approved = [...manifest.required, ...optional.filter(item => selected.has(item))]
  const renderPermission = (permission: string) => (
    <span className="min-w-0 break-words">
      {Object.hasOwn(labels.permissionNames, permission) ? (
        <>
          {labels.permissionNames[permission]}{' '}
          <span className="ml-1 break-all text-xs text-text-secondary">{permission}</span>
        </>
      ) : (
        permission
      )}
      {action === 'upgrade' && !installation?.approved.includes(permission) && (
        <span className="ml-2 text-text-secondary">{labels.newPermission}</span>
      )}
    </span>
  )

  return (
    <DialogForm
      className="grid min-w-0 gap-5"
      onSubmit={event => {
        event.preventDefault()
        if (
          !name.trim() ||
          (Array.isArray(fields?.required) &&
            fields.required.some(
              key => typeof key !== 'string' || settings[key] == null || settings[key] === ''
            ))
        ) {
          setInvalid(true)
          return
        }
        let bindings: WorkbenchParams
        try {
          bindings = invocationBindings(new FormData(event.currentTarget), approved)
        } catch {
          setInvalid(true)
          return
        }
        onSubmit({
          action,
          name: name.trim(),
          settings: { ...settings, ...bindings },
          installationId: installation?.id,
          revision: installation?.revision,
          releaseId: release.id,
          approved,
        })
      }}
    >
      <div className="grid gap-1">
        <h3 className="font-medium">
          {release.name}
          <span className="ml-2 text-xs text-text-secondary">{release.version}</span>
        </h3>
        <p className="text-text-secondary">{labels.caution}</p>
      </div>
      <WorkbenchPreview
        labels={labels}
        manifest={manifest}
        prepare={signal => prepare({ action: 'preview', releaseId: release.id }, signal)}
      />
      <label className="grid gap-1">
        {labels.name}
        <TextField
          required
          data-testid="workbench-installation-name"
          value={name}
          onChange={event => setName(event.target.value)}
        />
      </label>
      {approved.includes('actions.run') && Boolean(manifest.actions?.length) && (
        <div className="grid gap-1 text-sm" data-testid="workbench-action-grants">
          <p>{labels.background}</p>
          {manifest.actions?.map(({ name, provider, event, collection }) => (
            <code className="break-all" key={name}>
              {event && <bdi>{event} → </bdi>}
              <bdi>{name}</bdi> → {provider} (<bdi>{collection}</bdi>)
            </code>
          ))}
        </div>
      )}
      {manifest.required.length > 0 && (
        <div className="grid gap-2 border-t border-border pt-4">
          <h4 className="font-medium">{labels.required}</h4>
          {manifest.required.map(permission => (
            <div key={permission} className="flex items-start gap-2">
              <Check className="mt-0.5 size-4 shrink-0 text-text-secondary" aria-hidden />
              {renderPermission(permission)}
            </div>
          ))}
        </div>
      )}
      {optional.length > 0 && (
        <div className="grid gap-2 border-t border-border pt-4">
          <h4 className="font-medium">{labels.optional}</h4>
          {optional.map(permission => (
            <label
              key={permission}
              className="flex cursor-pointer items-center gap-2 max-md:min-h-11"
            >
              <Checkbox
                data-testid={'workbench-permission-' + permission}
                checked={selected.has(permission)}
                onCheckedChange={enabled => {
                  const next = new Set(selected)
                  if (enabled) next.add(permission)
                  else next.delete(permission)
                  setSelected(next)
                }}
              />
              {renderPermission(permission)}
            </label>
          ))}
        </div>
      )}
      <InvocationBindings
        approved={approved}
        labels={labels}
        initial={installation?.settings}
        readOperations={manifest.readOperations}
        discover={manifest.readOperations ? discoverConnectors : undefined}
      />
      {properties.length > 0 && (
        <div className="grid gap-3">
          <p className="text-text-secondary">{labels.secrets}</p>
          {properties.map(([key, field]) => (
            <Setting
              key={key}
              id={'workbench-setting-' + key}
              field={field}
              label={typeof field.title === 'string' ? field.title : key}
              value={settings[key]}
              required={Array.isArray(fields?.required) && fields.required.includes(key)}
              onChange={next => setSettings({ ...settings, [key]: next })}
            />
          ))}
        </div>
      )}
      {invalid && (
        <span role="alert" className="text-destructive">
          {labels.invalidSettings}
        </span>
      )}
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <Button type="button" variant="ghost" onClick={onCancel} data-testid="workbench-cancel">
          {labels.cancel}
        </Button>
        <Button type="submit" variant="primary" data-testid="workbench-save">
          {editor.created
            ? labels.installOpen
            : action === 'install'
              ? labels.addWorkbench
              : labels.save}
        </Button>
      </div>
    </DialogForm>
  )
}
