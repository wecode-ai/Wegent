import { useMemo, useState, type ReactNode } from 'react'
import { Code2, ShieldCheck } from 'lucide-react'
import { Button } from '../markdown/Button'
import type { Binding, IntegrationDevice, Source } from './contract'
import { checkSource } from './definition'
import { actionTargets } from './browserPost'
import { mcpGroups, McpSummary } from './McpAuthorization'

function OpenSource({
  source,
  open,
  busy,
  zh,
}: {
  source: Extract<Source, { kind: 'browser' | 'table' }>
  open: NonNullable<IntegrationDevice['openBrowserSource']>
  busy: boolean
  zh: boolean
}) {
  const [failed, setFailed] = useState(false)
  function openDeclaredPage() {
    try {
      checkSource(source)
      setFailed(!open(source.url))
    } catch {
      setFailed(true)
    }
  }
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 break-normal">
      <Button
        size="sm"
        variant="outline"
        data-testid={`integration-open-source-${source.id}`}
        onClick={openDeclaredPage}
        disabled={busy}
      >
        {zh ? '在本机内置浏览器打开来源' : 'Open source in the built-in browser'}
      </Button>
      {failed && (
        <span role="alert" className="text-sm text-destructive">
          {zh
            ? '无法打开来源。请检查网址和本机 Wework 的连接状态。'
            : 'Could not open the source. Check its URL and the connection on this device.'}
        </span>
      )}
    </div>
  )
}

export function Access({
  binding,
  zh,
  openBrowserSource,
  busy,
  children,
}: {
  binding: Binding
  zh: boolean
  openBrowserSource?: IntegrationDevice['openBrowserSource']
  busy: boolean
  children?: ReactNode
}) {
  const def = binding.definition
  const targets = useMemo(() => actionTargets(def), [def])
  const [expanded, setExpanded] = useState(false)
  const program = def.program
  return (
    <div
      className="min-w-0 space-y-3 break-words text-sm text-text-secondary"
      data-testid="integration-access"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck aria-hidden className="size-4 shrink-0" />
        <span className="font-medium text-text-primary">{zh ? '接入权限' : 'Permissions'}</span>
        <span className="min-w-0 break-all text-xs">
          {def.id}
          {binding.revision > 0 && (
            <>
              {' '}
              · {zh ? '安装版本' : 'Installed revision'} {binding.revision}
            </>
          )}
        </span>
        {typeof program === 'string' && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto text-text-secondary"
            data-testid="integration-source"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            <Code2 />
            {expanded ? (zh ? '收起代码' : 'Hide code') : zh ? '查看代码' : 'Review code'}
          </Button>
        )}
      </div>
      {expanded && typeof program === 'string' && (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
          {program}
        </pre>
      )}
      {children ??
        mcpGroups(binding).map(group => <McpSummary key={group.url} group={group} zh={zh} />)}
      {typeof program !== 'string' && <div className="break-all">GET · {program.url}</div>}
      {def.sources?.map(source =>
        source.kind === 'mcp' && source.auth === 'device' ? null : (
          <div key={source.id} className="break-all">
            <span className="font-medium text-text-primary">{source.id}</span> ·{' '}
            {source.kind === 'table' || source.kind === 'browser'
              ? zh
                ? '本机内置浏览器'
                : 'Built-in browser'
              : source.kind.toUpperCase()}{' '}
            · {'url' in source ? source.url : source.connector}
            {'tool' in source ? ' · ' + source.tool : ''}
            {source.kind === 'http' && source.format && <span> · {source.format}</span>}
            {source.kind === 'http' && !!source.query?.length && (
              <span>
                {' '}
                · {zh ? '可变查询参数' : 'Query parameters'} {source.query.join(', ')}
              </span>
            )}
            {source.kind === 'browser' && (
              <p className="break-normal">
                {source.access === 'interact'
                  ? zh
                    ? '使用本机登录状态访问同源网页和接口，可读取页面请求的 JSON 响应、点击和填写。预览也会实际操作页面。'
                    : 'Use this device’s sign-in for same-origin pages, requests, JSON responses, clicks and input. Preview also performs real interactions.'
                  : source.access === 'site'
                    ? zh
                      ? '使用本机登录状态访问同源网页和接口，可读取页面请求的 JSON 响应。'
                      : 'Read same-origin pages, requests and JSON responses using this device’s sign-in.'
                    : zh
                      ? '使用本机登录状态读取此页。'
                      : 'Read this page using this device’s sign-in.'}
              </p>
            )}
            {source.kind === 'table'
              ? ' · ' + (source.columns?.join(' / ') || (zh ? '全部可见列' : 'All visible columns'))
              : ''}
            {openBrowserSource && (source.kind === 'browser' || source.kind === 'table') && (
              <OpenSource source={source} open={openBrowserSource} busy={busy} zh={zh} />
            )}
          </div>
        )
      )}
      <div className="space-y-1.5 text-sm">
        {def.issues && (
          <p>
            {zh
              ? '创建和更新此程序关联的项目事项'
              : 'Create and update project issues linked to this program'}
          </p>
        )}
        {!!def.collections?.length && (
          <p>
            {zh ? '工作台读写' : 'Read and write workbench data'} · {def.collections.join(', ')}
          </p>
        )}
        {def.model && (
          <p>
            {zh
              ? '允许将程序选择的输入发送给所选模型'
              : 'Allow this program to send input to the selected model'}
            {binding.modelLabel && ' · ' + binding.modelLabel}
          </p>
        )}
        {def.actions?.map(action => (
          <div className="break-all" key={action.id}>
            {action.id} · POST · {targets.get(action.id)?.url} ·{' '}
            {action.review === 'required'
              ? zh
                ? '必须逐次人工确认'
                : 'Review required for every send'
              : binding.automatic?.includes(action.id)
                ? zh
                  ? '自动'
                  : 'Automatic'
                : zh
                  ? '人工确认'
                  : 'Manual confirmation'}
            {action.kind === 'browserPost' && (
              <p>
                {zh ? '使用本机内置浏览器登录态' : 'Uses the signed-in browser session'} ·{' '}
                {action.encoding} · {zh ? '站点账号' : 'Site account'}{' '}
                {binding.postValues?.[action.account.fromBinding] ?? action.account.fromBinding}
                {' · '}
                {zh ? '提交字段' : 'Request fields'}{' '}
                {Object.entries(action.fields)
                  .map(([key, field]) =>
                    'fromBinding' in field
                      ? key + '=' + (binding.postValues?.[field.fromBinding] ?? field.fromBinding)
                      : key
                  )
                  .join(', ')}
                {!!action.resultFields?.length && (
                  <>
                    {' '}
                    · {zh ? '回执字段' : 'Receipt fields'} {action.resultFields.join(', ')}
                  </>
                )}
              </p>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
