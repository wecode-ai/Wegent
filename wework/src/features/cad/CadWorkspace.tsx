import { ExperienceErrorBoundary } from '@/components/common/ExperienceErrorBoundary'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkspaceFileApi, WorkspaceTextFileResponse } from '@/types/workspace-files'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Box, RefreshCw } from 'lucide-react'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { CadDocument, CadRequestStatus } from './cadDelivery'
import { cadHistory, retained, versionNumbers } from './cadHistory'
import CadPreview from './CadPreview'
import plate from '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/3d-modeling/plate.cad.json?raw'

interface Props {
  owner?: string
  document?: CadDocument
  request?: CadRequestStatus
  api: WorkspaceFileApi
  append?: (request: string) => void
}

export default function CadWorkspace(props: Props) {
  const { t } = useTranslation('common')
  const [sample, setSample] = useState(false)
  // A newly opened tab must not read the previous design while awaiting its replacement.
  const [waitingOnMount, setWaitingOnMount] = useState(props.request === 'generating')
  if (waitingOnMount && props.request !== 'generating') setWaitingOnMount(false)
  const [selection, setSelection] = useState<{ file: File; generation?: number }>()
  const imported =
    selection?.generation === props.document?.generation ? selection?.file : undefined
  if (selection && !imported) setSelection(undefined)
  const [failed, setFailed] = useState(false)
  const choose = (file?: File) => {
    if (!file) return
    if (!/\.(ste?p|stl|obj|3mf)$/i.test(file.name)) {
      setFailed(true)
      return
    }
    setFailed(false)
    setSelection({ file, generation: props.document?.generation })
  }
  return (
    <ExperienceErrorBoundary
      fallback={
        <p role="alert" className="p-3">
          {t('cad.engine')}
        </p>
      }
    >
      <section
        data-testid="cad-panel"
        className="flex min-w-0 flex-1 flex-col"
        onDragOver={event => {
          event.preventDefault()
          event.stopPropagation()
        }}
        onDrop={event => {
          event.preventDefault()
          event.stopPropagation()
          choose(event.dataTransfer.files[0])
        }}
      >
        <div className="flex min-w-0 items-center gap-2 px-3 pt-2 text-xs text-text-secondary">
          <label className="relative cursor-pointer rounded-md px-2 py-1 hover:bg-muted focus-within:ring-2 focus-within:ring-focus">
            {t('cad.import')}
            <input
              type="file"
              data-testid="cad-import"
              accept=".step,.stp,.stl,.3mf,.obj"
              className="absolute inset-0 w-full cursor-pointer opacity-0"
              onChange={e => {
                choose(e.target.files?.[0])
                e.target.value = ''
              }}
            />
          </label>
          <span className="flex-1 truncate">{imported?.name ?? t('cad.drop')}</span>
          {imported && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="cad-close-import"
              onClick={() => setSelection(undefined)}
            >
              {t('cad.back')}
            </Button>
          )}
        </div>
        {failed && (
          <p role="alert" className="p-3 text-sm text-destructive">
            {t('cad.importError')}
          </p>
        )}
        {props.request && (
          <p
            data-testid="cad-request-status"
            role="status"
            className="px-3 py-2 text-sm text-text-secondary"
          >
            {t('cad.' + props.request)}
          </p>
        )}
        {imported ? (
          <CadPreview
            key={imported.name + imported.lastModified + imported.size}
            name={imported.name}
            content=""
            source={imported}
          />
        ) : waitingOnMount ? null : props.document ? (
          <SavedModel {...props} document={props.document} />
        ) : sample ? (
          <ScratchModel append={props.append} close={() => setSample(false)} />
        ) : props.request === 'generating' ? null : (
          <div
            data-testid="cad-start"
            className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <Box className="size-8 text-text-secondary" aria-hidden />
            <h2 className="font-semibold">{t('cad.title')}</h2>
            <p className="max-w-sm text-sm text-text-secondary">{t('cad.start')}</p>
            {props.append && (
              <Button data-testid="cad-create" onClick={() => props.append?.(t('cad.prompt'))}>
                {t('cad.create')}
              </Button>
            )}
            <Button data-testid="cad-sample" variant="outline" onClick={() => setSample(true)}>
              {t('cad.sample')}
            </Button>
          </div>
        )}
      </section>
    </ExperienceErrorBoundary>
  )
}

function ScratchModel({ append, close }: Pick<Props, 'append'> & { close: () => void }) {
  const { t } = useTranslation('common')
  const [versions, setVersions] = useState([plate])
  const [latest, setLatest] = useState(1)
  const [current, select] = useState(1)
  const [session, reset] = useState(1)
  const content = versions[versions.length - 1 - (latest - current)]
  return (
    <div className="flex flex-1 min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
        <Button size="sm" variant="ghost" data-testid="cad-home" onClick={close}>
          {t('cad.title')}
        </Button>
        <span>{t('cad.scratch')}</span>
        <VersionMenu
          latest={latest}
          current={current}
          choose={n => {
            select(n)
            reset(key => key + 1)
          }}
        />
      </div>
      <CadPreview
        key={session}
        content={content}
        name="plate.cad.json"
        onChange={next => {
          setVersions([...versions.slice(1 - retained), next])
          select(latest + 1)
          setLatest(latest + 1)
        }}
        append={append ? request => append(t('cad.fromSample', { content, request })) : undefined}
        scratch
      />
    </div>
  )
}

