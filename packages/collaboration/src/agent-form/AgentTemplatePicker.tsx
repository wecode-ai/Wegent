import { ChevronDown, Import, TriangleAlert } from 'lucide-react'
import { useMemo, useState, useRef } from 'react'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { Button } from '../markdown/Button'
import { toComposerSkill, toComposerPlugin } from './AgentPromptEditor'
import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import type { UnifiedAgentPluginRef } from './types'
import {
  indexTemplateCatalog,
  prepareAgentTemplate,
  rewriteTemplateReferences,
  type AgentTemplate,
  type TemplateOption,
} from './agentTemplate'

export type AssistantLoader = () => Promise<TemplateOption[]>

function AssistantMenu({
  load,
  select,
  zh,
  disabled,
}: {
  load: AssistantLoader
  select(option: TemplateOption): void
  zh: boolean
  disabled: boolean
}) {
  const request = useRef(0)
  const [options, setOptions] = useState<TemplateOption[]>([])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const title = zh ? '从助理导入' : 'Import assistant'
  async function open() {
    const current = ++request.current
    setLoading(true)
    setFailed(false)
    try {
      const result = await load()
      if (current === request.current) setOptions(result)
    } catch {
      if (current === request.current) setFailed(true)
    } finally {
      if (current === request.current) setLoading(false)
    }
  }
  const status = loading
    ? zh
      ? '正在加载助理…'
      : 'Loading assistants…'
    : failed
      ? zh
        ? '加载失败，请重新打开'
        : 'Could not load. Reopen to retry.'
      : zh
        ? '暂无可导入的助理'
        : 'No assistants available'
  const items: ActionMenuItem[] =
    loading || failed || !options.length
      ? [{ testId: 'agent-template-status', label: status, disabled: true }]
      : options.map(option => ({
          testId: 'agent-template-select-option-' + option.id,
          label: option.name,
          onSelect: () => select(option),
        }))
  return (
    <ActionMenu
      testId="agent-template-open"
      menuTestId="agent-template-select"
      disabled={disabled}
      ariaLabel={title}
      placement="bottom-end"
      items={items}
      onOpenChange={next => {
        if (next) void open()
        else {
          request.current++
          setOptions([])
          setLoading(false)
        }
      }}
      triggerLabel={
        <>
          <Import className="size-4" aria-hidden />
          <span>{title}</span>
          <ChevronDown className="size-3.5" aria-hidden />
        </>
      }
    />
  )
}

interface ImportProps {
  language: string
  load?: AssistantLoader
  template?: AgentTemplate
  apply(template: AgentTemplate): void
  disabled: boolean
  pending: boolean
  failed: boolean
  skills: AgentCapabilitySkill[]
  plugins: UnifiedAgentPluginRef[]
  reload(): void
  managePlugins?(): void
}

