// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { X } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DialogForm } from '../controls/DialogForm'
import { DialogSurface } from '../controls/DialogSurface'
import { IconButton } from '../controls/IconButton'
import { SegmentedControl } from '../controls/SegmentedControl'
import type { CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import { useCollaborationPortalTheme } from '../theme'
import { AgentMcpConnection, type AppMatch } from './AgentMcpConnection'
import { AgentMcpAuthentication, AgentMcpHeaders } from './AgentMcpAuthentication'
import {
  managedServer,
  managedSlug,
  editableHttp,
  headerAuth,
  serviceAuth,
  validHeaders,
  type HttpService,
} from './mcpAuthentication'
import type { AgentFormField } from './AgentFormDialog'
import { TextInput, TextareaInput } from './AgentFormInputs'
import { CapabilityHeader, CapabilityItem } from './CapabilityList'
import { agentEditorMessages } from './agentEditorMessages'
import { agentMcpDraft, parseAgentMcpServers, type AgentMcpDraft } from './types'

type Servers = Record<string, unknown>
type Labels = (typeof agentEditorMessages)[CollaborationLocale]['mcp']

function readServers(value: string): Servers | null {
  try {
    return parseAgentMcpServers(value)
  } catch {
    return null
  }
}

type ServerList = Exclude<AgentMcpDraft, string>
type McpProps = { busy: boolean; field: AgentFormField<AgentMcpDraft> }
const pageSize = 6

export function AgentMcpTextInput({ busy, field }: McpProps) {
  const { value } = field
  const text = useMemo(
    () =>
      typeof value === 'string' ? value : JSON.stringify(parseAgentMcpServers(value), null, 2),
    [value]
  )
  return <TextareaInput busy={busy} code field={{ ...field, value: text }} />
}

export function AgentMcpServices({
  busy,
  field,
  locale,
}: McpProps & { locale: CollaborationLocale }) {
  const labels = agentEditorMessages[locale].mcp
  const disabled = busy || Boolean(field.disabled)
  const [editor, setEditor] = useState<{ name?: string } | null>(null)
  const [page, setPage] = useState(0)
  const { value } = field
  const servers = useMemo(() => {
    if (typeof value !== 'string') return value
    const parsed = readServers(value)
    return parsed && agentMcpDraft(parsed)
  }, [value])
  const pages = Math.ceil((servers?.size ?? 0) / pageSize)
  const current = Math.max(0, Math.min(page, pages - 1))

  const { onChange } = field
  const update = useCallback(
    (next: ServerList, savedName?: string) => {
      if (savedName) setPage(Math.floor(next.indexOf([savedName, undefined]) / pageSize))
      onChange(next)
      setEditor(null)
    },
    [onChange]
  )

  const rows = useMemo(() => {
    if (!servers) return []
    return servers.slice(current * pageSize, (current + 1) * pageSize).map(([name, config]) => (
      <CapabilityItem
        key={name}
        label={name}
        detail={labels.auth[serviceAuth(config)]}
        testId={`${field.testId}-${name}`}
        disabled={disabled}
        edit={{ label: labels.edit, onClick: () => setEditor({ name }) }}
        removeLabel={labels.remove}
        onRemove={() => {
          const next = servers.snapshot()
          next.remove([name, undefined])
          update(next)
        }}
      />
    ))
  }, [current, disabled, field.testId, labels, servers, update])

  return (
    <div className="min-w-0 py-3" data-testid={`${field.testId}-services`}>
      <CapabilityHeader
        title={labels.title}
        count={servers?.size ?? 0}
        addLabel={servers ? labels.add : labels.edit}
        disabled={disabled}
        testId={field.testId}
        onAdd={() => setEditor({})}
      />
      <div className="mt-1 space-y-1 text-sm text-text-secondary">
        {!servers ? (
          <span role="alert" className="text-destructive">
            {labels.invalidConfig}
          </span>
        ) : rows.length ? (
          rows
        ) : (
          <span>{labels.empty}</span>
        )}
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs text-text-secondary">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!current}
            data-testid={`${field.testId}-previous`}
            onClick={() => setPage(current - 1)}
          >
            {labels.previous}
          </Button>
          <span>
            {current + 1} / {pages}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={current + 1 >= pages}
            data-testid={`${field.testId}-next`}
            onClick={() => setPage(current + 1)}
          >
            {labels.next}
          </Button>
        </div>
      )}
      {editor && (
        <ServiceEditor
          field={field}
          disabled={disabled}
          labels={labels}
          servers={servers}
          originalName={editor.name}
          onApply={update}
          onClose={() => setEditor(null)}
        />
      )}
    </div>
  )
}

