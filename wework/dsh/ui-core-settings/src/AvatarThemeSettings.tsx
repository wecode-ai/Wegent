import {
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
} from 'react'
import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import {
  AgentFace,
  type SpriteClip,
  type SpriteOptions,
  type SubagentAvatarStyle,
  isSubagentAvatarStyle,
  AvatarThemeFrame,
  defaultSubagentAvatarStyle,
  isImportedAvatarStyle,
  subagentAvatars,
  subagentAvatarStyles,
} from '@wegent/collaboration/conversation/avatars'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import {
  ChevronDown,
  FileArchive,
  FolderOpen,
  ImageDown,
  Film,
  MoreHorizontal,
  RefreshCw,
  FileOutput,
  Trash2,
} from 'lucide-react'
import { DesktopHostError, invokeDesktopHost } from '@/api/dsh/desktopHost'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SettingsRow, SettingsSegmentedControl } from '@/components/settings/settings-ui'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { avatarThemeChanges, AvatarThemeStatus } from '@/features/appearance/context'
import { useAppearance } from '@/features/appearance/useAppearance'
import type { AppearanceConfig } from '@/features/appearance/types'
import { useTranslation } from '@/hooks/useTranslation'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { isElectronRuntime } from '@/lib/runtime-environment'

type Draft = SpriteOptions & {
  name: string
  image: string
  previewImage?: string
  clips?: SpriteClip[]
  overwrite: boolean
}
type Style = AppearanceConfig['subagentAvatar']

const EMPTY_NAMES: string[] = []

function needsRestart(error: unknown) {
  return (
    error instanceof DesktopHostError &&
    (error.code === 'unknown_capability' || error.code === 'capability_unavailable')
  )
}

function themeTools() {
  return import('@wegent/collaboration/conversation/avatar-theme-package')
}

function Preview({ image, previewImage, clips, monochrome }: Draft) {
  const sheet = 'data:image/png;base64,' + (previewImage ?? image)
  return (
    <span className="my-3 flex flex-wrap items-center gap-3" data-testid="avatar-theme-preview">
      <span className="size-9">
        <AvatarThemeFrame
          sheet={sheet}
          clips={clips}
          monochrome={monochrome}
          preview
          state="working"
          isLeader
        />
      </span>
      {(['idle', 'working', 'done', 'interrupted', 'failed'] as const).map(state => (
        <span className="size-7" key={state}>
          <AvatarThemeFrame
            sheet={sheet}
            clips={clips}
            monochrome={monochrome}
            preview
            state={state}
            isLeader={false}
          />
        </span>
      ))}
    </span>
  )
}

