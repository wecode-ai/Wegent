import { useCallback, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { TextField } from '../controls/TextField'
import { Button } from '../markdown/Button'
import { WorkbenchPreview } from './WorkbenchPreview'
import type { ProjectBundle } from './bundle'
import { BundlePicker, type BundleReader } from './BundlePicker'
import type { WorkbenchClient } from './client'
import { appIcon } from './icons'
import { messages } from './messages'

interface Props {
  client: WorkbenchClient
  locale: string
  onPublish(bundle: ProjectBundle): Promise<boolean>
  pending: boolean
}

function copy(zh: boolean) {
  return zh
    ? {
        name: '工作台名称',
        scope: '本次授权仅面向当前项目。发布后还需确认权限并安装，启用后项目成员即可使用。',
        publish: '发布并授权本项目',
        publishing: '正在发布…',
      }
    : {
        name: 'Workbench name',
        scope:
          'This grant applies only to this project. Review permissions and install after publishing. Project members can use the workbench once enabled.',
        publish: 'Publish and authorize this project',
        publishing: 'Publishing…',
      }
}

export function CreateWorkbench(props: Props) {
  return <Draft key={props.client.projectId} {...props} />
}

function Draft({ client, locale, onPublish, pending }: Props) {
  const labels = messages(locale)
  const text = copy(locale.startsWith('zh'))
  const [result, setResult] = useState<ProjectBundle>()
  const [name, setName] = useState('')
  const [status, setStatus] = useState<'reading' | 'publishing'>()
  const [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (node) return () => operation.current?.abort()
  }, [])
  const busy = pending || !!status
  const invalid = result && new TextEncoder().encode(name.trim()).length > 100
  async function load(read: BundleReader) {
    if (pending || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setStatus('reading')
    setError('')
    setResult(undefined)
    try {
      const bundle = await read(controller.signal)
      if (controller.signal.aborted) return
      setResult(bundle)
      setName(bundle.name)
    } catch {
      if (!controller.signal.aborted) setError(labels.invalid)
    } finally {
      operation.current = null
      if (!controller.signal.aborted) setStatus(undefined)
    }
  }
  async function publish() {
    const title = name.trim()
    if (!result || invalid || !title || pending || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setError('')
    setStatus('publishing')
    try {
      const { manifest, files } = result
      const ok = await onPublish({
        name: title,
        manifest: { ...manifest, name: title },
        files,
      })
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
      <BundlePicker labels={labels} disabled={busy} load={load} />
      {status === 'reading' && <p role="status">{labels.reading}</p>}
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {locale.startsWith('zh')
            ? '工作台名称过长，请缩短至 100 字节以内。'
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
          bundle={result}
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
            disabled={busy || !!invalid || !name.trim()}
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
        prepare={signal =>
          client.preview(
            {
              action: 'preview',
              manifest: { ...manifest, name: name.trim() },
              files,
            },
            signal,
          )
        }
      />
    </section>
  )
}
