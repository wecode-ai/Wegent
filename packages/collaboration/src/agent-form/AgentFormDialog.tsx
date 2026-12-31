// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Bot, ChevronRight, LoaderCircle, X } from 'lucide-react'
import { memo, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { DialogForm } from '../controls/DialogForm'
import { DialogSurface } from '../controls/DialogSurface'
import { SelectField } from '../controls/SelectField'
import { Button as ControlButton } from '../markdown/Button'

import type { ProjectAgentOwnerOption } from '../project-agent-config/types'
import { TextInput, TextareaInput } from './AgentFormInputs'
import { AgentManagementPage, AgentStudioContext } from './AgentManagementPage'
import styles from './AgentManagementPage.module.css'
import type { AgentMcpDraft } from './types'
import { AgentMcpServices, AgentMcpTextInput } from './AgentMcpServices'

function classes(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(' ')
}

export interface AgentFormSelectOption {
  disabled?: boolean
  label: string
  value: string
}
export interface AgentFormField<Value = string> {
  disabled?: boolean
  label: string
  onChange(value: Value): void
  placeholder?: string
  testId: string
  value: Value
}
export interface AgentFormSelectField extends AgentFormField {
  options: AgentFormSelectOption[]
}
export interface AgentFormLabels {
  profile?: string
  advanced: string
  advancedDescription: string
  cancel: string
  close: string
  owner: string
}
export interface AgentFormAdvancedSummary {
  description: string
  title: string
}
interface ConfigurationValue {
  label: string
  value: string
}
export interface AgentFormRuntimeSettings {
  onOpen?(): void
  label: string
  environment?: ConfigurationValue
  model: ConfigurationValue
  hint?: string
  error?: string | null
}
export interface AgentFormTestIds {
  backdrop: string
  close: string
  dialog: string
  error: string
  save: string
}

export function AgentFormDialog({
  advanced,
  advancedSummary,
  busy,
  capabilities,
  description,
  displayName,
  introduction,
  category,
  error,
  retry,
  footerHint,
  labels,
  loading,
  loadingLabel,
  mcp,
  modelControl,
  executionControl,
  name,
  namespace,
  onClose,
  onAdvancedOpen,
  onSave,
  owner,
  ownerLabel,
  prompt,
  promptEditor,
  headerAction,
  beforeFields,
  capabilityFeedback,
  destination,
  capabilityMode,
  runtime,
  runtimeSettings,
  saveDisabled,
  saveLabel,
  savingLabel,
  testIds,
  title,
}: {
  advanced?: ReactNode
  advancedSummary?: AgentFormAdvancedSummary
  busy: boolean
  capabilities?: ReactNode
  description: string
  displayName?: AgentFormField
  introduction?: AgentFormField
  category?: AgentFormSelectField
  error?: string | null
  retry?: { label: string; onClick(): void }
  footerHint?: string
  labels: AgentFormLabels
  loading?: boolean
  loadingLabel?: string
  mcp?: AgentFormField<AgentMcpDraft>
  modelControl?: ReactNode
  executionControl?: ReactNode
  name?: AgentFormField
  namespace?: string
  onClose(): void
  onAdvancedOpen?(): void
  onSave(): void
  owner?: AgentFormField & { options: readonly ProjectAgentOwnerOption[] }
  ownerLabel: string
  prompt: AgentFormField
  promptEditor?: ReactNode
  headerAction?: ReactNode
  beforeFields?: ReactNode
  capabilityFeedback?: ReactNode
  destination?: ReactNode
  capabilityMode?: ReactNode
  runtime?: AgentFormSelectField
  runtimeSettings?: AgentFormRuntimeSettings
  saveDisabled: boolean
  saveLabel: string
  savingLabel: string
  testIds: AgentFormTestIds
  title: string
}) {
  const dialogRef = useRef<HTMLFormElement>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [runtimeOpen, setRuntimeOpen] = useState(false)
  const titleId = `${testIds.dialog}-title`
  const identityField = displayName ?? name
  const hasCapabilities = Boolean(capabilityMode || capabilities || mcp)
  const runtimeControls = (
    <>
      {runtime ? <SelectInput busy={busy} field={runtime} /> : null}
      {executionControl}
      {modelControl}
    </>
  )

  const studio = useContext(AgentStudioContext)
  const controls = (
    <>
      {hasCapabilities ? (
        <ConfigurationDisclosure
          inline={Boolean(studio)}
          title={labels.advanced}
          open={advancedOpen}
          busy={busy}
          testId={`${testIds.dialog}-advanced-toggle`}
          panelId={`${testIds.dialog}-panel-capabilities`}
          summary={
            advancedSummary ? (
              <>
                <span className={studio ? 'text-sm' : 'block text-sm text-text-primary'}>
                  {advancedSummary.title}
                </span>
                {!studio && (
                  <span className="mt-1 block text-sm leading-5 text-text-secondary">
                    {advancedSummary.description}
                  </span>
                )}
              </>
            ) : (
              <span className="text-xs text-text-secondary">{labels.advancedDescription}</span>
            )
          }
          onToggle={() => {
            if (!advancedOpen) onAdvancedOpen?.()
            setAdvancedOpen(value => !value)
          }}
        >
          {capabilityMode}
          {studio && mcp ? (
            <div className="divide-y divide-border">
              {capabilities}
              <AgentMcpServices busy={busy} field={mcp} locale={studio.locale} />
            </div>
          ) : (
            <>
              {capabilities}
              {mcp && <AgentMcpTextInput busy={busy} field={mcp} />}
            </>
          )}
        </ConfigurationDisclosure>
      ) : null}
      {capabilityFeedback}
      {runtimeSettings ? (
        <section>
          <ConfigurationDisclosure
            inline={Boolean(studio)}
            title={runtimeSettings.label}
            open={runtimeOpen}
            busy={busy}
            keepMounted
            testId={`${testIds.dialog}-tab-runtime`}
            panelId={`${testIds.dialog}-panel-runtime`}
            summary={
              <span
                className={
                  studio
                    ? styles.runtimeSummary
                    : 'grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm'
                }
                data-testid={`${testIds.dialog}-runtime-summary`}
              >
                {[runtimeSettings.environment, runtimeSettings.model].map(
                  field =>
                    field && (
                      <span
                        className={studio ? 'inline-flex min-w-0 gap-1.5' : 'contents'}
                        key={field.label}
                      >
                        <span className="shrink-0 text-text-secondary">{field.label}</span>
                        <span className="min-w-0 break-words text-text-primary">{field.value}</span>
                      </span>
                    )
                )}
              </span>
            }
            onToggle={() => {
              if (!runtimeOpen) runtimeSettings.onOpen?.()
              setRuntimeOpen(value => !value)
            }}
          >
            {runtimeControls}
          </ConfigurationDisclosure>
          {runtimeSettings.hint ? (
            <p
              className="text-sm leading-5 text-text-secondary"
              data-testid={`${testIds.dialog}-runtime-hint`}
            >
              {runtimeSettings.hint}
            </p>
          ) : null}
          {runtimeSettings.error && !runtimeOpen ? (
            <p className="mt-2 text-sm text-destructive" role="alert">
              {runtimeSettings.error}
            </p>
          ) : null}
        </section>
      ) : (
        runtimeControls
      )}
    </>
  )
  const errorMessage = (
    <>
      {' '}
      {error ? (
        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid={testIds.error}
          role="alert"
        >
          {error}
          {retry ? (
            <ControlButton
              variant="outline"
              size="sm"
              type="button"
              data-testid={`${testIds.dialog}-retry`}
              disabled={busy}
              onClick={retry.onClick}
            >
              {retry.label}
            </ControlButton>
          ) : null}
        </div>
      ) : null}{' '}
    </>
  )
  const loadingMessage = (
    <>
      {' '}
      {loading ? (
        <p className="flex items-center gap-2 px-6 pb-5 text-sm text-text-secondary" role="status">
          <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />
          {loadingLabel}
        </p>
      ) : null}
    </>
  )

  if (studio)
    return (
      <AgentManagementPage
        studio={studio}
        headerAction={headerAction}
        beforeFields={beforeFields}
        namespace={owner?.value ?? namespace}
        name={identityField?.value ?? ''}
        title={title}
        busy={busy}
        loading={Boolean(loading || retry)}
        feedback={
          <>
            {loadingMessage}
            {errorMessage}
          </>
        }
        saveDisabled={saveDisabled}
        onClose={onClose}
        onSave={onSave}
        testIds={testIds}
        saveLabel={saveLabel}
        savingLabel={savingLabel}
        identity={identityField ? <TextInput busy={busy} field={identityField} /> : null}
        category={category ? <SelectInput busy={busy} field={category} /> : null}
        owner={
          destination ??
          (owner ? (
            <OwnerSelect
              busy={busy}
              {...owner}
              onChange={next => {
                if (next !== owner.value) studio.onNamespaceChange?.()
                owner.onChange(next)
              }}
            />
          ) : null)
        }
        about={introduction ? <TextareaInput busy={busy} field={introduction} /> : null}
        instructions={
          <>
            {promptEditor ?? <TextareaInput busy={busy} field={prompt} />}
            {advanced}
          </>
        }
        controls={
          runtimeSettings || hasCapabilities || modelControl || runtime || executionControl
            ? controls
            : null
        }
      />
    )
  return (
    <div
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/[0.14] p-3 md:p-5"
      data-testid={testIds.backdrop}
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <DialogSurface
        onClose={() => {
          if (!busy) onClose()
        }}
        render={
          <DialogForm
            ref={dialogRef}
            tabIndex={-1}
            aria-labelledby={titleId}
            className={classes(
              'flex max-h-[90dvh] w-[92vw] flex-col overflow-hidden rounded-[20px] bg-popover text-text-primary shadow-lg ring-[0.5px] ring-border',
              labels.profile ? 'max-w-[800px]' : 'max-w-[560px]'
            )}
            data-agent-form="shared"
            data-testid={testIds.dialog}
            onSubmit={event => {
              event.preventDefault()
              if (!busy && !saveDisabled) onSave()
            }}
          />
        }
      >
        <header className="flex items-start gap-3 px-4 pb-4 pt-4 md:pl-6 md:pt-5">
          {labels.profile ? (
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-text-secondary">
              <Bot aria-hidden="true" className="h-5 w-5" />
            </span>
          ) : null}
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-heading-sm font-medium text-text-primary" id={titleId}>
              {title}
            </h2>
            <p className="max-w-prose text-sm leading-5 text-text-secondary">{description}</p>
          </div>
          {headerAction}
          <ControlButton
            variant="unstyled"
            aria-label={labels.close}
            showTooltip={false}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted disabled:opacity-40 md:h-8 md:w-8"
            data-testid={testIds.close}
            disabled={busy}
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </ControlButton>
        </header>
        {loadingMessage}
        <div className="min-h-0 overflow-y-auto px-4 pb-5 md:px-6" hidden={loading}>
          <div
            hidden={Boolean(retry)}
            className={
              labels.profile
                ? 'grid min-w-0 items-start gap-4 border-t border-border pt-4 md:grid-cols-[minmax(0,1.19fr)_minmax(0,1fr)] md:gap-6'
                : 'space-y-5'
            }
          >
            <section className="min-w-0 space-y-4" data-testid={`${testIds.dialog}-panel-basic`}>
              {beforeFields}
              {labels.profile ? (
                <h3 className="text-base font-medium text-text-primary md:pt-3">
                  {labels.profile}
                </h3>
              ) : null}
              <div className={labels.profile && owner ? 'grid gap-3 md:grid-cols-2' : 'space-y-2'}>
                {identityField ? <TextInput busy={busy} field={identityField} /> : null}
                {destination ??
                  (owner ? (
                    <OwnerSelect busy={busy} {...owner} />
                  ) : (
                    <dl className="flex min-w-0 flex-wrap gap-x-2 text-sm text-text-secondary">
                      <dt>{labels.owner}</dt>
                      <dd className="min-w-0 break-words">{ownerLabel}</dd>
                    </dl>
                  ))}
              </div>
              {introduction && category && (
                <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_9rem]">
                  <TextInput busy={busy} field={introduction} />
                  <SelectInput busy={busy} field={category} />
                </div>
              )}
              {promptEditor ?? <TextareaInput busy={busy} field={prompt} />}
              {advanced}
            </section>
            <div
              className={
                labels.profile
                  ? 'min-w-0 divide-y divide-border border-t border-border md:border-l md:border-t-0 md:pl-6'
                  : 'min-w-0 divide-y divide-border border-t border-border'
              }
            >
              {controls}
            </div>
          </div>
          {errorMessage}
        </div>
        <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-popover px-6 py-3">
          {footerHint ? (
            <p className="mr-auto max-w-prose text-xs leading-5 text-text-secondary">
              {footerHint}
            </p>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <ControlButton
              variant="ghost"
              size="sm"
              data-testid={`${testIds.dialog}-cancel`}
              disabled={busy}
              onClick={onClose}
              type="button"
            >
              {labels.cancel}
            </ControlButton>
            <ControlButton
              variant="primary"
              size="sm"
              data-testid={testIds.save}
              disabled={busy || saveDisabled}
              type="submit"
            >
              {busy ? <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" /> : null}
              {busy ? savingLabel : saveLabel}
            </ControlButton>
          </div>
        </footer>
      </DialogSurface>
    </div>
  )
}

function ConfigurationDisclosure({
  inline,
  title,
  open,
  busy,
  summary,
  onToggle,
  testId,
  panelId,
  children,
  keepMounted = false,
}: {
  inline: boolean
  title: string
  open: boolean
  busy: boolean
  summary: ReactNode
  onToggle(): void
  testId: string
  panelId: string
  children: ReactNode
  keepMounted?: boolean
}) {
  return (
    <section className={inline ? styles.disclosure : undefined}>
      <ControlButton
        variant="unstyled"
        aria-expanded={open}
        aria-controls={panelId}
        aria-labelledby={`${panelId}-heading`}
        aria-describedby={open ? undefined : `${panelId}-summary`}
        className="flex min-h-11 w-full items-start gap-2 rounded-lg py-3 text-left hover:bg-muted/40 disabled:opacity-50"
        data-testid={testId}
        disabled={busy}
        onClick={onToggle}
        type="button"
      >
        <span className={inline ? styles.configurationRow : 'min-w-0 flex-1'}>
          <span className="block text-base font-medium text-text-primary" id={`${panelId}-heading`}>
            {title}
          </span>
          {!open && (
            <span id={`${panelId}-summary`} className={inline ? styles.summary : 'mt-2 block'}>
              {summary}
            </span>
          )}
        </span>
        <ChevronRight
          aria-hidden="true"
          className={classes(
            'mt-0.5 h-4 w-4 shrink-0 text-text-secondary',
            open ? 'rotate-90' : undefined
          )}
        />
      </ControlButton>
      <div className="space-y-4 pb-4" id={panelId} hidden={!open}>
        {open || keepMounted ? children : null}
      </div>
    </section>
  )
}

function SelectInput({ busy, field }: { busy: boolean; field: AgentFormSelectField }) {
  return (
    <div className="block min-w-0 space-y-1.5 text-sm text-text-secondary">
      <span>{field.label}</span>
      <SelectField
        accessibleLabel={field.label}
        className="w-full"
        disabled={busy || field.disabled}
        onChange={field.onChange}
        options={field.options}
        placeholder={field.placeholder}
        testId={field.testId}
        value={field.value}
      />
    </div>
  )
}

const OwnerSelect = memo(function OwnerSelect({
  options,
  busy,
  ...field
}: AgentFormField & {
  options: readonly ProjectAgentOwnerOption[]
  busy: boolean
}) {
  const choices = useMemo(
    () => options.map(({ label, namespace }) => ({ label, value: namespace })),
    [options]
  )
  return <SelectInput busy={busy} field={{ ...field, options: choices }} />
})
