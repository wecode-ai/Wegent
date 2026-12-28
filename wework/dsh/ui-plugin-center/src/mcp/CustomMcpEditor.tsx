import { useTranslation } from '@/hooks/useTranslation'
import { resolveRuntimeProviderExtension, type CustomMcpEdit } from '@/providers'
import { DialogForm } from '@wegent/collaboration/controls/DialogForm'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ChevronLeft, LoaderCircle } from 'lucide-react'
import { type FormEvent, useCallback, useRef, useState } from 'react'
import { McpError, McpRows, McpInput } from './CustomMcpFields'
import {
  createMcpDraft,
  isRowGroup,
  type McpFormIssue,
  transportFields,
  type McpTransport,
} from './customMcpForm'

export function CustomMcpEditor({
  editing,
  onClose,
}: {
  editing?: CustomMcpEdit
  onClose(): void
}) {
  const { t } = useTranslation('common')
  const form = useRef<HTMLFormElement>(null)
  const name = useRef(editing?.name ?? '')
  const original = editing?.config
  const initial = original?.url !== undefined ? 'http' : 'stdio'
  const [drafts] = useState(() => ({
    stdio: createMcpDraft('stdio', original),
    http: createMcpDraft('http', original),
  }))
  const [transport, setTransport] = useState<McpTransport>(initial)
  const [canSave, setCanSave] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<McpFormIssue>()
  const [validation, setValidation] = useState<McpFormIssue>()
  const issue = failure ?? validation
  const initialField = !editing ? 'name' : initial === 'http' ? 'url' : 'command'
  useFocusRequest(form, 'initial', { selector: '#plugin-mcp-' + initialField })
  useFocusRequest(form, failure, {
    enabled: !!failure && !pending,
    selector: '#plugin-mcp-' + (failure?.field ?? 'error'),
  })

  const changed = useCallback(
    (next = transport) => {
      const draft = drafts[next]
      setFailure(undefined)
      const nextIssue = draft.issue
      setValidation(previous =>
        previous?.field === nextIssue?.field && previous?.code === nextIssue?.code
          ? previous
          : nextIssue
      )
      setCanSave(!!name.current && draft.valid && (!editing || next !== initial || draft.changed))
    },
    [drafts, transport, editing, initial]
  )

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || !canSave) return
    setPending(true)
    const service = resolveRuntimeProviderExtension('plugins').customMcp
    try {
      const config = drafts[transport].config()
      if (editing) await editing.save(config)
      else await service.create(name.current, config)
    } catch (error) {
      const code = service.errorCode(error)
      setPending(false)
      setFailure({ code, field: code === 'duplicate' || code === 'reserved' ? 'name' : undefined })
      return
    }
    onClose()
  }

  const section = (kind: McpTransport) => (
    <fieldset
      hidden={kind !== transport}
      disabled={kind !== transport}
      className="min-w-0 space-y-4"
    >
      {transportFields[kind].map(field => {
        const draft = drafts[kind]
        if (!isRowGroup(field)) {
          return (
            <McpInput
              key={field}
              field={field}
              initial={original?.[field]}
              issue={issue}
              placeholder={
                {
                  command: 'npx',
                  url: 'https://example.com/mcp',
                  bearer_token_env_var: 'MCP_TOKEN',
                  cwd: undefined,
                }[field]
              }
              onInput={value => {
                draft.set(field, value)
                changed()
              }}
            />
          )
        }
        return (
          <McpRows
            key={field}
            group={field}
            draft={draft}
            issue={issue?.field?.startsWith(field + '-') ? issue : undefined}
            onChange={changed}
          />
        )
      })}
    </fieldset>
  )

  const transportLabel = t('workbench.custom_mcp.transport')
  return (
    <DialogForm
      ref={form}
      data-testid="plugin-mcp-editor"
      aria-labelledby="plugin-mcp-title"
      aria-busy={pending}
      autoComplete="off"
      noValidate
      onSubmit={save}
      className="mx-auto max-w-2xl space-y-5 text-text-primary"
    >
      <header className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="plugin-mcp-close"
          onClick={onClose}
          disabled={pending}
        >
          <ChevronLeft aria-hidden /> MCP
        </Button>
        <h2 id="plugin-mcp-title" className="heading-subsection">
          {t(editing ? 'workbench.custom_mcp.edit' : 'workbench.custom_mcp.add')}
        </h2>
      </header>
      <p className="text-sm leading-5 text-text-secondary">{t('workbench.custom_mcp.trust')}</p>
      <fieldset disabled={pending} className="min-w-0 space-y-4">
        <McpInput
          field="name"
          initial={editing?.name}
          placeholder="my-server"
          readOnly={!!editing}
          issue={issue}
          onInput={value => {
            name.current = value.trim()
            changed()
          }}
        />
        <div className="space-y-1.5">
          <div className="text-sm font-medium">{transportLabel}</div>
          <SegmentedControl<McpTransport>
            label={transportLabel}
            value={transport}
            disabled={pending}
            options={[
              { value: 'stdio', label: 'STDIO', testId: 'plugin-mcp-transport-stdio' },
              {
                value: 'http',
                label: t('workbench.custom_mcp.http'),
                testId: 'plugin-mcp-transport-http',
              },
            ]}
            onChange={next => {
              setTransport(next)
              changed(next)
            }}
            className="md:w-full"
          />
        </div>
        {section('stdio')}
        {section('http')}
      </fieldset>
      <footer className="sticky bottom-0 space-y-2 border-t border-border/40 bg-background py-3">
        {issue && !issue.field && <McpError issue={issue} />}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            data-testid="plugin-mcp-cancel"
            onClick={onClose}
            disabled={pending}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" data-testid="plugin-mcp-save" disabled={pending || !canSave}>
            {pending && <LoaderCircle className="animate-spin" aria-hidden />}
            {t('common.save')}
          </Button>
        </div>
      </footer>
    </DialogForm>
  )
}
