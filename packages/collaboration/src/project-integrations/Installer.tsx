import { useMemo, useRef, useState } from 'react'
import { Button } from '../markdown/Button'
import { ModelReferenceField } from '../controls/ModelReferenceField'
import { SelectField } from '../controls/SelectField'
import { actionTargets, postSettings } from './browserPost'
import { TextField } from '../controls/TextField'
import { Checkbox } from '../controls/Checkbox'
import {
  requireValue,
  type Binding,
  type Target,
  type IntegrationError,
  type RunReport,
} from './contract'
import type { EditorState } from './authoring'
import type { Summary, Phase } from './effects'
import { availableWorkbenches, type WorkbenchPage } from './workbench'
import { synchronize } from './runtime'
import { failure, job } from './controller'
import { Access } from './Access'
import { Results } from './Results'
import { McpAuthorization, mcpGroups } from './McpAuthorization'
import { Samples, Steps } from './RunDetails'
import { errorLabel, labels } from './messages'

export interface Draft {
  binding: Binding
  models: { id: string; label: string }[]
  installations: WorkbenchPage
}
interface Props {
  draft: Draft
  target: Target
  zh: boolean
  saved(binding: Binding): void
  edit(state: EditorState): void
  cancel(): void
}
export function Installer({ draft, target, zh, saved, cancel, edit }: Props) {
  const [binding, setBinding] = useState(draft.binding)
  const [installations, setInstallations] = useState(draft.installations)
  const [summary, setSummary] = useState<Summary>()
  const [error, setError] = useState<IntegrationError>()
  const [failedSteps, setFailedSteps] = useState<string[]>([])
  const [samples, setSamples] = useState<RunReport['samples']>()
  const [phase, setPhase] = useState<Phase>()
  const modelCache = useRef(new Map<string, string>())
  const task = useRef<AbortController | undefined>(undefined)
  const def = binding.definition
  const targets = useMemo(() => actionTargets(def), [def])
  const settings = useMemo(() => postSettings(def), [def])
  const { device } = target
  const groups = useMemo(() => mcpGroups(draft.binding), [draft.binding])
  const workbenches = useMemo(() => {
    const byId = new Map(installations.items.map(item => [item.id, item]))
    return {
      byId,
      options: Array.from(byId.values(), item => ({ value: item.id, label: item.name })),
    }
  }, [installations.items])
  const installed = binding.installation
  const selected = installed && workbenches.byId.get(installed.id)
  const outdated = !!selected && selected.revision !== installed?.revision
  const confirmed = selected && !outdated ? selected.id : ''
  function change(update: Partial<Binding>) {
    modelCache.current.clear()
    setSummary(undefined)
    setFailedSteps([])
    setSamples(undefined)
    setError(undefined)
    setBinding({ ...binding, ...update })
  }
  async function more() {
    if (!installations.cursor || task.current) return
    const request = new AbortController()
    task.current = request
    setError(undefined)
    setPhase('checking')
    try {
      const page = await availableWorkbenches(
        target,
        AbortSignal.any([request.signal, device.account]),
        installations.cursor
      )
      setInstallations({ cursor: page.cursor, items: [...installations.items, ...page.items] })
    } catch (e) {
      if (!request.signal.aborted) setError(failure(e))
    } finally {
      task.current = undefined
      setPhase(undefined)
    }
  }
  async function run() {
    if (task.current) return
    const request = new AbortController()
    task.current = request
    setFailedSteps([])
    setSamples(undefined)
    setError(undefined)
    try {
      setPhase('checking')
      if (!summary) {
        const result = await synchronize(target, binding, request.signal, {
          preview: true,
          record: report => {
            if (report.outcome === 'failed') {
              setFailedSteps(report.steps)
              setSamples(report.samples)
            }
          },
          progress: setPhase,
          modelCache: modelCache.current,
        })
        setSummary(result)
        return
      }
      setPhase('saving')
      requireValue(!device.account.aborted, 'auth')
      const next = await device.exclusive(def.id, request.signal, () =>
        device.save(binding, request.signal)
      )
      device.account.throwIfAborted()
      job(device, next).start(target, next, { modelCache: modelCache.current })
      saved(next)
    } catch (error) {
      if (!summary) modelCache.current.clear()
      if (request.signal.aborted) return
      const problem = failure(error)
      setError(problem)
      if (problem.code === 'workbench') {
        // The installation may have changed while the review was already open.
        setSummary(undefined)
        modelCache.current.clear()
        try {
          const page = await availableWorkbenches(
            target,
            AbortSignal.any([request.signal, device.account])
          )
          if (!request.signal.aborted) setInstallations(page)
        } catch (refreshError) {
          if (!request.signal.aborted) setError(failure(refreshError))
        }
      }
    } finally {
      task.current = undefined
      setPhase(undefined)
    }
  }
  return (
    <section data-testid="integration-install" className="min-w-0 space-y-4">
      <h3 className="break-words text-base font-medium">
        {def.name} ·{' '}
        {binding.revision
          ? zh
            ? '替换现有程序'
            : 'Replace installed program'
          : zh
            ? '检查权限'
            : 'Review permissions'}
      </h3>

      {!!binding.revision && (
        <p className="text-xs text-text-secondary">
          {zh
            ? '替换将保留运行设备的进度、事项关联和操作回执，按新授权重新运行。'
            : 'Replacing keeps the device’s progress, issue links and action receipts, then runs with the new grants.'}
        </p>
      )}
      <Access
        binding={binding}
        zh={zh}
        busy={!!phase}
        openBrowserSource={summary ? undefined : device.openBrowserSource}
      >
        {groups.map(group => (
          <McpAuthorization
            key={group.url}
            group={group}
            device={device}
            zh={zh}
            binding={binding}
            busy={!!phase}
            task={task}
            pending={active => setPhase(active ? 'checking' : undefined)}
            change={change}
          />
        ))}
      </Access>
      {(def.model || !!def.collections?.length) && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4 border-t border-border pt-4">
          {def.model && (
            <div className="grid min-w-0 content-start gap-1.5">
              <p className="text-sm font-medium">{zh ? '分析模型' : 'Runtime model'}</p>
              {draft.models.length ? (
                <ModelReferenceField
                  locale={zh ? 'zh-CN' : 'en'}
                  testId="integration-model"
                  accessibleLabel={zh ? '分析模型' : 'Model'}
                  value={binding.model ?? ''}
                  placeholder={zh ? '选择模型' : 'Choose a model'}
                  disabled={!!phase}
                  options={draft.models}
                  onChange={model =>
                    change({
                      model,
                      modelLabel: draft.models.find(item => item.id === model)?.label.slice(0, 128),
                    })
                  }
                />
              ) : (
                <p className="text-sm text-text-secondary">
                  {zh
                    ? '请先在模型设置中添加可用的模型，再导入程序。'
                    : 'Add a model in Settings before importing this program.'}
                </p>
              )}
            </div>
          )}
          {!!def.collections?.length && (
            <div className="grid min-w-0 content-start gap-1.5">
              <p className="text-sm font-medium">{zh ? '写入工作台' : 'Destination workbench'}</p>
              {outdated && (
                <p
                  role="status"
                  data-testid="integration-workbench-outdated"
                  className="text-sm text-text-secondary"
                >
                  {zh
                    ? '工作台版本或权限已更新。请重新选择工作台并预览，确认后再保存。'
                    : 'The workbench version or permissions changed. Select it again and preview before saving.'}
                </p>
              )}
              {installations.items.length ? (
                <SelectField
                  testId="integration-workbench"
                  accessibleLabel={zh ? '工作台' : 'Workbench'}
                  value={confirmed}
                  placeholder={zh ? '选择工作台' : 'Choose a workbench'}
                  disabled={!!phase}
                  options={workbenches.options}
                  onChange={id =>
                    change({
                      installation: {
                        id,
                        revision: workbenches.byId.get(id)!.revision,
                      },
                    })
                  }
                />
              ) : (
                <p className="text-sm text-text-secondary">
                  {zh
                    ? '此程序需要已授权读写项目数据的云端工作台。'
                    : 'This program needs a cloud workbench with project data access.'}
                </p>
              )}
              {installations.cursor && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!!phase}
                  data-testid="integration-workbench-more"
                  onClick={() => void more()}
                >
                  {zh ? '加载更多工作台' : 'Load more workbenches'}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {settings.map(key => (
        <label key={key} className="block space-y-1 break-all text-sm">
          <span>
            {zh ? '浏览器 POST 绑定值' : 'Browser POST setting'} · {key}
          </span>
          <TextField
            data-testid={'integration-post-setting-' + key}
            disabled={!!phase}
            required
            maxLength={256}
            value={binding.postValues?.[key] ?? ''}
            onChange={event =>
              change({
                postValues: {
                  ...binding.postValues,
                  [key]: event.target.value,
                },
                automatic: binding.automatic?.filter(id => !targets.get(id)?.post),
              })
            }
          />
        </label>
      ))}
      {def.actions
        ?.filter(item => item.review !== 'required')
        .map(item => (
          <label key={item.id} className="flex items-center gap-2 break-all text-sm">
            <Checkbox
              data-testid={'integration-auto-' + item.id}
              disabled={!!phase}
              checked={!!binding.automatic?.includes(item.id)}
              onCheckedChange={checked => {
                const set = new Set(binding.automatic)
                if (checked) set.add(item.id)
                else set.delete(item.id)
                change({ automatic: [...set] })
              }}
            />
            {item.kind === 'browserPost' && item.id + ' · '}
            {zh ? '授权自动发送到' : 'Automatically send to'} {targets.get(item.id)?.url}
          </label>
        ))}
      {summary ? (
        <Results
          project={target.project}
          summary={summary}
          binding={binding}
          busy={!!phase}
          zh={zh}
        />
      ) : (
        <p className="text-xs text-text-secondary">
          {zh
            ? '预览会读取来源并运行程序。模型调用可能产生费用。保存后才会写入项目或发送已声明的事件。'
            : 'Preview runs the program and may incur model charges. Project changes and declared events start after saving.'}
        </p>
      )}
      {!!failedSteps.length && (
        <div className="text-xs text-text-secondary">
          <Steps steps={failedSteps} zh={zh} />
          <Samples samples={samples} zh={zh} />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button
          data-testid={summary ? 'integration-save' : 'integration-preview'}
          size="sm"
          onClick={() => void run()}
          disabled={
            !!phase ||
            settings.some(key => !binding.postValues?.[key]?.trim()) ||
            groups.some(group => group.sources.some(({ id }) => !binding.mcp?.[id])) ||
            (!!def.model && !binding.model) ||
            (!!def.collections?.length && !confirmed)
          }
        >
          {phase
            ? labels(zh)[phase]
            : summary
              ? zh
                ? '保存并同步'
                : 'Save and sync'
              : zh
                ? '读取并预览'
                : 'Read and preview'}
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="integration-debug-code"
          disabled={!!phase}
          onClick={() => edit({ binding, error, steps: summary?.report.steps ?? failedSteps })}
        >
          {zh ? '返回代码调试' : 'Edit and debug'}
        </Button>
        <Button
          data-testid="integration-cancel"
          disabled={phase === 'saving'}
          size="sm"
          variant="ghost"
          onClick={() => {
            task.current?.abort()
            cancel()
          }}
        >
          {zh ? '取消' : 'Cancel'}
        </Button>
      </div>
    </section>
  )
}
