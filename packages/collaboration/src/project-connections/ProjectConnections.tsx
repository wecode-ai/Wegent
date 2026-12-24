import { useCallback, useRef, useState } from 'react'
import { Button } from '../markdown/Button'
import { Checkbox } from '../controls/Checkbox'
import { TextField } from '../controls/TextField'
import { SelectField } from '../controls/SelectField'
import type { Directory, Grant, Manage, Provider, Resource } from './types'

type Page = { items: Grant[]; more: boolean }
type Props = {
  projectId: string
  manage: Manage
  directory: Directory
  zh: boolean
}
const email = '@wegent/dsh-connection-runtime/email'
const dingTalk = '@wegent/dsh-connection-dingtalk/dingtalk'

export default function ProjectConnections({ projectId, manage, directory, zh }: Props) {
  const [page, setPage] = useState<Page>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState('')
  const [adding, setAdding] = useState(false)
  const [after, setAfter] = useState('')
  const load = useCallback(
    async (cursor = '', remove?: string) => {
      setFailed(false)
      setBusy(true)
      try {
        if (remove) {
          await manage(projectId, { action: 'remove', id: remove })
          setRemoving('')
          setPage(undefined)
        }
        const data = await manage<Page>(projectId, {
          action: 'list',
          after: cursor,
        })
        setPage(data)
        setAfter(cursor)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    },
    [manage, projectId]
  )
  const mount = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) void load()
    },
    [load]
  )
  return (
    <div
      ref={mount}
      className="mx-auto max-w-4xl space-y-4 px-4 py-6 text-sm text-text-primary"
      data-testid="project-connections"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{zh ? '项目连接' : 'Project connections'}</h2>
        {!adding && (
          <Button
            variant="primary"
            data-testid="project-connection-add"
            disabled={busy}
            onClick={() => setAdding(true)}
          >
            {zh ? '添加连接' : 'Add connection'}
          </Button>
        )}
      </header>
      <p className="text-text-secondary">
        {zh
          ? '项目中的单智能体任务可以临时订阅已授权资源。任务需在授权账号的同一设备上执行，设备在线时才能收到事件。'
          : 'Single-agent tasks can subscribe to the resources below. Run the task on the granting account’s device and keep it online for delivery.'}
      </p>
      {adding && (
        <AddConnection
          directory={directory}
          zh={zh}
          onSave={async (device, source, allowSend) => {
            await manage(projectId, {
              action: 'add',
              device,
              source,
              allowSend,
            })
            setAdding(false)
            void load()
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {failed && (
        <div role="alert">
          {zh ? '连接列表更新失败。' : 'Could not update connections.'}{' '}
          <Button
            disabled={busy}
            data-testid="project-connections-retry"
            onClick={() => void load(after)}
          >
            {zh ? '重试' : 'Retry'}
          </Button>
        </div>
      )}
      {busy && <p role="status">{zh ? '正在更新连接…' : 'Updating connections…'}</p>}
      {page && !page.items.length && !busy && !failed && (
        <p data-testid="project-connections-empty">
          {zh ? '暂无已授权的连接' : 'No connections granted'}
        </p>
      )}
      {page?.items.map(item => (
        <div
          key={item.id}
          className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3"
          data-testid={'project-connection-' + item.id}
        >
          <div className="min-w-0 flex-1 break-words">
            <div className="font-medium">{item.name}</div>
            <p className="text-text-secondary">
              {item.device} · {item.provider} · {item.kind}
            </p>
            <p>
              {item.allowSend
                ? zh
                  ? '订阅和确认后发送'
                  : 'Subscribe and send after confirmation'
                : zh
                  ? '仅订阅'
                  : 'Subscribe only'}
            </p>
          </div>
          {removing === item.id ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {zh
                  ? '撤销后，等待中的任务将无法接收后续事件。'
                  : 'Pending tasks will stop receiving events.'}
              </span>
              <Button
                disabled={busy}
                data-testid="project-connection-keep"
                onClick={() => setRemoving('')}
              >
                {zh ? '取消' : 'Cancel'}
              </Button>
              <Button
                disabled={busy}
                data-testid="project-connection-confirm-remove"
                onClick={() => void load('', item.id)}
              >
                {zh ? '确认撤销' : 'Confirm revocation'}
              </Button>
            </div>
          ) : (
            <Button
              disabled={busy || adding}
              data-testid={'project-connection-remove-' + item.id}
              onClick={() => setRemoving(item.id)}
            >
              {zh ? '撤销' : 'Revoke'}
            </Button>
          )}
        </div>
      ))}
      {after && (
        <Button disabled={busy} data-testid="project-connections-first" onClick={() => void load()}>
          {zh ? '首页' : 'First page'}
        </Button>
      )}
      {page?.more && (
        <Button
          disabled={busy}
          data-testid="project-connections-next"
          onClick={() => void load(page.items.at(-1)?.id)}
        >
          {zh ? '下一页' : 'Next page'}
        </Button>
      )}
    </div>
  )
}

function AddConnection({
  directory,
  zh,
  onSave,
  onCancel,
}: Pick<Props, 'directory' | 'zh'> & {
  onSave: (device: string, source: Resource, allowSend: boolean) => Promise<void>
  onCancel: () => void
}) {
  const [devices, setDevices] = useState<Awaited<ReturnType<Directory['devices']>>>()
  const [device, setDevice] = useState('')
  const [providers, setProviders] = useState<Provider[]>()
  const [provider, setProvider] = useState<Provider>()
  const [kind, setKind] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<Awaited<ReturnType<Directory['resources']>>>()
  const [source, setSource] = useState<Resource>()
  const [send, setSend] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const current = useRef(0)
  const run = useCallback(async <T,>(load: () => Promise<T>, accept: (data: T) => void) => {
    const id = ++current.current
    setBusy(true)
    setError(false)
    try {
      const result = await load()
      if (id === current.current) accept(result)
    } catch {
      if (id === current.current) setError(true)
    } finally {
      if (id === current.current) setBusy(false)
    }
  }, [])
  const init = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) void run(() => directory.devices(), setDevices)
    },
    [directory, run]
  )
  function clearResults() {
    setSource(undefined)
    setSend(false)
    setPage(undefined)
    setError(false)
  }
  function chooseDevice(value: string) {
    clearResults()
    setProvider(undefined)
    setProviders(undefined)
    setDevice(value)
    setQuery('')
    void run(
      () => directory.providers(value),
      ({ items }) =>
        setProviders(
          items.filter(p => p.resourceKinds.length && !p.id.startsWith('temporary-connection:'))
        )
    )
  }
  function search(cursor?: string) {
    if (!provider) return
    clearResults()
    void run(async () => {
      const result = await directory.resources(device, provider.id, kind, query, cursor)
      if (result.availability && result.availability.status !== 'ready') throw Error()
      return {
        ...result,
        items: result.items.filter(
          row => row.providerId === provider.id && row.kind === kind && !row.scope && row.id !== '*'
        ),
      }
    }, setPage)
  }
  const canSend = provider?.id === email || (provider?.id === dingTalk && !!source?.accountId)
  return (
    <div
      ref={init}
      className="space-y-3 border-b border-border py-4"
      data-testid="project-connection-editor"
    >
      {devices && (
        <SelectField
          testId="connection-device"
          accessibleLabel={zh ? '执行设备' : 'Execution device'}
          value={device}
          disabled={busy}
          options={[
            {
              value: '',
              label: zh ? '选择执行设备' : 'Choose execution device',
              disabled: true,
            },
            ...devices.map(d => ({
              value: d.device_id,
              label:
                (d.name || d.device_id) +
                (d.status === 'offline' ? (zh ? '（离线）' : ' (offline)') : ''),
              disabled: d.status === 'offline',
            })),
          ]}
          onChange={chooseDevice}
        />
      )}
      {devices && !devices.some(d => d.status !== 'offline') && (
        <p>{zh ? '没有在线设备。请先连接执行设备。' : 'Connect an execution device first.'}</p>
      )}
      {providers && !providers.length && (
        <p>{zh ? '设备上没有可用的连接。' : 'No connections on this device.'}</p>
      )}
      {!!providers?.length && (
        <SelectField
          testId="connection-provider"
          accessibleLabel={zh ? '连接类型' : 'Connection type'}
          disabled={busy}
          value={provider?.id ?? ''}
          options={[
            {
              value: '',
              label: zh ? '选择连接类型' : 'Choose connection',
              disabled: true,
            },
            ...providers.map(p => ({ value: p.id, label: p.displayName })),
          ]}
          onChange={id => {
            clearResults()
            const selected = providers.find(p => p.id === id)
            setProvider(selected)
            setKind(selected?.resourceKinds[0] ?? '')
            setQuery('')
          }}
        />
      )}
      {provider && (
        <>
          <SelectField
            testId="connection-kind"
            accessibleLabel={zh ? '资源类型' : 'Resource type'}
            disabled={busy}
            value={kind}
            options={provider.resourceKinds.map(id => ({
              value: id,
              label: provider.resourceLabels?.[id] || id,
            }))}
            onChange={v => {
              clearResults()
              setKind(v)
              setQuery('')
            }}
          />
          {provider.resourceQuerySchema != null && (
            <details>
              <summary data-testid="connection-query-schema">
                {zh ? '查看查询参数' : 'Query parameters'}
              </summary>
              <pre className="whitespace-pre-wrap break-all">
                {JSON.stringify(provider.resourceQuerySchema, null, 2)}
              </pre>
            </details>
          )}
          <form
            className="flex gap-2"
            onSubmit={event => {
              event.preventDefault()
              if (!busy) search()
            }}
          >
            <TextField
              data-testid="connection-query"
              disabled={busy}
              aria-label={zh ? '资源查询' : 'Resource query'}
              placeholder={
                zh ? '搜索资源或输入连接要求的参数' : 'Search or enter provider parameters'
              }
              value={query}
              onChange={e => {
                clearResults()
                setQuery(e.target.value)
              }}
            />
            <Button type="submit" disabled={busy} data-testid="connection-search">
              {zh ? '查找资源' : 'Find resources'}
            </Button>
          </form>
        </>
      )}
      {page && !page.items.length && <p>{zh ? '没有匹配的资源。' : 'No matching resources.'}</p>}
      {page?.items.map((item, index) => (
        <Button
          key={index}
          disabled={busy}
          aria-pressed={source === item}
          variant={source === item ? 'primary' : 'secondary'}
          data-testid={'connection-resource-' + index}
          onClick={() => {
            setSend(false)
            setSource(item)
          }}
        >
          {item.name} · {item.accountId || item.profile}
        </Button>
      ))}
      {page?.hasMore && page.nextCursor && (
        <Button
          disabled={busy}
          data-testid="connection-more"
          onClick={() => search(page.nextCursor)}
        >
          {zh ? '下一页' : 'Next page'}
        </Button>
      )}
      {source && (
        <>
          <p>
            {zh
              ? '任务可以读取此资源中匹配的事件。请确认内容可以在项目中使用。'
              : 'Tasks can read matching events from this resource. Confirm that the project may use this content.'}
          </p>
          {canSend && (
            <label className="flex min-h-11 items-center gap-2">
              <Checkbox
                data-testid="connection-allow-send"
                disabled={busy}
                checked={send}
                onCheckedChange={v => setSend(v === true)}
              />
              {zh
                ? '允许新建的 Codex 任务逐次确认后发送消息'
                : 'Allow new Codex tasks to send messages with confirmation each time'}
            </label>
          )}
        </>
      )}
      {error && (
        <p role="alert">
          {zh
            ? '操作失败，请检查设备和账号授权，确认资源未重复添加后重试。'
            : 'Check device access, account authorization and duplicate grants, then retry.'}
        </p>
      )}
      {busy && <p role="status">{zh ? '正在处理…' : 'Working…'}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} data-testid="connection-cancel" onClick={onCancel}>
          {zh ? '取消' : 'Cancel'}
        </Button>
        {(!devices?.some(d => d.status !== 'offline') ||
          (error && !providers) ||
          providers?.length === 0) &&
          !busy && (
            <Button
              data-testid="connection-retry"
              onClick={() =>
                device ? chooseDevice(device) : void run(() => directory.devices(), setDevices)
              }
            >
              {zh ? '重试' : 'Retry'}
            </Button>
          )}
        <Button
          variant="primary"
          disabled={!source || busy}
          data-testid="connection-grant"
          onClick={() => {
            if (source)
              void run(
                () => onSave(device, source, send && canSend),
                () => {}
              )
          }}
        >
          {zh ? '授权项目使用' : 'Grant access'}
        </Button>
      </div>
    </div>
  )
}
