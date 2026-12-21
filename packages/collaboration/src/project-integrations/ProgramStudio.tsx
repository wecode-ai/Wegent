import { memo, useMemo, useRef, useState } from 'react'
import { createCollaborationTranslator } from '../i18n'
import { PanelFeedback, usePanelData } from '../platform/usePanelData'
import { ArrowRight, FileJson, MessageSquarePlus, SquareTerminal, Sparkles } from 'lucide-react'
import { Button } from '../markdown/Button'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { Textarea } from '../controls/Textarea'
import { SelectField } from '../controls/SelectField'
import {
  requireValue,
  type Binding,
  type Definition,
  type IntegrationError,
  type IntegrationDevice,
} from './contract'
import { authorPrompt, errorLabel } from './messages'
import {
  accessChanges,
  developmentPrompt,
  joinDefinition,
  parameterHint,
  proposal,
  splitDefinition,
  type EditorState,
  type SourceCode,
} from './authoring'
import { failure } from './report'
import { Steps } from './RunDetails'

const ModelPicker = memo(SelectField<string>)

interface Props {
  busy: boolean
  setBusy(value: boolean): void
  editor: EditorState
  device: IntegrationDevice
  zh: boolean
  review(def: Definition, prior: Binding, signal: AbortSignal): Promise<void>
  close(): void
}