function ServiceEditor({
  field,
  disabled,
  labels,
  servers,
  originalName,
  onApply,
  onClose,
}: {
  field: AgentFormField<AgentMcpDraft>
  disabled: boolean
  labels: Labels
  servers: ServerList | null
  originalName?: string
  onApply(next: ServerList, name?: string): void
  onClose(): void
}) {
  const theme = useCollaborationPortalTheme()
  const adding = servers !== null && originalName === undefined
  const original =
    originalName === undefined
      ? undefined
      : servers?.getAt(servers.indexOf([originalName, undefined]))?.[1]
  const [initial, setInitial] = useState<AppMatch>()
  const [slug, setSlug] = useState(() => managedSlug(original))
  const [http, setHttp] = useState<HttpService | undefined>(() =>
    adding ? { type: 'http', url: '' } : editableHttp(original) ? original : undefined
  )
  const [headers, setHeaders] = useState(() => Object.entries(http?.headers ?? {}))
  // A submit or JSON switch can precede blur. Read the latest edit without rerendering each keystroke.
  const liveHeaders = useRef(headers)
  const auth = useMemo(() => headerAuth(headers) ?? 'unknown', [headers])
  const replaceHeaders = useCallback((rows: [string, string][]) => {
    liveHeaders.current = rows
    setHeaders(rows)
  }, [])
  function withHeaders(config: HttpService) {
    const next = { ...config }
    if (liveHeaders.current.length) next.headers = Object.fromEntries(liveHeaders.current)
    else if (config.headers && Object.keys(config.headers).length) delete next.headers
    return next
  }
  const [name, setName] = useState(originalName ?? '')
  const [json, setJson] = useState(() => {
    if (!servers && typeof field.value === 'string') return field.value
    return originalName === undefined || http
      ? ''
      : JSON.stringify({ [originalName]: original }, null, 2)
  })
  const [mode, setMode] = useState<'address' | 'json'>(http ? 'address' : 'json')
  const [error, setError] = useState('')
  const id = field.testId
  const title = adding ? labels.add : labels.edit

  function changeMode(next: 'address' | 'json') {
    setError('')
    if (next === 'json' && http && (name || http.url || headers.length)) {
      if (!validHeaders(liveHeaders.current)) return setError(labels.invalidHeaders)
      setJson(JSON.stringify({ [name]: withHeaders(http) }, null, 2))
    }
    if (next === 'address') {
      // Only translate lossless configurations. Keep any other JSON draft intact.
      const [entry, second] = Object.entries(readServers(json) ?? {})
      if (entry && !second && editableHttp(entry[1])) {
        replaceHeaders(Object.entries(entry[1].headers ?? {}))
        setName(entry[0])
        setHttp(entry[1])
        setJson('')
      } else if (json.trim()) return setError(labels.jsonOnly)
      else {
        setHttp({ type: 'http', url: '' })
        setName('')
        replaceHeaders([])
      }
    }
    setMode(next)
  }

  function apply() {
    if (disabled) return
    let incoming: Servers | null
    if (slug) {
      if (!name.trim()) return setError(labels.invalidAddress)
      incoming = { [name.trim()]: managedServer(slug) }
    } else if (mode === 'address') {
      const url = http?.url.trim()
      if (!name.trim() || !url || !URL.canParse(url) || !/^https?:\/\//i.test(url)) {
        return setError(labels.invalidAddress)
      }
      if (!http) return setError(labels.invalidAddress)
      if (!validHeaders(liveHeaders.current)) return setError(labels.invalidHeaders)
      incoming = { [name.trim()]: withHeaders({ ...http, url }) }
    } else {
      incoming = readServers(json)
      if (!incoming) return setError(labels.invalidConfig)
    }
    const keys = Object.keys(incoming)
    if (servers && !keys.length) return setError(labels.invalidConfig)
    for (const key of keys) {
      const config = incoming[key]
      if (!key.trim() || !config || typeof config !== 'object' || Array.isArray(config)) {
        return setError(labels.invalidConfig)
      }
      if (
        mode === 'json' &&
        editableHttp(config) &&
        config.headers &&
        !validHeaders(Object.entries(config.headers))
      ) {
        return setError(labels.invalidHeaders)
      }
      if (servers && key !== originalName && servers.indexOf([key, undefined]) >= 0) {
        return setError(labels.duplicate)
      }
    }
    const next = servers?.snapshot() ?? agentMcpDraft({})
    if (originalName !== undefined) next.remove([originalName, undefined])
    for (const key of keys) next.insert([key, incoming[key]])
    onApply(next, keys[0])
  }

  return createPortal(
    <div
      {...theme}
      className={`${theme.className} fixed inset-0 z-modal flex items-center justify-center bg-black/[0.14]`}
    >
      <DialogSurface
        initialFocus="input, textarea"
        onClose={onClose}
        render={
          <DialogForm
            aria-labelledby={`${id}-title`}
            className="flex max-h-[90dvh] w-[92vw] max-w-[520px] flex-col rounded-[20px] bg-popover text-text-primary shadow-lg ring-[0.5px] ring-border"
            data-testid={`${id}-editor`}
            onSubmit={event => {
              event.preventDefault()
              apply()
            }}
          />
        }
      >
        <header className="flex items-center justify-between gap-3 p-4 pl-6">
          <h2 id={`${id}-title`} className="text-heading-sm font-medium">
            {title}
          </h2>
          <IconButton
            aria-label={labels.cancel}
            data-testid={`${id}-close`}
            type="button"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </IconButton>
        </header>
        <div
          className="min-h-0 space-y-4 overflow-y-auto px-6 pb-5 text-sm text-text-secondary"
          onChange={() => setError('')}
        >
          {!slug && http && (
            <SegmentedControl
              className="md:w-full"
              label={title}
              value={mode}
              disabled={disabled}
              onChange={changeMode}
              options={[
                {
                  value: 'address',
                  label: labels.address,
                  testId: `${id}-mode-address`,
                },
                {
                  value: 'json',
                  label: labels.json,
                  testId: `${id}-mode-json`,
                },
              ]}
            />
          )}
          {slug ? (
            <>
              <TextInput
                busy={disabled}
                field={{
                  label: labels.name,
                  testId: id + '-name',
                  value: name,
                  onChange: setName,
                }}
              />
              <AgentMcpConnection
                id={id}
                initial={initial}
                slug={slug}
                labels={labels}
                disabled={disabled}
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid={id + '-change'}
                onClick={() => {
                  if (!http) setHttp({ type: 'http', url: '' })
                  setMode('address')
                  setInitial(undefined)
                  setSlug(undefined)
                }}
              >
                {labels.change}
              </Button>
            </>
          ) : mode === 'address' && http ? (
            <>
              <TextInput
                busy={disabled}
                field={{
                  label: labels.name,
                  testId: `${id}-name`,
                  value: name,
                  onChange: setName,
                }}
              />
              <TextInput
                busy={disabled}
                field={{
                  label: labels.address,
                  testId: `${id}-address`,
                  value: http.url,
                  placeholder: 'https://example.com/mcp',
                  onChange: url => setHttp({ ...http, url }),
                }}
              />
              <AgentMcpAuthentication
                key={http.url}
                url={http.url}
                auth={auth}
                bind={
                  headers.length
                    ? undefined
                    : match => {
                        setInitial(match)
                        const slug = match.app.slug
                        setSlug(slug)
                        if (!name.trim()) setName(match.app.name)
                      }
                }
                id={id}
                labels={labels}
                disabled={disabled}
              />
              <AgentMcpHeaders
                rows={headers}
                onChange={replaceHeaders}
                liveHeaders={liveHeaders}
                id={id}
                labels={labels}
                disabled={disabled}
              />
            </>
          ) : (
            <TextareaInput
              busy={disabled}
              code
              rows={8}
              field={{
                ...field,
                label: labels.jsonHint,
                value: json,
                onChange: setJson,
              }}
            />
          )}
          {!slug && mode === 'json' && <p className="text-xs">{labels.headerHelp}</p>}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
        <footer className="flex justify-end gap-2 border-t border-border px-6 py-3">
          <Button
            variant="ghost"
            size="sm"
            data-testid={`${id}-cancel`}
            type="button"
            onClick={onClose}
          >
            {labels.cancel}
          </Button>
          <Button size="sm" data-testid={`${id}-apply`} type="submit" disabled={disabled}>
            {labels.apply}
          </Button>
        </footer>
      </DialogSurface>
    </div>,
    document.body
  )
}
