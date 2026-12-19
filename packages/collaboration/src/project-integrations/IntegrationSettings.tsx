import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, Cloud, FileUp, Globe, Monitor, RefreshCw, Sparkles, Unplug } from 'lucide-react'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import {
  requireValue,
  type Target,
  type Binding,
  type Installed,
  type Definition,
  type IntegrationDevice,
  type IntegrationError,
} from './contract'
import { parseDefinition, requireCloudSources } from './definition'
import { deviceList, failure, job } from './controller'
import { availableWorkbenches } from './workbench'
import { ProgramStudio } from './ProgramStudio'
import { portableDraft, starter, retainedBinding, type EditorState } from './authoring'
import { errorLabel } from './messages'
import { Installer, type Draft } from './Installer'
import { WebAuthor } from './WebAuthor'
import { InstalledProgram } from './InstalledProgram'
import './integration-settings.css'

interface Props extends Omit<Target, 'device'> {
  load: () => Promise<IntegrationDevice>
  locale: string
  openIssue: (id: string) => void
}

export default function IntegrationSettings({
  load,
  api,
  project,
  changed,
  locale,
  openIssue,
}: Props) {
  const zh = locale !== 'en'
  const [list] = useState(() => deviceList(load))
  const {
    device,
    bindings,
    focusedId,
    page = 0,
    more,
    paging,
    error: loadError,
    destinations,
    discovering,
    switching,
    issue,
  } = useSyncExternalStore(list.subscribe, list.snapshot)
  const [draft, setDraft] = useState<Draft>()
  const [editor, setEditor] = useState<EditorState>()
  const [web, setWeb] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<IntegrationError>()
  const file = useRef<HTMLInputElement>(null)
  const installed = useMemo(
    () => new Map(bindings?.map(binding => [binding.definition.id, binding])),
    [bindings]
  )
  const deviceOptions = useMemo(
    () => [
      {
        value: 'here',
        label: zh ? '本机 Wework' : 'This Wework instance',
        testId: 'integration-device-local',
      },
      ...(destinations ?? []).map(entry => ({
        value: entry.id,
        label: entry.label + (entry.offline ? (zh ? ' · 离线' : ' · Offline') : ''),
        disabled: entry.offline,
        testId: 'integration-device-' + entry.id,
      })),
    ],
    [destinations, zh]
  )
  if (loadError)
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>{errorLabel(loadError, zh)}</p>
        <Button
          variant="outline"
          size="sm"
          data-testid="integration-reload"
          onClick={() => void list.refresh()}
        >
          {zh ? '重新加载' : 'Reload'}
        </Button>
      </div>
    )
  if (!device || !bindings)
    return (
      <p role="status" className="text-sm text-text-secondary">
        {zh ? '正在读取本机接入程序…' : 'Loading programs on this device…'}
      </p>
    )
  const target = { device, project, api, changed }
  const overview = !draft && !editor && !web
  const DeviceIcon = device.remote ? Cloud : Monitor
  const canBrowse = !device.remote && (device.openPage || device.author)
  async function selectDevice(id: string) {
    if (busy || switching || id === (target.device.deviceId ?? 'here')) return
    setError(undefined)
    const selected = await list.select(id, editor?.binding.definition.id)
    if (selected && editor) setEditor(portableDraft(editor))
  }
  async function edit(program?: Installed, state?: EditorState) {
    if (editor && state) {
      setEditor(state)
      setDraft(undefined)
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const binding =
        state?.binding ??
        (program ? await target.device.get(program, target.device.account) : starter(zh))
      target.device.account.throwIfAborted()
      setEditor(state ?? { binding })
      setDraft(undefined)
      setWeb(false)
    } catch (error) {
      setError(failure(error))
    } finally {
      setBusy(false)
    }
  }
  async function review(def: Definition, previous?: Binding, signal = target.device.account) {
    signal.throwIfAborted()
    if (target.device.remote) requireCloudSources(def)
    // A draft can change its ID after switching. Never infer a new installation
    // from the absence of a different program's header.
    const [old, models, installations] = await Promise.all([
      installed.get(def.id) ??
        target.device.list(signal, { programIds: [def.id] }).then(result => result.items[0]),
      def.model ? target.device.models() : [],
      def.collections?.length ? availableWorkbenches(target, signal) : { items: [] },
    ])
    signal.throwIfAborted()
    setDraft({
      binding: retainedBinding(previous, def, old?.revision ?? 0),
      models,
      installations,
    })
  }
  async function open(input: File) {
    setBusy(true)
    setError(undefined)
    try {
      requireValue(input.size <= 2 * 1024 * 1024)
      await review(parseDefinition(await input.text()))
    } catch (error) {
      setError(failure(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      className="integration-settings mx-auto w-full min-w-0 max-w-5xl space-y-6 px-4 py-5 text-sm text-text-primary md:px-8 md:py-7"
      data-testid="integration-settings"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{zh ? '系统接入' : 'System integrations'}</h2>
        {overview && (
          <div className="flex flex-wrap items-center gap-1.5">
            {canBrowse && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="integration-web"
                disabled={busy || switching}
                onClick={() => setWeb(true)}
              >
                <Globe />
                {zh ? '从网页起步' : 'Start with a webpage'}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              data-testid="integration-import"
              disabled={busy || switching}
              onClick={() => file.current?.click()}
            >
              <FileUp />
              {zh ? '导入程序' : 'Import program'}
            </Button>
            <Button
              size="sm"
              data-testid="integration-author"
              disabled={busy || switching}
              onClick={() => void edit()}
            >
              <Sparkles />
              {zh ? '让 AI 编写' : 'Develop with AI'}
            </Button>
          </div>
        )}
      </header>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-muted/60 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <DeviceIcon className="size-5 shrink-0 text-text-secondary" aria-hidden />
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium">{zh ? '运行设备' : 'Execution device'}</p>
              <p className="text-xs leading-5 text-text-secondary">
                {device.remote
                  ? zh
                    ? '关掉电脑后，云设备仍会同步。需要网页登录时请选择本机。'
                    : 'Sync continues when this computer is off. For signed-in web pages, choose this computer.'
                  : zh
                    ? '离开项目后继续同步，退出 Wework 后暂停。'
                    : 'Sync continues after you leave this project and pauses when you quit Wework.'}
              </p>
            </div>
          </div>
          {device.destinations ? (
            <div className="flex max-w-full items-center gap-1">
              <SelectField
                testId="integration-device"
                accessibleLabel={zh ? '运行设备' : 'Execution device'}
                density="compact"
                className="w-60 max-w-full flex-1"
                value={device.deviceId ?? 'here'}
                disabled={!!switching || !!draft || web || busy}
                onChange={id => void selectDevice(id)}
                options={deviceOptions}
              />
              <Button
                size="icon"
                variant="ghost"
                showTooltip
                aria-label={
                  discovering || switching
                    ? zh
                      ? '连接中…'
                      : 'Connecting…'
                    : zh
                      ? '刷新设备'
                      : 'Refresh devices'
                }
                disabled={!!discovering || !!switching || !!draft || web || busy}
                data-testid="integration-refresh-devices"
                onClick={() => void list.discover()}
              >
                <RefreshCw className={discovering || switching ? 'motion-safe:animate-spin' : ''} />
              </Button>
            </div>
          ) : (
            <span className="text-sm">{zh ? '本机 Wework' : 'This Wework instance'}</span>
          )}
        </div>
        {editor && !draft && (
          <p className="text-xs text-text-secondary" data-testid="integration-draft-device-note">
            {zh
              ? '切换设备会保留草稿。请在新设备重新授权、选择运行模型和工作台并试跑。原设备的进度和持续同步不受影响。'
              : 'Switching keeps the draft. Review access, select any runtime model and workbench, and preview on the new device. Existing progress and schedules stay on the original device.'}
          </p>
        )}
        {issue && (
          <p role="alert" className="text-sm text-destructive">
            {errorLabel(issue, zh)}
          </p>
        )}
      </div>
      <input
        ref={file}
        hidden
        type="file"
        accept=".json,application/json"
        data-testid="integration-file"
        onChange={event => {
          const input = event.target.files?.[0]
          event.target.value = ''
          if (input) void open(input)
        }}
      />
      {web && !draft && (
        <Button
          data-testid="integration-web"
          variant="ghost"
          className="-ml-2"
          size="sm"
          aria-expanded
          disabled={busy}
          onClick={() => setWeb(false)}
        >
          <ArrowLeft />
          {zh ? '返回接入列表' : 'Back to integrations'}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
      {editor && (
        <fieldset className="min-w-0" hidden={!!draft} disabled={!!switching}>
          <ProgramStudio
            device={device}
            busy={busy}
            setBusy={setBusy}
            editor={editor}
            zh={zh}
            review={review}
            close={() => {
              setEditor(undefined)
              void list.reconcile()
            }}
          />
        </fieldset>
      )}
      {web && (
        <div hidden={!!draft}>
          <WebAuthor device={device} zh={zh} review={review} />
        </div>
      )}
      {draft && (
        <Installer
          draft={draft}
          target={target}
          zh={zh}
          edit={state => void edit(undefined, state)}
          cancel={() => {
            setDraft(undefined)
            if (!editor) void list.reconcile()
          }}
          saved={binding => {
            if (draft.binding.revision) job(device, draft.binding).disconnect()
            const others = bindings.filter(item => item.definition.id !== binding.definition.id)
            list.replace([binding, ...others])
            setDraft(undefined)
            setEditor(undefined)
            setWeb(false)
          }}
        />
      )}
      {overview &&
        focusedId &&
        (issue ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="integration-reload-programs"
            onClick={() => void list.reconcile()}
          >
            {zh ? '重新读取程序列表' : 'Reload programs'}
          </Button>
        ) : (
          <p role="status" className="text-sm text-text-secondary">
            {zh ? '正在读取其他程序…' : 'Loading other programs…'}
          </p>
        ))}
      {overview && !focusedId && !bindings.length && !switching && !paging && !page && !more && (
        <div className="mx-auto flex max-w-md flex-col items-center gap-2 py-12 text-center">
          <Unplug className="mb-1 size-6 text-text-secondary" aria-hidden />
          <h3 className="text-base font-medium">
            {zh ? '这台设备还没有接入程序' : 'No integrations on this device'}
          </h3>
          <p className="text-sm leading-6 text-text-secondary">
            {zh
              ? '让 AI 根据你的需求编写采集程序，或导入已有程序。试跑确认后，结果就能同步到项目。'
              : 'Describe what you need to AI or import a program. Preview its results before syncing them to the project.'}
          </p>
        </div>
      )}
      {overview && switching && (
        <p role="status" className="text-sm text-text-secondary">
          {zh ? '正在连接设备…' : 'Connecting to device…'}
        </p>
      )}
      {overview && !switching && (bindings.length > 0 || !!page || more) && (
        <section>
          <div className="integration-columns border-b border-border pb-2 text-xs text-text-secondary">
            <h3 className="flex items-baseline gap-2 text-sm font-medium text-text-primary">
              {zh ? '接入程序' : 'Programs'}
              {!focusedId && !page && !more && (
                <span className="font-normal tabular-nums text-text-secondary">
                  {bindings.length}
                </span>
              )}
              {!focusedId && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6 self-center text-text-secondary"
                  data-testid="integration-first-page"
                  disabled={paging}
                  aria-label={zh ? '刷新程序列表' : 'Refresh programs'}
                  title={zh ? '刷新程序列表' : 'Refresh programs'}
                  onClick={() => void list.readPage()}
                >
                  <RefreshCw
                    className={paging ? 'size-3.5 animate-spin' : 'size-3.5'}
                    aria-hidden
                  />
                </Button>
              )}
            </h3>
            <span className="integration-column-heading">{zh ? '最近运行' : 'Last run'}</span>
            <span className="integration-column-heading justify-self-end">
              {zh ? '同步与管理' : 'Sync and manage'}
            </span>
          </div>
          <div className="divide-y divide-border/70">
            {bindings.map(binding => (
              <InstalledProgram
                key={device.scope + ':' + binding.definition.id + ':' + binding.revision}
                target={target}
                binding={binding}
                zh={zh}
                openIssue={openIssue}
                edit={() => void edit(binding)}
                removed={() => {
                  list.replace(
                    bindings.filter(item => item.definition.id !== binding.definition.id)
                  )
                }}
              />
            ))}
          </div>
          {(!!page || more) && (
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3 text-xs text-text-secondary">
              <Button
                variant="outline"
                size="sm"
                data-testid="integration-previous-page"
                disabled={paging || !page}
                onClick={() => void list.readPage(page - 1)}
              >
                {zh ? '上一页' : 'Previous'}
              </Button>
              <span>{zh ? '第 ' + (page + 1) + ' 页' : 'Page ' + (page + 1)}</span>
              <Button
                variant="outline"
                size="sm"
                data-testid="integration-next-page"
                disabled={paging || !more}
                onClick={() => void list.readPage(page + 1)}
              >
                {zh ? '下一页' : 'Next'}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
