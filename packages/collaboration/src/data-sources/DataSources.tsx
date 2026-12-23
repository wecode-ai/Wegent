import { SourceRule } from './SourceRule'
import type { WorkspaceAutomationRule } from '../ports/SharedWorkspaceApi'
import { FailureList } from './FailureList'
import { useCallback, useState } from 'react'
import { Button } from '../markdown/Button'
import { Checkbox } from '../controls/Checkbox'
import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import { SelectField } from '../controls/SelectField'
import {
  callSource,
  type SourcesApi,
  type Draft,
  type Page,
  type Call,
  type Mapping,
} from './types'
const mapping: Mapping = {
  list: '',
  key: 'id',
  title: 'title',
  description: '',
}
const example = `data => data.map(row => ({
  key: row.id,
  title: row.title,
  description: row.description ?? ''
}))`
function blank(): Draft {
  return {
    config: {
      name: '',
      url: '',
      method: 'GET',
      format: 'json',
      interval: 5,
      enabled: true,
      importExisting: false,
      transform: mapping,
    },
  }
}
export default function DataSources({
  request,
  loadRules,
  projectId,
  zh,
}: {
  request: SourcesApi
  loadRules?: () => Promise<WorkspaceAutomationRule[]>
  projectId: string
  zh: boolean
}) {
  const [call] = useState(() => callSource(request, projectId))
  const [page, setPage] = useState<Page>()
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [remove, setRemove] = useState('')
  const [after, setAfter] = useState('')
  const load = useCallback(
    async (cursor = '', operation?: () => Promise<unknown>) => {
      setBusy(true)
      setFailed(false)
      try {
        await operation?.()
        setRemove('')
        const data = await call<Page>('list', { after: cursor })
        setPage(data)
        setAfter(cursor)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    },
    [call]
  )
  const mount = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) void load()
    },
    [load]
  )
  async function edit(id: string) {
    setBusy(true)
    setFailed(false)
    try {
      setDraft(await call<Draft>('get', { id }))
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      ref={mount}
      data-testid="project-data-sources"
      className="mx-auto max-w-4xl space-y-5 px-4 py-6 text-sm text-text-primary"
    >
      {draft ? (
        <Editor
          initial={draft}
          loadRules={loadRules}
          call={call}
          zh={zh}
          close={saved => {
            setDraft(undefined)
            if (saved) void load()
          }}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">{zh ? '项目数据源' : 'Project data sources'}</h2>
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={busy}
                data-testid="sources-refresh"
                onClick={() => void load(after)}
              >
                {zh ? '刷新' : 'Refresh'}
              </Button>
              <Button data-testid="sources-add" onClick={() => setDraft(blank())}>
                {zh ? '添加数据源' : 'Add data source'}
              </Button>
            </div>
          </div>
          <p className="text-text-secondary">
            {zh
              ? '由服务器按计划同步。关闭网页或退出 Wework 后仍会运行。'
              : 'Scheduled on the server. Sync continues when you close the browser or Wework.'}
          </p>
          {busy && <p role="status">{zh ? '正在处理…' : 'Working…'}</p>}
          {failed && (
            <p role="alert">
              {zh
                ? '操作未完成。请刷新检查权限和版本。'
                : 'Request failed. Refresh to check access and version.'}
            </p>
          )}
          {page && !page.items.length && <p>{zh ? '暂无数据源' : 'No sources yet'}</p>}
          {page?.items.map(s => {
            const report = s.report
            return (
              <section key={s.id} className="space-y-2 border-t border-border py-3">
                <h3 className="break-words font-medium">{s.name}</h3>
                <p className="text-text-secondary">
                  {s.enabled && s.method === 'PUSH'
                    ? zh
                      ? '接收推送'
                      : 'Listening'
                    : s.enabled
                      ? zh
                        ? '每 ' + s.interval + ' 分钟'
                        : 'Every ' + s.interval + ' min'
                      : zh
                        ? '已暂停'
                        : 'Paused'}{' '}
                  ·{' '}
                  {s.running
                    ? zh
                      ? '同步中'
                      : 'Running'
                    : s.lastRun
                      ? new Date(s.lastRun * 1000).toLocaleString()
                      : '—'}
                </p>
                {s.method === 'PUSH' && (
                  <p className="break-all">
                    POST /api/v1/cloud-projects/{projectId}/data-sources ·{' '}
                    <code>
                      {JSON.stringify({
                        action: 'deliver',
                        id: s.id,
                        payload: [],
                      })}
                    </code>
                  </p>
                )}
                {s.method === 'PUSH' && s.enabled && !s.lastRun && (
                  <p role="status">
                    {zh ? '已启用，等待首次推送' : 'Enabled, awaiting first delivery'}
                  </p>
                )}
                {s.queued === 1 && (
                  <p role="status">{zh ? '正在排队建单' : 'Issue creation queued'}</p>
                )}
                {!!s.hasFailures && (
                  <FailureList id={s.id} call={call} zh={zh} refresh={() => void load(after)} />
                )}
                {!!report?.rejected && (
                  <p role="alert">
                    {zh ? '上次同步无效记录' : 'Invalid in last sync'} · {report.rejected}
                  </p>
                )}
                {!!report?.failed && (
                  <p role="alert">
                    {zh ? '上次同步处理失败' : 'Failed during last sync'} · {report.failed}
                  </p>
                )}
                {report?.more && <p>{zh ? '正在分批读取' : 'Reading pages'}</p>}
                {report &&
                  (report.error ? (
                    <p role="alert">
                      {report.error === 'pageSize'
                        ? zh
                          ? '单页超过 4096 条，请缩小分页后重试。'
                          : 'Page exceeds 4,096 rows. Reduce the page size and retry.'
                        : (zh ? '同步失败' : 'Sync failed') + ' · ' + report.error}
                    </p>
                  ) : (
                    <p>
                      {zh ? '读取' : 'Read'} {report.read} ·{' '}
                      {report.baseline
                        ? zh
                          ? '已记录存量，未建单'
                          : 'Baseline saved'
                        : (zh ? '累计建单 ' : 'Total created ') + s.created}
                      {report.pending && (zh ? ' · 上次同步有积压' : ' · Backlog at last sync')}
                    </p>
                  ))}
                <div className="flex flex-wrap gap-2">
                  {s.method !== 'PUSH' && (
                    <Button
                      variant="outline"
                      disabled={busy || s.running === 1}
                      data-testid={'source-sync-' + s.id}
                      onClick={() => void load(after, () => call('sync', { id: s.id }))}
                    >
                      {zh ? '立即同步' : 'Sync now'}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    disabled={busy}
                    data-testid={'source-edit-' + s.id}
                    onClick={() => void edit(s.id)}
                  >
                    {zh ? '编辑' : 'Edit'}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    data-testid={'source-remove-' + s.id}
                    onClick={() =>
                      remove === s.id
                        ? void load('', () => call('remove', { id: s.id, revision: s.revision }))
                        : setRemove(s.id)
                    }
                  >
                    {remove === s.id
                      ? zh
                        ? '确认删除配置与进度，保留事项'
                        : 'Confirm removal and keep issues'
                      : zh
                        ? '移除'
                        : 'Remove'}
                  </Button>
                  {remove === s.id && (
                    <Button
                      variant="ghost"
                      data-testid="source-cancel-remove"
                      onClick={() => setRemove('')}
                    >
                      {zh ? '取消' : 'Cancel'}
                    </Button>
                  )}
                </div>
              </section>
            )
          })}
          {after && (
            <Button data-testid="sources-first" onClick={() => void load()}>
              {zh ? '首页' : 'First'}
            </Button>
          )}
          {page?.more && (
            <Button
              data-testid="sources-next"
              disabled={busy}
              onClick={() => void load(page.items[page.items.length - 1].id)}
            >
              {zh ? '下一页' : 'Next'}
            </Button>
          )}
        </>
      )}
    </div>
  )
}
function Editor({
  initial,
  loadRules,
  call,
  zh,
  close,
}: {
  initial: Draft
  loadRules?: () => Promise<WorkspaceAutomationRule[]>
  call: Call
  zh: boolean
  close: (saved: boolean) => void
}) {
  const [c, set] = useState(initial.config)
  const selectRule = useCallback(
    (automationRuleId?: string) => set(current => ({ ...current, automationRuleId })),
    []
  )
  const [body, setBody] = useState(JSON.stringify(c.body ?? {}, null, 2))
  const [sample, setSample] = useState<{
    count: number
    samples: unknown[]
    rejected: number
  }>()
  const [extras, setExtras] = useState(c.extra?.join(', ') ?? '')
  const push = c.method === 'PUSH'
  const connector = c.method === 'CONNECTOR'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function change(patch: Partial<typeof c>) {
    set({ ...c, ...patch })
    setSample(undefined)
    setError('')
  }
  const fields = typeof c.transform === 'string' ? null : c.transform
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const config = {
        ...c,
        automationRuleId: c.automationRuleId?.trim() || undefined,
        url: push ? '' : c.url,
        page: c.method === 'GET' && c.format === 'json' ? c.page : undefined,
        extra:
          !push && !fields && c.format === 'json'
            ? extras
                .split(',')
                .map(v => v.trim())
                .filter(Boolean)
            : [],
        credential: push || connector ? undefined : c.credential,
        body: c.method === 'POST' || connector ? JSON.parse(body) : undefined,
      }
      if (!sample)
        setSample(
          await call('preview', {
            config,
            payload: push ? JSON.parse(body) : undefined,
          })
        )
      else {
        await call('save', { ...initial, config })
        close(true)
      }
    } catch (e) {
      setError(
        e instanceof SyntaxError
          ? 'JSON'
          : sample
            ? zh
              ? '保存结果未确认，请刷新列表核对版本。'
              : 'Save not confirmed. Refresh and check the version.'
            : zh
              ? '试读失败。请检查 HTTPS 地址、凭据引用、字段或脚本返回值。'
              : 'Check HTTPS access, credential reference, fields and script output.'
      )
    } finally {
      setBusy(false)
    }
  }
  const select = (
    name: string,
    label: string,
    value: string,
    options: string[][],
    onChange: (v: string) => void,
    disabled = false
  ) => (
    <div className="space-y-1">
      <span>{label}</span>
      <SelectField
        testId={'source-' + name}
        accessibleLabel={label}
        value={value}
        disabled={disabled || busy}
        options={options.map(([value, label]) => ({ value, label }))}
        onChange={onChange}
      />
    </div>
  )
  return (
    <form
      className="space-y-4"
      onSubmit={e => {
        e.preventDefault()
        if (!busy) void submit()
      }}
    >
      <h2 className="text-lg font-semibold">
        {initial.id ? (zh ? '编辑数据源' : 'Edit source') : zh ? '添加数据源' : 'Add data source'}
      </h2>
      <fieldset className="space-y-4" disabled={busy}>
        <div>
          <label>
            {zh ? '名称' : 'Name'}
            <TextField
              data-testid="source-name"
              required
              maxLength={100}
              value={c.name}
              onChange={e => change({ name: e.target.value })}
            />
          </label>
        </div>
        {select(
          'method',
          zh ? '接入方式' : 'Connection',
          c.method,
          [
            ['GET', 'HTTPS GET'],
            ['POST', 'HTTPS POST'],
            ['CONNECTOR', zh ? '只读连接器' : 'Read-only connector'],
            ['PUSH', 'Webhook'],
          ],
          method => {
            setBody(method === 'PUSH' ? '[]' : '{}')
            change({
              method,
              format: 'json',
              url: '',
              credential: null,
              page: null,
            })
          }
        )}
        {!push && (
          <label className="block">
            {connector
              ? zh
                ? '连接器工具全名'
                : 'Qualified connector tool'
              : zh
                ? '只读查询接口 · HTTPS'
                : 'Read-only query endpoint · HTTPS'}
            <TextField
              required
              type={connector ? 'text' : 'url'}
              data-testid="source-url"
              value={c.url}
              placeholder={connector ? undefined : 'https://example.com/items'}
              onChange={e => change({ url: e.target.value })}
            />
          </label>
        )}
        {!push && !connector && (
          <div className="grid gap-4 md:grid-cols-2">
            {select(
              'format',
              zh ? '响应格式' : 'Response format',
              c.format,
              [
                ['json', 'JSON'],
                ['text', zh ? '文本' : 'Text'],
                ['hex', zh ? '二进制 · HEX' : 'Binary · HEX'],
              ],
              format =>
                change({
                  format,
                  transform: format !== 'json' && fields ? example : c.transform,
                })
            )}
            <label>
              {zh ? '服务端凭据别名（可选）' : 'Server credential alias (optional)'}
              <TextField
                data-testid="source-credential"
                value={c.credential ?? ''}
                onChange={e => change({ credential: e.target.value || null })}
              />
            </label>
          </div>
        )}
        {connector && (
          <p>
            {zh
              ? '以保存人的已授权连接执行。请确认结果可以共享给项目。'
              : 'Uses your authorized connection. Confirm results can be shared with the project.'}
          </p>
        )}
        {push && (
          <p>
            {zh
              ? '试读使用下面的样例。保存后按列表中的地址和格式，以项目管理者身份推送。'
              : 'Preview uses this sample. Post as a project manager using the endpoint shown after saving.'}
          </p>
        )}
        {(push || connector || c.method === 'POST') && (
          <label className="block">
            {push
              ? zh
                ? '推送样例 · JSON'
                : 'Sample payload · JSON'
              : connector
                ? zh
                  ? '工具参数 · JSON'
                  : 'Arguments · JSON'
                : zh
                  ? '请求体 · JSON'
                  : 'Body · JSON'}
            <Textarea
              rows={4}
              data-testid="source-body"
              value={body}
              onChange={e => {
                setBody(e.target.value)
                change({})
              }}
            />
          </label>
        )}
        <p className="text-xs text-text-secondary">
          {zh
            ? '转换后每页最多 4096 条。请勿在地址、请求体或脚本中填写密钥。预览和同步都会调用接口，请只使用查询接口。'
            : 'Return at most 4,096 rows per page. Keep secrets out of URLs, bodies and scripts. Preview and sync both call the endpoint. Use read-only queries.'}
        </p>
        {c.format === 'json' &&
          select(
            'mode',
            zh ? '转换方式' : 'Transform',
            fields ? 'fields' : 'script',
            [
              ['fields', zh ? '字段映射' : 'Map fields'],
              ['script', zh ? '自定义脚本' : 'Custom script'],
            ],
            v => change({ transform: v === 'fields' ? mapping : example })
          )}
        {fields ? (
          <div className="grid gap-4 md:grid-cols-2">
            {(
              [
                'list',
                'key',
                'title',
                'description',
                'priority',
                'tags',
                'start_at',
                'due_at',
              ] as const
            ).map((k, i) => (
              <label key={k}>
                {
                  (zh
                    ? [
                        '列表路径（根数组留空）',
                        '唯一编号',
                        '标题',
                        '描述（可选）',
                        '优先级',
                        '标签数组',
                        '开始时间',
                        '截止时间',
                      ]
                    : [
                        'List path (blank for root array)',
                        'Stable ID',
                        'Title',
                        'Description (optional)',
                        'Priority',
                        'Tags array',
                        'Start date',
                        'Due date',
                      ])[i]
                }
                <TextField
                  data-testid={'source-' + k}
                  required={k === 'key' || k === 'title'}
                  placeholder={['data.items', 'id', 'title', 'details.text'][i]}
                  value={fields[k] ?? ''}
                  onChange={e => change({ transform: { ...fields, [k]: e.target.value } })}
                />
              </label>
            ))}
          </div>
        ) : (
          <>
            <label className="block">
              JavaScript · QuickJS
              <Textarea
                data-testid="source-script"
                className="font-mono"
                rows={7}
                required
                value={String(c.transform)}
                onChange={e => change({ transform: e.target.value })}
              />
            </label>
            <p className="text-xs text-text-secondary">
              {zh
                ? '返回数组，每条包含 key、title 和可选的 description、tags、priority、start_at、due_at。'
                : 'Return an array with key and title. Optional fields include description, tags, priority, start_at and due_at.'}
            </p>
          </>
        )}
        {c.method === 'GET' && c.format === 'json' && (
          <>
            <label className="flex gap-2">
              <Checkbox
                data-testid="source-pagination"
                checked={!!c.page}
                onCheckedChange={v =>
                  change({
                    page: v === true ? { parameter: 'cursor', next: 'next' } : null,
                  })
                }
              />
              {zh ? '分页与增量读取' : 'Pagination and incremental reads'}
            </label>
            {c.page && (
              <div className="grid gap-3 md:grid-cols-2">
                {(['parameter', 'next', 'since', 'watermark'] as const).map((field, i) => (
                  <label key={field}>
                    {
                      (zh
                        ? ['游标参数', '下一页游标路径', '增量参数（可选）', '增量位置路径（可选）']
                        : [
                            'Cursor parameter',
                            'Next cursor path',
                            'Incremental parameter (optional)',
                            'Watermark path (optional)',
                          ])[i]
                    }
                    <TextField
                      data-testid={'source-page-' + field}
                      required={i < 2}
                      value={c.page?.[field] ?? ''}
                      onChange={e =>
                        change({
                          page: {
                            ...c.page!,
                            [field]: e.target.value || undefined,
                          },
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
          </>
        )}
        {!push && !fields && c.format === 'json' && (
          <label className="block">
            {zh
              ? '并行接口别名（逗号分隔，脚本接收 { data, extra }）'
              : 'Additional aliases (comma-separated, script receives { data, extra })'}
            <TextField
              data-testid="source-extra"
              value={extras}
              onChange={e => {
                setExtras(e.target.value)
                change({})
              }}
            />
          </label>
        )}
        <SourceRule
          loadRules={loadRules}
          ruleId={c.automationRuleId}
          zh={zh}
          busy={busy}
          onSelect={selectRule}
        />
        <p className="text-xs text-text-secondary">
          {zh
            ? '新事项沿用项目自动化规则，由规则指定的智能体在任务中处理。需要等待时，智能体可使用当前任务支持的事件订阅。'
            : 'New issues use project automation. The assigned agent can subscribe to events supported by its task.'}
        </p>
        {!initial.id && !push && (
          <label className="flex items-center gap-2">
            <Checkbox
              data-testid="source-import"
              checked={c.importExisting}
              onCheckedChange={v => change({ importExisting: v === true })}
            />
            {zh ? '首次同步也导入已有记录' : 'Import existing records on first sync'}
          </label>
        )}
        <label className="flex items-center gap-2">
          <Checkbox
            data-testid="source-enable"
            checked={c.enabled}
            onCheckedChange={v => change({ enabled: v === true })}
          />
          {push ? (zh ? '启用推送' : 'Enable delivery') : zh ? '持续同步' : 'Scheduled sync'}
        </label>
        {c.enabled && !push && (
          <label className="block">
            {zh ? '同步间隔（分钟）' : 'Interval (minutes)'}
            <TextField
              type="number"
              required
              min={1}
              max={525600}
              data-testid="source-interval"
              value={c.interval || ''}
              onChange={e => change({ interval: Number(e.target.value) })}
            />
          </label>
        )}
      </fieldset>
      {sample && (
        <div data-testid="source-sample">
          <p>
            {zh ? '试读记录数' : 'Preview count'} · {sample.count}
            {!!sample.rejected && (zh ? '无效记录 ' : 'Invalid records ') + sample.rejected}
          </p>
          <pre className="max-h-56 overflow-auto rounded-lg bg-muted p-3 text-xs">
            {JSON.stringify(sample.samples, null, 2)}
          </pre>
        </div>
      )}
      <p className="text-xs text-text-secondary">
        {push
          ? zh
            ? '推送按编号去重。'
            : 'Duplicate IDs are ignored.'
          : zh
            ? '保存后重新读取一次。默认首次只记录已有编号，后续只为新编号建单，不覆盖已有事项。'
            : 'Saving reads again. By default the first sync records existing IDs. Later syncs only create new issues.'}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={busy}
          data-testid={sample ? 'source-save' : 'source-preview'}
        >
          {busy
            ? '…'
            : sample
              ? zh
                ? push
                  ? '保存配置'
                  : '保存并同步'
                : push
                  ? 'Save configuration'
                  : 'Save and sync'
              : zh
                ? '试读并预览'
                : 'Preview'}
        </Button>
        <Button
          variant="ghost"
          data-testid="source-cancel"
          type="button"
          disabled={busy}
          onClick={() => close(false)}
        >
          {zh ? '取消' : 'Cancel'}
        </Button>
      </div>
    </form>
  )
}