export function ProgramStudio({ editor, device, zh, busy, setBusy, review, close }: Props) {
  const catalog = usePanelData(device.developmentModels ?? device.models)
  const models = catalog.data ?? []
  const modelOptions = useMemo(
    () => catalog.data?.map(({ id, label }) => ({ value: id, label })) ?? [],
    [catalog.data]
  )
  const [source, setSource] = useState(() => splitDefinition(editor.binding.definition))
  const [suggested, setSuggested] = useState<SourceCode & { changes: string[] }>()
  const [unparsed, setUnparsed] = useState('')
  const [unchanged, setUnchanged] = useState<SourceCode>()
  const [goal, setGoal] = useState('')
  const [chosenModel, selectModel] = useState('')
  const modelId = chosenModel || (models.length === 1 ? models[0].id : '')
  const [failureState, setFailure] = useState<{
    scope: string
    error: IntegrationError
  }>()
  const error = failureState?.scope === device.scope ? failureState.error : undefined
  const [dismissed, dismiss] = useState<IntegrationError | string[]>()
  const task = useRef<AbortController | undefined>(undefined)
  const diagnostics = editor.error ?? editor.steps
  const problem = dismissed === diagnostics ? undefined : editor.error
  const hint = useMemo(
    () => (problem ? parameterHint(editor, zh) : undefined),
    [editor, problem, zh]
  )
  function modify(next: SourceCode) {
    dismiss(diagnostics)
    setSource(next)
    setFailure(undefined)
    setUnparsed('')
  }
  async function run(generate: boolean) {
    if (task.current) return
    const request = new AbortController()
    const signal = AbortSignal.any([device.account, request.signal])
    task.current = request
    setBusy(true)
    setFailure(undefined)
    setUnparsed('')
    setUnchanged(undefined)
    try {
      if (!generate) {
        const def = joinDefinition(source)
        requireValue(!editor.binding.revision || editor.binding.definition.id === def.id, 'changed')
        await review(def, editor.binding, signal)
        return
      }
      const model = models.find(item => item.id === modelId)
      requireValue(model, 'model')
      const result = await model.generate(
        developmentPrompt(zh, !!device.remote, !!problem),
        {
          request:
            goal.trim() ||
            (zh ? '修复试跑失败，保留业务目标' : 'Fix the preview error without changing the goal'),
          ...source,
          error: problem && {
            code: problem.code,
            source: problem.source,
            hint,
          },
          steps: dismissed === diagnostics ? undefined : editor.steps,
        },
        signal
      )
      signal.throwIfAborted()
      try {
        const candidate = proposal(result, source)
        if (
          candidate.program === source.program.trim() &&
          candidate.manifest === source.manifest.trim()
        ) {
          setUnchanged(source)
          return
        }
        setSuggested({
          ...candidate,
          changes: accessChanges(source, candidate, zh),
        })
      } catch (e) {
        setFailure({ scope: device.scope, error: failure(e) })
        setUnparsed(result.slice(0, 512 * 1024))
      }
    } catch (e) {
      if (!signal.aborted) setFailure({ scope: device.scope, error: failure(e) })
    } finally {
      task.current = undefined
      setBusy(false)
    }
  }
  const locked = busy || !!suggested
  return (
    <section className="min-w-0 space-y-4" data-testid="integration-studio">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 break-words text-base font-medium">
          {editor.binding.revision
            ? editor.binding.definition.name
            : zh
              ? '新建采集程序'
              : 'New collection program'}
        </h3>
        {device.author && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="integration-developer-chat"
            disabled={busy}
            onClick={() => device.author?.(authorPrompt(zh))}
          >
            <MessageSquarePlus />
            {zh ? '在独立会话中开发' : 'Open a development chat'}
          </Button>
        )}
      </div>
      {problem && (
        <div
          role="alert"
          className="space-y-2 rounded-lg bg-muted/50 p-3 text-sm"
          data-testid="integration-debug"
        >
          <p className="text-destructive">{errorLabel(problem, zh)}</p>
          {hint && <p data-testid="integration-parameter-hint">{hint}</p>}
          <Steps steps={editor.steps ?? []} zh={zh} />
        </div>
      )}
      <PanelFeedback
        state={catalog}
        translate={createCollaborationTranslator(zh ? 'zh-CN' : 'en')}
        testId="integration-developer-models"
        errorMessage={
          zh
            ? '暂时无法读取开发模型。仍可编写和试跑程序。'
            : 'Development models are unavailable. You can still edit and preview the program.'
        }
      />
      {models.length > 0 ? (
        <div className="space-y-2">
          <div className="rounded-xl border border-border p-2 focus-within:border-text-secondary">
            <Textarea
              className="min-h-16 resize-y border-0 p-1.5 shadow-none keyboard:focus-visible:ring-0 md:min-h-16"
              data-testid="integration-request"
              rows={2}
              value={goal}
              aria-label={zh ? '采集需求' : 'Collector request'}
              disabled={locked}
              onChange={e => setGoal(e.target.value)}
              placeholder={
                zh
                  ? '想同步什么？告诉 AI 数据从哪里来、哪些变化值得跟进、结果放在哪儿。'
                  : 'Describe the source, how to detect changes, and where the results should go…'
              }
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ModelPicker
                density="compact"
                appearance="plain"
                className="max-w-full sm:w-60"
                testId="integration-developer-model"
                value={modelId}
                onChange={selectModel}
                disabled={locked}
                accessibleLabel={zh ? '开发模型' : 'Development model'}
                placeholder={zh ? '选择开发模型' : 'Choose development model'}
                options={modelOptions}
              />
              <Button
                size="sm"
                variant="secondary"
                data-testid="integration-generate"
                disabled={locked || !modelId || (!goal.trim() && !problem)}
                onClick={() => void run(true)}
              >
                <Sparkles />
                {busy
                  ? zh
                    ? '处理中…'
                    : 'Working…'
                  : problem
                    ? zh
                      ? '让 AI 修复'
                      : 'Fix with AI'
                    : zh
                      ? '生成代码'
                      : 'Generate code'}
              </Button>
            </div>
          </div>
          <p className="text-xs leading-5 text-text-secondary">
            {zh
              ? '开发模型会收到需求、权限清单、代码和试跑诊断。请勿填写密钥。运行时使用的模型可在下一步选择。'
              : 'The development model receives your request, manifest, code and diagnostics. Keep secrets out of the editor. Choose the runtime model separately.'}
          </p>
        </div>
      ) : catalog.loading || catalog.error !== undefined ? null : (
        <p className="text-xs text-text-secondary">
          {zh
            ? '在设置里添加模型即可让 AI 生成或修复代码。也可以直接编写。'
            : 'Add a model in Settings to generate or repair code, or write it directly.'}
        </p>
      )}
      {unchanged === source && (
        <p
          role="status"
          data-testid="integration-unchanged"
          className="text-xs text-text-secondary"
        >
          {zh
            ? '模型返回了原草稿。可以补充修改要求，或直接编辑下方代码。'
            : 'The model returned the same draft. Refine your request or edit the code below.'}
        </p>
      )}
      {unparsed && (
        <div className="space-y-2 text-xs" data-testid="integration-unparsed">
          <p role="alert">
            {zh
              ? '模型的回复无法直接应用，已保留草稿。可参考下方回复手动修改，或补充要求后重新生成。'
              : 'The suggestion could not be applied. Your draft is unchanged. Edit it manually or refine your request.'}
          </p>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{unparsed}</pre>
        </div>
      )}
      {suggested && (
        <div
          className="space-y-2 rounded-lg border border-border p-3 text-sm"
          data-testid="integration-suggestion"
        >
          <p className="font-medium">{zh ? 'AI 建议的版本' : 'Suggested version'}</p>
          {!!suggested.changes.length && (
            <p role="status" className="text-xs" data-testid="integration-manifest-changes">
              {zh ? '建议修改的权限或设置' : 'Proposed permission or setting changes'} ·{' '}
              {suggested.changes.join(zh ? '、' : ', ')}
            </p>
          )}
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">
            {suggested.manifest + '\n\n' + suggested.program}
          </pre>
          <div className="flex flex-wrap gap-2">
            {suggested.manifest !== source.manifest && (
              <Button
                size="sm"
                variant="outline"
                data-testid="integration-apply-program-only"
                onClick={() => {
                  modify({ ...source, program: suggested.program })
                  setSuggested(undefined)
                }}
              >
                {zh ? '仅应用代码，保留清单' : 'Apply code only'}
              </Button>
            )}
            <Button
              size="sm"
              data-testid="integration-apply-code"
              onClick={() => {
                modify({
                  manifest: suggested.manifest,
                  program: suggested.program,
                })
                setSuggested(undefined)
              }}
            >
              {zh ? '应用到草稿' : 'Apply to draft'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="integration-dismiss-code"
              onClick={() => setSuggested(undefined)}
            >
              {zh ? '保留原版' : 'Keep current version'}
            </Button>
          </div>
        </div>
      )}
      <div className="integration-studio-fields">
        {(['manifest', 'program'] as const).map(field => (
          <label key={field} className="block min-w-0 space-y-2">
            <span className="flex items-center gap-2 text-sm font-medium">
              {field === 'manifest' ? (
                <FileJson className="size-4 text-text-secondary" aria-hidden />
              ) : (
                <SquareTerminal className="size-4 text-text-secondary" aria-hidden />
              )}
              {field === 'manifest'
                ? zh
                  ? '权限清单 · JSON'
                  : 'Manifest · JSON'
                : zh
                  ? '采集程序 · JavaScript'
                  : 'Collector · JavaScript'}
            </span>
            <Textarea
              className="min-w-0 max-h-96 resize-y bg-muted/30 font-mono text-xs leading-5"
              spellCheck={false}
              autoCapitalize="off"
              data-testid={'integration-source-' + field}
              rows={11}
              disabled={locked}
              value={source[field]}
              onChange={e => modify({ ...source, [field]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <CollapsibleRoot className="text-xs leading-5 text-text-secondary">
        <CollapsibleTrigger className="w-fit text-xs" data-testid="integration-code-help">
          {zh ? 'SDK 与调试方法' : 'SDK and debugging tips'}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {zh
            ? 'sdk 为 true 时可直接使用 sources.read、issues.upsert、data.upsert、model.json 和 state.changed。试跑时可用 await debug(名称, 值) 查看样本。移除 sdk 即可直接用 call 调用底层能力并返回结果。'
            : 'With sdk enabled, use sources.read, issues.upsert, data.upsert, model.json and state.changed. Use await debug(label, value) for preview samples. Omit sdk to use call and return your own result.'}
        </CollapsiblePanel>
      </CollapsibleRoot>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
      <div className="flex flex-wrap gap-2 border-t border-border pt-4">
        <Button
          size="sm"
          data-testid="integration-review-code"
          disabled={locked}
          onClick={() => void run(false)}
        >
          {zh ? '检查权限并试跑' : 'Review and test'}
          <ArrowRight />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="integration-close-code"
          onClick={() => {
            if (task.current) task.current.abort()
            else close()
          }}
        >
          {busy ? (zh ? '停止' : 'Stop') : zh ? '关闭草稿' : 'Close draft'}
        </Button>
      </div>
    </section>
  )
}
