import { useCallback, useRef, useState } from 'react'
import { FileArchive, FolderOpen, LoaderCircle, ShieldCheck, Sparkles } from 'lucide-react'
import { Textarea } from '../controls/Textarea'
import { TextField } from '../controls/TextField'
import { Button } from '../markdown/Button'
import { WorkbenchPreview } from './WorkbenchPreview'
import { readBundle, readZip, type ProjectBundle } from './bundle'
import type { WorkbenchClient } from './client'
import { appIcon } from './icons'
import { messages } from './messages'

interface Props {
  mode: 'ai' | 'import'
  client: WorkbenchClient
  locale: string
  onPublish(bundle: ProjectBundle): Promise<boolean>
  pending: boolean
}

function copy(zh: boolean) {
  return zh
    ? {
        prompt: '你希望工作台帮你做什么？',
        example:
          '例如，客服需要集中处理投诉。按紧急程度排列待审核的反馈，点开后查看原文、AI 建议和处理记录。',
        hint: '描述使用者、需要查看的数据和常用操作。请勿输入密钥或客户隐私信息。',
        generate: '生成工作台',
        regenerate: '重新生成',
        generating: '正在生成工作台…',
        rework: '需求已修改，请重新生成后再发布。',
        failure: '生成失败，请检查模型配置或修改需求后重试。',
        zip: '选择 ZIP 文件',
        folder: '选择文件夹',
        importHint: '选择包含 project-app.json 和 dist 目录的发布包。',
        reading: '正在读取发布包…',
        name: '工作台名称',
        scope: '本次授权仅面向当前项目。发布后还需确认权限并安装，启用后项目成员即可使用。',
        publish: '发布并授权本项目',
        publishing: '正在发布…',
      }
    : {
        prompt: 'What should your workbench help you do?',
        example:
          'For example, show support agents pending complaints by urgency. Open each one to see the original message, AI suggestion and history.',
        hint: 'Describe the users, data and actions. Leave out secrets and private customer information.',
        generate: 'Generate workbench',
        regenerate: 'Regenerate',
        generating: 'Generating workbench…',
        rework: 'Your requirements changed. Regenerate before publishing.',
        failure: 'Generation failed. Check the model settings or edit your request and try again.',
        zip: 'Choose ZIP file',
        folder: 'Choose folder',
        importHint: 'Select a release containing project-app.json and the dist folder.',
        reading: 'Reading release…',
        name: 'Workbench name',
        scope:
          'This grant applies only to this project. Review permissions and install after publishing. Project members can use the workbench once enabled.',
        publish: 'Publish and authorize this project',
        publishing: 'Publishing…',
      }
}

function BundlePicker({
  text,
  disabled,
  load,
}: {
  text: ReturnType<typeof copy>
  disabled: boolean
  load(read: (signal: AbortSignal) => Promise<ProjectBundle>): void
}) {
  const directory = useRef<HTMLInputElement>(null)
  const zip = useRef<HTMLInputElement>(null)
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-7">
      <p className="text-center text-sm text-text-secondary">{text.importHint}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          data-testid="workbench-create-pick-zip"
          onClick={() => zip.current?.click()}
        >
          <FileArchive />
          {text.zip}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          data-testid="workbench-create-pick-folder"
          onClick={() => directory.current?.click()}
        >
          <FolderOpen />
          {text.folder}
        </Button>
        <input
          type="file"
          hidden
          disabled={disabled}
          accept=".zip,application/zip"
          ref={zip}
          data-testid="workbench-create-zip"
          onChange={event => {
            const file = event.currentTarget.files?.[0]
            if (file) load(signal => readZip(file, signal))
            event.currentTarget.value = ''
          }}
        />
        <input
          type="file"
          hidden
          multiple
          disabled={disabled}
          {...{ webkitdirectory: '' }}
          ref={directory}
          data-testid="workbench-create-folder"
          onChange={event => {
            const files = event.currentTarget.files
            if (files?.length) load(signal => readBundle(files, signal))
            event.currentTarget.value = ''
          }}
        />
      </div>
    </div>
  )
}

export function CreateWorkbench(props: Props) {
  return <Draft key={props.client.projectId + ':' + props.mode} {...props} />
}

