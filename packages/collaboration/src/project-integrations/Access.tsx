import { useState, type ReactNode } from 'react'
import { Code2, ShieldCheck } from 'lucide-react'
import { Button } from '../markdown/Button'
import type { Binding } from './contract'
import { mcpGroups, McpSummary } from './McpAuthorization'

export function Access({
  binding,
  zh,
  children,
}: {
  binding: Binding
  zh: boolean
  children?: ReactNode
}) {
  const def = binding.definition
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
            {action.id} · POST · {action.url} ·{' '}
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
          </div>
        ))}
      </div>
    </div>
  )
}