function VersionMenu({
  latest,
  current,
  choose,
  disabled,
}: {
  latest: number
  current: number
  choose: (n: number) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <select
      data-testid="cad-versions"
      className="rounded-md bg-muted px-2 py-1 text-sm"
      aria-label={t('cad.versions')}
      disabled={disabled}
      value={current}
      onChange={e => choose(Number(e.target.value))}
    >
      {versionNumbers(latest).map(n => (
        <option key={n} value={n}>
          v{n}
        </option>
      ))}
    </select>
  )
}

function SavedModel({ document, api, owner, append }: Props & { document: CadDocument }) {
  const { t } = useTranslation('common')
  const {
    target: { deviceId, path: root, workspaceSource },
    path,
    generation,
  } = document
  const key = JSON.stringify([owner, deviceId, workspaceSource, root, path])
  const [editing, setEditing] = useState<number>()
  const [history, setHistory] = useState(0)
  const [preview, setPreview] = useState<{ number: number; content: string }>()
  const [validated, setValidated] = useState<number>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'saveError' | 'versionError'>()
  const read = api.readWorkspaceTextFile
  const resource = useMemo(() => {
    const record = (file: WorkspaceTextFileResponse) => {
      if (!file.editable || !owner) return
      void cadHistory(key, file.content).then(
        v => setHistory(v.number),
        () => setError('versionError')
      )
    }
    let nextEditor = 0
    const data = createAsyncResource<WorkspaceTextFileResponse & { editorKey: number }>(
      key,
      async () => {
        const file = await read(deviceId, path, root)
        if (file.truncated) throw Error('truncated')
        return { ...file, editorKey: ++nextEditor }
      },
      { success: record }
    )
    return { ...data, record }
  }, [key, deviceId, path, root, read, owner])
  const requested = editing ?? generation
  const conflict = requested !== generation
  const subscribe = useCallback(
    (notify: () => void) => resource.subscribe(notify, requested),
    [resource, requested]
  )
  const { data: file, status } = useSyncExternalStore(subscribe, resource.getSnapshot)
  const writable = file?.editable && api.writeWorkspaceTextFile
  const pending = saving || status === 'loading'
  async function save(content: string) {
    if (!file || !writable || saving || conflict || status !== 'ready') return
    setSaving(true)
    setError(undefined)
    try {
      const next = await writable(deviceId, path, content, file.revision)
      resource.record(next)
      if (resource.getSnapshot().data === file && resource.getSnapshot().status === 'ready')
        resource.update(() => ({ ...next, editorKey: file.editorKey }))
      else void resource.reload()
      setPreview(undefined)
    } catch {
      setError('saveError')
    } finally {
      setSaving(false)
    }
  }
  async function choose(n: number) {
    if (n === history) {
      setPreview(undefined)
      return
    }
    setSaving(true)
    try {
      setValidated(undefined)
      setPreview(await cadHistory(key, undefined, n))
    } catch {
      setError('versionError')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div data-testid="cad-workspace" className="flex min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-sm">
        <span className="min-w-0 flex-1 truncate font-medium" title={path}>
          {file?.name.replace(/\.cad\.json$/i, '')}
        </span>
        {history > 0 && (
          <VersionMenu
            latest={history}
            current={preview?.number ?? history}
            choose={choose}
            disabled={pending || editing !== undefined}
          />
        )}
        {preview && writable && (
          <Button
            size="sm"
            data-testid="cad-restore"
            disabled={pending || validated !== preview.number || status !== 'ready'}
            onClick={() => void save(preview.content)}
          >
            {t('cad.restore')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          data-testid="cad-reload"
          aria-label={t('cad.reload')}
          disabled={pending || editing !== undefined}
          onClick={() => {
            setError(undefined)
            setPreview(undefined)
            void resource.reload()
          }}
        >
          <RefreshCw />
        </Button>
      </div>
      {conflict && (
        <p role="alert" className="px-3 text-sm text-destructive">
          {t('cad.conflict')}
        </p>
      )}
      {pending && (
        <p role="status" className="px-3 py-1 text-sm">
          {t('cad.processing')}
        </p>
      )}
      {(error || status === 'error') && (
        <p role="alert" className="p-3 text-sm text-destructive">
          {t('cad.' + (error ?? 'loadError'))}
        </p>
      )}
      {file && (
        <CadPreview
          key={preview ? 'v' + preview.number : file.editorKey}
          name={file.name}
          content={preview?.content ?? file.content}
          append={
            !preview && append ? request => append(t('cad.revise', { path, request })) : undefined
          }
          onValidated={preview ? () => setValidated(preview.number) : undefined}
          onDraft={dirty => setEditing(dirty ? generation : undefined)}
          locked={conflict || pending || error === 'saveError' || status === 'error'}
          onChange={!preview && writable ? save : undefined}
        />
      )}
    </div>
  )
}
