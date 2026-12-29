import { WEWORK_DOWNLOAD_URL, weworkProjectScheme } from '../weworkLinks'
import { useState } from 'react'
import { Archive, ArrowLeft, Plus, RefreshCw, Sparkles, FolderUp, Store } from 'lucide-react'
import { useDialogRequests } from '../controls/useDialogRequests'
import { Button, buttonVariants } from '../markdown/Button'
import { CreateWorkbench } from './CreateWorkbench'
import { AddWorkbench } from './AddWorkbench'
import type { Installation, WorkbenchClient, WorkbenchParams } from './client'
import { InstallationForm, type Editor } from './InstallationForm'
import { Installed } from './Installed'
import { dialogLabels, messages } from './messages'
import { PageControls } from './PageControls'
import { useRegistry } from './registry'
import type { DiscoverConnectors } from './feeds/bindings'

interface SettingsProps {
  client: WorkbenchClient
  discoverConnectors?: DiscoverConnectors
  locale: string
  nativeViews?: { id: string; label: string }[]
  onNativeView?(id: string): void
  onOpen?(id: string): void
  onCreateWithAI?(): void
}

type Page = 'installed' | 'archived' | 'add' | Installation

export function ProjectWorkbenchSettings({
  client,
  discoverConnectors,
  locale,
  onOpen,
  onCreateWithAI,
  onNativeView,
  nativeViews,
}: SettingsProps) {
  const [page, setPage] = useState<Page>('installed')
  const [editor, setEditor] = useState<Editor>()
  const [mode, setMode] = useState<'ai' | 'import'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const registry = useRegistry(
    client,
    page === 'installed' || page === 'archived' ? page : 'manage',
    typeof page === 'object' ? page.id : undefined
  )
  const { state, failed, refresh, mutate } = registry
  const pending = registry.pending || busy
  const writing = registry.writing || busy
  const labels = messages(locale)
  const dialogs = useDialogRequests(dialogLabels(labels))
  const archived = page === 'archived'
  const title =
    page === 'installed'
      ? labels.label
      : archived
        ? labels.archived
        : page === 'add'
          ? labels.addWorkbench
          : labels.upgrade
  function show(next: Page) {
    setMode(undefined)
    setPage(next)
    setError(false)
    setEditor(undefined)
  }
  async function save(input: WorkbenchParams) {
    if (pending) return false
    if (input.action === 'purge') {
      if (
        !(await dialogs.confirm(labels.purgeWarning)) ||
        !(await dialogs.confirm(labels.purgeConfirm))
      )
        return false
      input = { ...input, confirm: true }
    }
    if (
      ['archive', 'disable', 'rollback'].includes(String(input.action)) &&
      !(await dialogs.confirm(labels.risk))
    )
      return false
    setError(false)
    try {
      if (editor?.created && onOpen) {
        setBusy(true)
        const id = await client.installCreated(input)
        show('installed')
        onOpen(id)
        return true
      }
      await mutate(input)
      if (editor) show('installed')
      return true
    } catch {
      setError(true)
      return false
    } finally {
      setBusy(false)
    }
  }
  const versions =
    typeof page === 'object'
      ? state?.catalog.filter(r => r.appId === page.release.appId && r.granted)
      : undefined
  return (
    <section
      className="h-full min-w-0 overflow-y-auto text-sm text-text-primary"
      data-testid="project-workbench-settings"
    >
      <div className="mx-auto grid w-full max-w-5xl gap-6 px-4 py-5 md:px-8 md:py-7">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              {(page !== 'installed' || editor) && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="-ml-2"
                  data-testid="workbench-close"
                  aria-label={labels.previous}
                  disabled={writing}
                  onClick={() => {
                    if (editor?.created) void refresh()
                    show(editor || mode ? page : 'installed')
                  }}
                >
                  <ArrowLeft />
                </Button>
              )}
              <h2 className="text-lg font-semibold">
                {editor
                  ? editor.installation
                    ? editor.release.id === editor.installation.release.id
                      ? labels.configure
                      : labels.upgrade
                    : labels.addWorkbench
                  : mode === 'ai'
                    ? labels.aiCreate
                    : mode === 'import'
                      ? labels.importApp
                      : title}
              </h2>
            </div>
            {page === 'installed' && !editor && (
              <p className="mt-1.5 text-sm leading-5 text-text-secondary">{labels.intro}</p>
            )}
          </div>
          {!editor && !mode && (
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                aria-label={labels.refresh}
                data-testid="workbench-refresh"
                disabled={pending}
                onClick={() => void refresh()}
              >
                <RefreshCw />
              </Button>
              {state?.canManage && page === 'installed' && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    data-testid="workbench-toggle-archived"
                    onClick={() => show('archived')}
                  >
                    <Archive aria-hidden />
                    {labels.archived}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="workbench-add"
                    disabled={pending}
                    onClick={() => show('add')}
                  >
                    <Plus />
                    {labels.addWorkbench}
                  </Button>
                </>
              )}
            </div>
          )}
        </header>
        {editor?.created && (
          <p className="text-text-secondary" role="status">
            {labels.publishedHere}
          </p>
        )}
        {page === 'add' && !editor && !mode && (
          <div className="grid gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              {(['ai', 'import'] as const).map(kind => {
                const Icon = kind === 'ai' ? Sparkles : FolderUp
                return (
                  <Button
                    key={kind}
                    data-testid={'workbench-add-' + kind}
                    variant="outline"
                    className="h-14 justify-start gap-3 px-4"
                    onClick={() => {
                      setError(false)
                      if (kind === 'ai' && onCreateWithAI) onCreateWithAI()
                      else setMode(kind)
                    }}
                  >
                    <Icon />
                    {kind === 'ai' ? labels.aiCreate : labels.importApp}
                  </Button>
                )
              })}
            </div>
            <h3 className="mt-2 flex items-center gap-2 font-medium">
              <Store className="size-4 text-text-secondary" />
              {labels.selectMarket}
            </h3>
          </div>
        )}
        {mode === 'ai' && (
          <div className="grid gap-4">
            <p className="text-text-secondary">{labels.aiHint}</p>
            <div className="flex flex-wrap items-center gap-3">
              <a
                data-testid="workbench-open-wework"
                className={buttonVariants({ variant: 'primary' })}
                href={weworkProjectScheme(client.projectId)}
              >
                {labels.openWework}
              </a>
              <a
                data-testid="workbench-download-wework"
                className={buttonVariants({ variant: 'link' })}
                href={WEWORK_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
              >
                {labels.downloadWework}
              </a>
            </div>
          </div>
        )}
        {mode === 'import' && (
          <CreateWorkbench
            locale={locale}
            client={client}
            pending={busy}
            onPublish={async bundle => {
              setBusy(true)
              setError(false)
              try {
                const release = await client.create(bundle)
                setMode(undefined)
                setEditor({ release, created: true })
                return true
              } catch {
                setError(true)
                return false
              } finally {
                setBusy(false)
              }
            }}
          />
        )}
        {((!mode && failed) || error) && (
          <div className="flex items-center gap-3 text-destructive" role="alert">
            {error ? (mode ? labels.publishFailed : labels.saveFailed) : labels.readFailed}
            {!mode && failed && (
              <Button
                variant="outline"
                size="sm"
                data-testid="workbench-settings-retry"
                onClick={() => void refresh()}
              >
                {labels.retry}
              </Button>
            )}
          </div>
        )}
        {!mode && pending && !state && (
          <p role="status" className="text-text-secondary">
            {labels.loading}
          </p>
        )}
        {!mode && state && !state.canManage && <p>{labels.denied}</p>}
        {!mode && (state?.canManage || editor?.created) && (
          <fieldset disabled={pending} className="grid min-w-0 gap-4">
            {editor ? (
              <InstallationForm
                prepare={client.preview}
                discoverConnectors={discoverConnectors}
                labels={labels}
                editor={editor}
                onSubmit={input => void save(input)}
                onCancel={() => {
                  if (editor?.created) void refresh()
                  show(page)
                }}
              />
            ) : !state ? null : page === 'add' ? (
              <AddWorkbench
                registry={registry}
                labels={labels}
                locale={locale}
                onSelect={release => setEditor({ release })}
              />
            ) : typeof page === 'object' ? (
              <>
                <h3 className="font-medium">{page.name}</h3>
                {!versions?.length && <p className="text-text-secondary">{labels.noApps}</p>}
                {versions?.map(release => {
                  const incompatible =
                    (release.manifest.dataSchemaVersion ?? 1) !==
                    (page.release.manifest.dataSchemaVersion ?? 1)
                  return (
                    <Button
                      key={release.id}
                      variant="outline"
                      className="justify-between"
                      disabled={incompatible || release.id === page.release.id}
                      data-testid={'workbench-upgrade-' + page.id + '-option-' + release.id}
                      onClick={() => setEditor({ release, installation: page })}
                    >
                      {release.version}
                      {incompatible && labels.incompatible}
                    </Button>
                  )
                })}
                <PageControls registry={registry} list="catalog" labels={labels} />
              </>
            ) : (
              <>
                <Installed
                  {...{
                    registry,
                    state,
                    labels,
                    edit: setEditor,
                    onOpen,
                    onNativeView,
                    save,
                    locale,
                    nativeViews,
                    archived,
                    onVersions: show,
                  }}
                />
                <PageControls registry={registry} list="installations" labels={labels} />
              </>
            )}
          </fieldset>
        )}
      </div>
      {dialogs.dialogs}
    </section>
  )
}
