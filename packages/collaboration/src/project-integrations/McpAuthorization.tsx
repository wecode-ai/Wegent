import { useRef, useState } from 'react'
import { Plug, ShieldCheck } from 'lucide-react'
import { Button } from '../markdown/Button'
import { TextField } from '../controls/TextField'
import {
  requireValue,
  type Binding,
  type IntegrationDevice,
  type IntegrationError,
  type McpGrant,
} from './contract'
import { failure } from './report'
import { errorLabel } from './messages'

interface Group {
  sources: Array<{ id: string; tool: string }>
  url: string
  tools: Set<string>
}

export function mcpGroups(binding: Binding) {
  const groups = new Map<string, Group>()
  for (const source of binding.definition.sources ?? []) {
    if (source.kind !== 'mcp' || source.auth !== 'device') continue
    const url = new URL(source.url).href
    const group: Group = groups.get(url) ?? { sources: [], url, tools: new Set<string>() }
    group.sources.push(source)
    group.tools.add(source.tool)
    groups.set(url, group)
  }
  return [...groups.values()]
}

export function McpSummary({ group, zh }: { group: Group; zh: boolean }) {
  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-start gap-2">
        <Plug aria-hidden className="size-4 shrink-0 mt-0.5 text-text-secondary" />
        <span className="font-medium text-text-primary">MCP</span>
        <span className="min-w-0 break-all text-text-secondary">{group.url}</span>
      </div>
      <dl
        aria-label={zh ? '调用工具' : 'Tools'}
        className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[minmax(6rem,auto)_1fr]"
      >
        {group.sources.map(({ id, tool }) => (
          <div key={id} className="contents">
            <dt className="break-all text-text-secondary">{id}</dt>
            <dd className="break-all text-text-primary">{tool}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

interface Props {
  group: Group
  device: IntegrationDevice
  zh: boolean
  binding: Binding
  busy: boolean
  change(update: Partial<Binding>): void
  task: { current: AbortController | undefined }
  pending(active: boolean): void
}

export function McpAuthorization({
  group,
  device,
  zh,
  binding,
  busy,
  change,
  pending,
  task,
}: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [grant, setGrant] = useState<McpGrant>()
  const [error, setError] = useState<IntegrationError>()
  const id = binding.definition.id
  const key = group.sources[0].id
  const ref = binding.mcp?.[key]
  const current =
    ref && group.sources.every(({ id }) => binding.mcp?.[id] === ref) ? ref : undefined
  const tools = [...group.tools]
  function bind(ref?: string) {
    const mcp = { ...binding.mcp }
    for (const { id: source } of group.sources) {
      if (ref) mcp[source] = ref
      else delete mcp[source]
    }
    change({ mcp })
    setGrant(undefined)
  }
  async function update(action: 'authorize' | 'approve' | 'forget') {
    if (task.current) return
    const request = new AbortController()
    task.current = request
    const signal = AbortSignal.any([request.signal, device.account])
    pending(true)
    setError(undefined)
    try {
      if (action === 'forget') {
        requireValue(device.revokeMcp && (current || grant), 'storage')
        await device.revokeMcp(id, current ?? grant!.ref, signal)
        bind()
      } else if (action === 'approve') {
        requireValue(device.approveMcp && grant, 'storage')
        await device.approveMcp(id, grant.ref, grant.unannotated, signal)
        bind(grant.ref)
      } else {
        requireValue(input.current && device.authorizeMcp, 'storage')
        const value = input.current.value.trim()
        input.current.value = ''
        requireValue(value, 'mcpAuth')
        const next = await device.authorizeMcp(id, { url: group.url, tools }, value, signal)
        if (next.unannotated.length) setGrant(next)
        else bind(next.ref)
      }
    } catch (e) {
      if (!signal.aborted) setError(failure(e))
    } finally {
      task.current = undefined
      pending(false)
    }
  }
  return (
    <div
      className="space-y-3 rounded-lg bg-muted/50 p-4 text-sm text-text-primary"
      data-testid={'integration-mcp-' + key}
    >
      <McpSummary group={group} zh={zh} />
      {current ? (
        <p className="flex items-center gap-2" data-testid={'integration-mcp-ready-' + key}>
          <ShieldCheck aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
          {zh ? '运行设备已授权' : 'Authorized on the execution device'}
        </p>
      ) : grant ? (
        <p className="break-words" data-testid={'integration-mcp-unclassified-' + key}>
          {zh
            ? '服务未标注以下工具是否只读。请核对后再授权持续调用。'
            : 'The service does not mark these tools as read-only. Verify them before allowing recurring calls.'}
          {' ' + grant.unannotated.join(', ')}
        </p>
      ) : (
        <label className="grid gap-2 text-xs text-text-secondary">
          <span>
            {zh
              ? '输入完整的 Authorization 请求头值。仅保存在运行设备的安全存储中。'
              : 'Enter the full Authorization header value. Only the execution device stores it in secure storage.'}
          </span>
          <TextField
            ref={input}
            type="password"
            className="w-full max-w-md"
            autoComplete="off"
            spellCheck={false}
            data-testid={'integration-mcp-secret-' + key}
            disabled={busy}
            maxLength={8192}
            aria-label="MCP Authorization"
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        {!current && (
          <Button
            size="sm"
            variant="outline"
            data-testid={'integration-mcp-authorize-' + key}
            disabled={busy}
            onClick={() => void update(grant ? 'approve' : 'authorize')}
          >
            {grant
              ? zh
                ? '确认以上工具只读并授权'
                : 'Confirm read-only access'
              : zh
                ? '验证并授权'
                : 'Verify and authorize'}
          </Button>
        )}
        {(grant || current) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid={'integration-mcp-forget-' + key}
            onClick={() => void update('forget')}
          >
            {zh ? '立即撤销授权' : 'Revoke now'}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
    </div>
  )
}