function Draft({ mode, client, locale, onPublish, pending }: Props) {
  const labels = messages(locale)
  const text = copy(locale.startsWith('zh'))
  const [prompt, setPrompt] = useState('')
  const [result, setResult] = useState<{ bundle: ProjectBundle; prompt: string }>()
  const [name, setName] = useState('')
  const [status, setStatus] = useState<'reading' | 'publishing'>()
  const [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (node) return () => operation.current?.abort()
  }, [])
  const busy = pending || !!status
  const stale = result && result.prompt !== prompt.trim()
  const promptTooLong = new TextEncoder().encode(prompt.trim()).length > 16384
  const nameTooLong = new TextEncoder().encode(name.trim()).length > 100
  const invalid = promptTooLong || (result && nameTooLong)
  async function load(read: (signal: AbortSignal) => Promise<ProjectBundle>) {
    if (pending || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setStatus('reading')
    setError('')
    setResult(undefined)
    try {
      const bundle = await read(controller.signal)
      if (controller.signal.aborted) return
      setResult({ bundle, prompt: prompt.trim() })
      setName(bundle.name)
    } catch {
      if (!controller.signal.aborted) setError(mode === 'ai' ? text.failure : labels.invalid)
    } finally {
      operation.current = null
      if (!controller.signal.aborted) setStatus(undefined)
    }
  }
  async function publish() {
    const title = name.trim()
    if (!result || invalid || stale || !title || pending || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setError('')
    setStatus('publishing')
    try {
      const { manifest, files } = result.bundle
      const ok = await onPublish({ name: title, manifest: { ...manifest, name: title }, files })
      if (ok && !controller.signal.aborted) setResult(undefined)
    } catch {
      if (!controller.signal.aborted) setError(labels.saveFailed)
    } finally {
      operation.current = null
      if (!controller.signal.aborted) setStatus(undefined)
    }
  }
  return (
    <div className="grid min-w-0 gap-5" ref={attach} data-testid="workbench-create">
      {mode === 'ai' ? (
        <div className="grid gap-3">
          <label className="grid gap-2 font-medium">
            {text.prompt}
            <Textarea
              rows={5}
              className="resize-y rounded-xl border border-border p-3 font-normal leading-6"
              data-testid="workbench-create-prompt"
              value={prompt}
              disabled={busy}
              placeholder={text.example}
              onChange={event => setPrompt(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap items-center justify-end gap-3">
            <span className="mr-auto text-xs text-text-secondary">
              {stale ? text.rework : text.hint}
            </span>
            <Button
              type="button"
              variant={result ? 'outline' : 'primary'}
              disabled={busy || promptTooLong || !prompt.trim()}
              data-testid="workbench-create-generate"
              onClick={() => void load(signal => client.generate(prompt.trim(), signal))}
            >
              {status === 'reading' ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
              {status === 'reading'
                ? text.generating
                : result
                  ? text.regenerate
                  : error
                    ? labels.retry
                    : text.generate}
            </Button>
          </div>
        </div>
      ) : (
        <BundlePicker text={text} disabled={busy} load={load} />
      )}
      {status === 'reading' && mode === 'import' && <p role="status">{text.reading}</p>}
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {locale.startsWith('zh')
            ? promptTooLong
              ? '需求描述过长，请精简后生成。'
              : '工作台名称过长，请缩短至 100 字节以内。'
            : promptTooLong
              ? 'Please shorten your request to 16 KiB or less.'
              : 'Please shorten the workbench name to 100 bytes or less.'}
        </p>
      )}
      {error && !invalid && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {result && (
        <BundleReview
          bundle={result.bundle}
          locale={locale}
          client={client}
          disabled={busy}
          name={name}
          setName={setName}
        />
      )}
      {result && (
        <div className="grid justify-items-end gap-4 border-t border-border pt-4">
          <p className="flex w-full items-start gap-2 text-sm leading-5 text-text-secondary">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" />
            {text.scope}
          </p>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !!stale || !!invalid || !name.trim()}
            data-testid="workbench-create-publish"
            onClick={() => void publish()}
          >
            {status === 'publishing' ? text.publishing : text.publish}
          </Button>
        </div>
      )}
    </div>
  )
}

function BundleReview({
  bundle,
  locale,
  client,
  disabled,
  name,
  setName,
}: Pick<Props, 'locale' | 'client'> & {
  bundle: ProjectBundle
  disabled: boolean
  name: string
  setName(name: string): void
}) {
  const { manifest, files } = bundle
  const Icon = appIcon(manifest.icon)
  const summary = manifest.summary || manifest.description
  return (
    <section className="grid min-w-0 gap-4 border-t border-border pt-5">
      <div className="flex min-w-0 items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted">
          <Icon className="size-5" />
        </span>
        <div className="min-w-0">
          <p className="break-words font-medium">
            {name.trim() || bundle.name}{' '}
            <span className="text-xs font-normal text-text-secondary">v{manifest.version}</span>
          </p>
          {typeof summary === 'string' && (
            <p className="mt-1 break-words text-sm text-text-secondary">{summary}</p>
          )}
        </div>
      </div>
      <label className="grid gap-2 font-medium">
        {copy(locale.startsWith('zh')).name}
        <TextField
          data-testid="workbench-create-name"
          value={name}
          disabled={disabled}
          className="w-full font-normal"
          onChange={event => setName(event.target.value)}
        />
      </label>
      <WorkbenchPreview
        labels={messages(locale)}
        manifest={manifest}
        prepare={() =>
          client.preview({ action: 'preview', manifest: { ...manifest, name: name.trim() }, files })
        }
      />
    </section>
  )
}
