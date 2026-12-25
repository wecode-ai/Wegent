// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useContext, useMemo, useSyncExternalStore, useState, memo, type RefObject } from 'react'
import { AgentMcpConnections, AgentMcpConnection, type AppMatch } from './AgentMcpConnection'
import { X } from 'lucide-react'
import { Button } from '../markdown/Button'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { IconButton } from '../controls/IconButton'
import { TextField } from '../controls/TextField'
import { declaresOAuth, resourceUrl, headerAuth, sensitiveHeader } from './mcpAuthentication'
import type { CollaborationLocale } from '../i18n'
import type { agentEditorMessages } from './agentEditorMessages'

type Labels = (typeof agentEditorMessages)[CollaborationLocale]['mcp']
type Props = { id: string; labels: Labels; disabled: boolean }

export function AgentMcpAuthentication({
  id,
  labels,
  disabled,
  url,
  auth,
  bind,
}: Props & {
  bind?: (match: AppMatch) => void
  url: string
  auth: NonNullable<ReturnType<typeof headerAuth>> | 'unknown'
}) {
  const connections = useContext(AgentMcpConnections)
  const discover = !disabled && auth === 'unknown' && Boolean(resourceUrl(url))
  const store = useMemo(() => {
    let result: 'detected' | 'unconfirmed' | undefined
    return {
      read: () => result,
      subscribe(notify: () => void) {
        const resource = resourceUrl(url)
        if (!resource || !discover || result) return () => {}
        const controller = new AbortController()
        const timer = window.setTimeout(async () => {
          const found = await declaresOAuth(
            resource,
            AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
          )
          if (!controller.signal.aborted) {
            result = found ? 'detected' : 'unconfirmed'
            notify()
          }
        }, 650)
        return () => {
          window.clearTimeout(timer)
          controller.abort()
        }
      },
    }
  }, [discover, url])
  const result = useSyncExternalStore(store.subscribe, store.read, store.read)
  if (!url.trim()) return <p className="text-xs">{labels.help}</p>
  const state = auth !== 'unknown' ? auth : (result ?? (discover ? 'checking' : 'unconfirmed'))
  const hint =
    state === 'task'
      ? labels.taskHelp
      : state === 'credential'
        ? labels.credentialHelp
        : state === 'detected'
          ? bind
            ? null
            : labels.oauthHelp
          : state === 'checking'
            ? null
            : labels.unconfirmedHelp
  return (
    <div
      className="space-y-1 rounded-lg bg-muted px-3 py-2 text-sm"
      role="status"
      data-testid={id + '-check-auth'}
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-medium text-text-primary">{labels.auth[state]}</span>
        {state !== 'checking' && !(state === 'detected' && bind && connections) && (
          <span className="text-xs" data-testid={id + '-account-status'}>
            {state === 'task'
              ? labels.runtime
              : state === 'credential'
                ? labels.unverified
                : labels.account}
          </span>
        )}
      </div>
      {(state === 'detected' || (state === 'unconfirmed' && discover && connections?.register)) &&
        bind && (
          <AgentMcpConnection
            id={id}
            address={url}
            labels={labels}
            bind={bind}
            disabled={disabled}
          />
        )}
      {hint && <p className="text-xs">{hint}</p>}
    </div>
  )
}

function HeaderFields({
  id,
  labels,
  disabled,
  name,
  value,
  edit,
  commit,
}: Props & {
  name: string
  value: string
  edit(column: 0 | 1, value: string): void
  commit(): void
}) {
  const [key, setKey] = useState(name)
  return (
    <>
      <TextField
        aria-label={labels.headerName}
        className="min-w-0 flex-1"
        data-testid={id + '-key'}
        placeholder={labels.headerName}
        disabled={disabled}
        value={key}
        onBlur={commit}
        onChange={e => {
          setKey(e.target.value)
          edit(0, e.target.value)
        }}
      />
      <TextField
        aria-label={labels.headerValue}
        className="min-w-0 flex-1"
        data-testid={id + '-value'}
        placeholder={labels.headerValue}
        autoComplete="off"
        spellCheck={false}
        type={!key.trim() || sensitiveHeader(key) ? 'password' : 'text'}
        disabled={disabled}
        defaultValue={value}
        onBlur={commit}
        onChange={e => edit(1, e.target.value)}
      />
    </>
  )
}

export const AgentMcpHeaders = memo(function AgentMcpHeaders({
  id,
  labels,
  disabled,
  rows,
  liveHeaders,
  onChange,
}: Props & {
  liveHeaders: RefObject<[string, string][]>
  rows: [string, string][]
  onChange(rows: [string, string][]): void
}) {
  const [ids, setIds] = useState(() => rows.map((_, index) => index))
  const [nextId, setNextId] = useState(rows.length)
  function edit(index: number, column: 0 | 1, value: string) {
    if (liveHeaders.current === rows) liveHeaders.current = rows.slice()
    const previous = liveHeaders.current[index]
    const [name, old] = previous
    liveHeaders.current[index] = column === 0 ? [value, old] : [name, value]
    if (headerAuth([previous]) !== headerAuth([liveHeaders.current[index]])) commit()
  }
  function commit() {
    if (liveHeaders.current !== rows) onChange(liveHeaders.current)
  }
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger data-testid={id + '-advanced'} className="cursor-pointer">
        {labels.advanced} {rows.length > 0 && '(' + rows.length + ')'}
      </CollapsibleTrigger>
      <CollapsiblePanel keepMounted={false} className="space-y-2">
        <p className="text-xs">{labels.headerHelp}</p>
        {rows.map(([key, value], index) => {
          const prefix = id + '-header-' + index
          return (
            <div key={ids[index]} className="flex items-center gap-2">
              <HeaderFields
                id={prefix}
                labels={labels}
                disabled={disabled}
                name={key}
                value={value}
                edit={(column, text) => edit(index, column, text)}
                commit={commit}
              />
              <IconButton
                type="button"
                aria-label={labels.deleteHeader}
                data-testid={prefix + '-remove'}
                disabled={disabled}
                onClick={() => {
                  setIds(ids.filter((_, i) => i !== index))
                  onChange(liveHeaders.current.filter((_, i) => i !== index))
                }}
              >
                <X aria-hidden="true" />
              </IconButton>
            </div>
          )
        })}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={id + '-add-header'}
          disabled={disabled}
          onClick={() => {
            setIds([...ids, nextId])
            setNextId(nextId + 1)
            onChange([...liveHeaders.current, ['', '']])
          }}
        >
          {labels.addHeader}
        </Button>
      </CollapsiblePanel>
    </CollapsibleRoot>
  )
})