export function AvatarThemeSettings() {
  const { t } = useTranslation('common')
  const { appearance, setAppearance } = useAppearance()
  const current = appearance.subagentAvatar
  const active = useContext(AvatarThemeStatus)
  const custom = isImportedAvatarStyle(current) ? current.slice(7) : ''
  const desktop = isElectronRuntime()
  const catalogue = useMemo(
    () =>
      createAsyncResource('avatar-themes', async () =>
        desktop ? invokeDesktopHost<string[]>('avatarThemes.list') : []
      ),
    [desktop]
  )
  useDOMEvent<MessageEvent<unknown>>(desktop ? avatarThemeChanges : null, 'message', event => {
    if (isImportedAvatarStyle(event.data)) void catalogue.reload()
  })
  const list = useSyncExternalStore(
    catalogue.subscribe,
    catalogue.getSnapshot,
    getIdleResourceSnapshot
  )
  const names = list.data ?? EMPTY_NAMES
  const installed = useMemo(() => new Set(names), [names])
  const restart = needsRestart(list.error)
  const zip = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<Draft>()
  const [remove, setRemove] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const label = t('workbench.appearance_subagent_avatar')
  const change = (subagentAvatar: Style) => {
    setNotice('')
    setError('')
    setAppearance({ subagentAvatar })
  }
  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (cause) {
      setError(t(needsRestart(cause) ? 'workbench.avatar_theme_restart' : 'workbench.' + failure))
    } finally {
      setBusy(false)
    }
  }
  const read = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    if (!files.length) return
    void run(async () => {
      const theme = await (await themeTools()).prepareAvatarTheme(files)
      setDraft({ ...theme, overwrite: installed.has(theme.name) })
    }, 'avatar_theme_invalid')
  }
  const download = (kind: 'static' | 'cat' | SubagentAvatarStyle) =>
    run(async () => {
      const tools = await themeTools()
      const bytes = await (kind === 'static'
        ? tools.avatarThemeTemplate()
        : tools.animatedAvatarThemeTemplate(kind))
      await saveBlobToDownloads(
        new Blob([new Uint8Array(bytes)], { type: 'application/zip' }),
        kind === 'static' ? 'avatar-theme.zip' : 'avatar-' + kind + '.zip'
      )
    }, 'avatar_theme_template_error')
  const save = async () => {
    if (!draft) return
    const { name, image, clips, monochrome, overwrite } = draft
    const saved = await invokeDesktopHost<boolean>('avatarThemes.save', {
      name,
      image,
      clips,
      monochrome,
      overwrite,
    })
    if (!saved) {
      setDraft({ ...draft, overwrite: true })
      return
    }
    avatarThemeChanges?.postMessage('custom:' + draft.name)
    setDraft(undefined)
    await Promise.all([catalogue.reload(), custom === draft.name && active.reload?.()])
    setNotice(t('workbench.avatar_theme_imported', { name: draft.name }))
  }
  const uninstall = async () => {
    await invokeDesktopHost('avatarThemes.remove', { name: remove })
    avatarThemeChanges?.postMessage('custom:' + remove)
    if (custom === remove) change(defaultSubagentAvatarStyle)
    setRemove('')
    await catalogue.reload()
  }
  const builtins = useMemo(
    () =>
      subagentAvatarStyles.map(style => {
        const Avatar = subagentAvatars[style]
        return {
          value: style,
          label: t(`workbench.appearance_subagent_avatar_${style}`),
          icon: (
            <span className="inline-flex size-5 shrink-0">
              <Avatar state="idle" isLeader assignmentIndex={0} />
            </span>
          ),
          testId: `appearance-subagent-avatar-${style}`,
        }
      }),
    [t]
  )
  const options = useMemo(
    () => [
      ...builtins,
      ...names.map(name => ({
        value: `custom:${name}` as const,
        label: name,
        testId: 'appearance-subagent-avatar-custom-' + name,
      })),
    ],
    [builtins, names]
  )
  const failure =
    error ||
    (list.status === 'error'
      ? t(restart ? 'workbench.avatar_theme_restart' : 'workbench.avatar_theme_list_error')
      : active.failed
        ? t('workbench.avatar_theme_missing')
        : '')
  const packs = t('workbench.avatar_theme_packs')
  const actions: ActionMenuItem[] = [
    {
      testId: 'avatar-theme-import',
      label: t('workbench.avatar_theme_import'),
      icon: FileArchive,
      disabled: restart,
      onSelect: () => zip.current?.click(),
    },
    {
      testId: 'avatar-theme-folder',
      label: t('workbench.avatar_theme_folder'),
      icon: FolderOpen,
      disabled: restart,
      onSelect: () => folder.current?.click(),
    },
    {
      testId: 'avatar-theme-refresh',
      label: t('workbench.avatar_theme_refresh'),
      icon: RefreshCw,
      disabled: list.status === 'loading',
      onSelect: () =>
        void run(async () => {
          await Promise.all([catalogue.reload(), active.reload?.()])
          setNotice(t('workbench.avatar_theme_refreshed'))
        }, 'avatar_theme_list_error'),
    },
    { id: 'templates', label: '', separator: true },
    {
      testId: 'avatar-theme-motion-template',
      label: t('workbench.avatar_theme_motion_template'),
      icon: Film,
      onSelect: () => void download('cat'),
    },
    {
      testId: 'avatar-theme-template',
      label: t('workbench.avatar_theme_template'),
      icon: ImageDown,
      onSelect: () => void download('static'),
    },
    { id: 'current-theme', label: '', separator: true },
    isSubagentAvatarStyle(current)
      ? {
          testId: 'avatar-theme-export-builtin',
          label: t('workbench.avatar_theme_export_builtin', {
            name: t('workbench.appearance_subagent_avatar_' + current),
          }),
          icon: FileOutput,
          onSelect: () => void download(current),
        }
      : {
          testId: 'avatar-theme-remove',
          label: t('workbench.avatar_theme_remove'),
          icon: Trash2,
          disabled: restart,
          danger: true,
          onSelect: () => {
            setError('')
            setRemove(custom)
          },
        },
  ]
  const feedback = desktop && !draft && !remove
  return (
    <>
      <SettingsRow
        label={label}
        error={feedback ? failure : undefined}
        description={feedback && !failure && notice && <span role="status">{notice}</span>}
        className="flex-wrap gap-y-2 break-words [container-type:inline-size] md:[&>div:first-child]:basis-32"
      >
        {names.length || custom ? (
          <SelectField<Style>
            value={current}
            options={options}
            disabled={busy}
            onChange={change}
            accessibleLabel={label}
            testId="appearance-subagent-avatar-select"
            className="w-full md:w-60"
            triggerContent={
              <span className="flex min-w-0 items-center gap-2">
                <AgentFace state="idle" className="size-5" />
                <span className="truncate">
                  {custom || t(`workbench.appearance_subagent_avatar_${current}`)}
                </span>
              </span>
            }
          />
        ) : (
          <SettingsSegmentedControl<Style>
            className="min-w-0 shrink md:w-60"
            label={label}
            value={current}
            disabled={busy}
            onChange={change}
            options={builtins.map(option => ({
              ...option,
              label: (
                <span className="flex items-center justify-center gap-2">
                  {option.icon}
                  {option.label}
                </span>
              ),
            }))}
          />
        )}
        {desktop && (
          <ActionMenu
            ariaLabel={t('workbench.avatar_theme_manage')}
            showTriggerTooltip
            testId="avatar-theme-packs"
            placement="bottom-end"
            triggerClassName="shrink-0 text-sm aria-expanded:bg-muted"
            triggerLabel={
              <>
                <span className="inline-flex items-center gap-1.5 [@container(max-width:23rem)]:hidden">
                  {packs}
                  <ChevronDown aria-hidden className="size-4" />
                </span>
                <MoreHorizontal
                  aria-hidden
                  className="hidden size-4 [@container(max-width:23rem)]:block"
                />
              </>
            }
            disabled={busy}
            items={actions}
          />
        )}
      </SettingsRow>
      {desktop && (
        <>
          <input
            hidden
            type="file"
            accept=".zip"
            ref={zip}
            onChange={read}
            data-testid="avatar-theme-zip-input"
          />
          <input
            hidden
            type="file"
            multiple
            ref={element => {
              folder.current = element
              element?.setAttribute('webkitdirectory', '')
            }}
            onChange={read}
            data-testid="avatar-theme-folder-input"
          />
          <ConfirmDialog
            open={!!draft || !!remove}
            title={t(remove ? 'workbench.avatar_theme_remove' : 'workbench.avatar_theme_preview')}
            description={
              <>
                {draft && <Preview {...draft} />}
                {t(
                  remove
                    ? 'workbench.avatar_theme_confirm_remove'
                    : draft?.overwrite
                      ? 'workbench.avatar_theme_confirm_replace'
                      : 'workbench.avatar_theme_confirm',
                  { name: remove || draft?.name }
                )}
                {error && (
                  <span role="alert" className="block text-destructive">
                    {error}
                  </span>
                )}
              </>
            }
            confirmLabel={t(
              remove
                ? 'workbench.avatar_theme_remove'
                : draft?.overwrite
                  ? 'workbench.avatar_theme_replace'
                  : 'workbench.avatar_theme_install'
            )}
            cancelLabel={t('common.cancel')}
            confirmTestId="avatar-theme-confirm"
            pending={busy}
            destructive={!!remove || !!draft?.overwrite}
            onClose={() => {
              setDraft(undefined)
              setRemove('')
              setError('')
            }}
            onConfirm={() =>
              void run(
                remove ? uninstall : save,
                remove ? 'avatar_theme_remove_error' : 'avatar_theme_save_error'
              )
            }
          />
        </>
      )}
    </>
  )
}