// Keep source references intact until the destination catalog is ready. Once a
// user edits the prompt, scope changes must never restore the original text.
export function useAssistantImport({
  language,
  load,
  template,
  apply,
  disabled,
  pending,
  failed,
  skills,
  plugins,
  reload,
  managePlugins,
}: ImportProps) {
  const zh = language.startsWith('zh')
  const [displayName, setDisplayName] = useState(template?.name ?? '')
  const [edit, setSystemPrompt] = useState<string>()
  const [replace, setReplace] = useState<TemplateOption>()
  const [origin, setOrigin] = useState<TemplateOption>()
  const [reading, setReading] = useState(false)
  const [readError, setReadError] = useState(false)
  const index = useMemo(
    () =>
      template &&
      indexTemplateCatalog({
        skills: skills.map(toComposerSkill),
        apps: plugins.map(toComposerPlugin),
      }),
    [skills, plugins, template]
  )
  const draft = useMemo(
    () => template && index && prepareAgentTemplate(template, index),
    [template, index]
  )
  const systemPrompt = edit ?? draft?.prompt ?? ''
  const checked = useMemo(
    () =>
      edit !== undefined && index ? prepareAgentTemplate({ name: '', prompt: edit }, index) : draft,
    [edit, index, draft]
  )
  const missing = useMemo(
    () => [...new Set([...(draft?.missing ?? []), ...(checked?.missing ?? [])])],
    [draft, checked]
  )
  const busy = disabled || reading
  async function read(option: TemplateOption) {
    setReplace(undefined)
    setReadError(false)
    setReading(true)
    try {
      const source = await option.read()
      setOrigin(option)
      setDisplayName(source.name)
      setSystemPrompt(undefined)
      apply(source)
    } catch {
      setReadError(true)
    } finally {
      setReading(false)
    }
  }
  const headerAction = load && (
    <AssistantMenu
      zh={zh}
      disabled={busy}
      load={load}
      select={option => {
        if (displayName.trim() || systemPrompt.trim()) setReplace(option)
        else void read(option)
      }}
    />
  )
  const beforeFields = replace ? (
    <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
      <span className="mr-auto break-words">
        {zh
          ? '用「' + replace.name + '」替换当前名称和工作指令？'
          : 'Replace the name and instructions with “' + replace.name + '”?'}
      </span>
      <div className="ml-auto flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="agent-template-cancel"
          onClick={() => setReplace(undefined)}
        >
          {zh ? '取消' : 'Cancel'}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="agent-template-apply"
          onClick={() => void read(replace)}
        >
          {zh ? '替换' : 'Replace'}
        </Button>
      </div>
    </div>
  ) : readError ? (
    <p className="text-sm text-destructive" role="alert">
      {zh
        ? '读取助理失败，请检查权限后重新导入。'
        : 'Could not read the assistant. Check access and import again.'}
    </p>
  ) : reading || (template && pending) ? (
    <p role="status" className="text-sm text-text-secondary">
      {zh ? '正在导入助理…' : 'Importing assistant…'}
    </p>
  ) : null
  const feedback =
    template && !pending && (failed || missing.length > 0) ? (
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm text-text-secondary"
        role="status"
      >
        <TriangleAlert className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">
          {failed
            ? zh
              ? '无法检查目标环境的能力'
              : 'Could not check target capabilities'
            : (zh ? '缺失或未授权，将跳过 ' : 'Missing or unauthorized, skipping ') +
              missing.join(zh ? '、' : ', ')}
        </span>
        {managePlugins && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            data-testid="publish-plugins"
            disabled={busy}
            onClick={managePlugins}
          >
            {zh ? '管理插件' : 'Manage plugins'}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          type="button"
          data-testid={load ? 'agent-template-check' : 'publish-check'}
          disabled={busy}
          onClick={reload}
        >
          {zh ? '重新检查' : 'Check again'}
        </Button>
      </div>
    ) : null
  function removeReference(paths: Set<string>) {
    setSystemPrompt(
      rewriteTemplateReferences(systemPrompt, (label, path) =>
        paths.has(path) ? label : undefined
      )
    )
  }
  return {
    headerAction,
    beforeFields,
    feedback,
    displayName,
    setDisplayName,
    systemPrompt,
    setSystemPrompt,
    async validateSource() {
      if (!origin) return true
      const current = await origin.read(true).catch(() => null)
      const valid = !!current && current.prompt === template?.prompt
      setReadError(!valid)
      return valid
    },
    savedPrompt: checked?.prompt ?? systemPrompt,
    removeSkill(skill: AgentCapabilitySkill) {
      if (template) removeReference(new Set([toComposerSkill(skill).path]))
    },
    removePlugin(id: string) {
      if (!template) return
      const plugin = plugins.find(item => item.id === id)
      if (plugin) removeReference(new Set(['app://' + id, toComposerPlugin(plugin).skillPath!]))
    },
    reading,
    blocked: reading || !!replace || (!!template && (pending || failed)),
  }
}
