import { useRef, useState } from 'react'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { BrowserChoice } from '@/features/browser-tabs/BrowserChoice'
import { collectImports, type ImportKind } from '@/features/browser-tabs/browserImport'
import { profileCommand, bookmarkBar } from '@/features/browser-tabs/browserProfile'

export function BrowserImport() {
  const { t } = useTranslation('common')
  const [source, setSource] = useState<'chrome' | 'atlas' | 'other'>('chrome')
  const [kinds, setKinds] = useState<ImportKind[]>(['bookmarks'])
  const picker = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<File[]>([])
  const [results, setResults] = useState<string[]>([])
  const [working, setWorking] = useState(false)
  const labels = {
    bookmarks: t('workbench.browser_bookmark_title'),
    history: t('workbench.browser_history_title'),
  }
  const submit = async () => {
    setWorking(true)
    setResults([])
    let parsed
    try {
      parsed = await collectImports({ files, source, kinds })
    } catch {
      setResults(kinds.map(kind => t('workbench.browser_import_failed', { label: labels[kind] })))
      setWorking(false)
      return
    }
    for (const kind of kinds) {
      const label = labels[kind]
      try {
        const { rows, skipped, invalidFiles, limited } = parsed[kind]
        const saved = rows.length ? await profileCommand<number>('import', { kind, rows }) : 0
        if (kind === 'bookmarks' && saved && bookmarkBar.hasSubscribers()) void bookmarkBar.reload()
        const result = t('workbench.browser_import_result', {
          label,
          saved,
          skipped: skipped + rows.length - saved,
          invalidFiles,
        })
        setResults(current => [
          ...current,
          limited ? result + ' ' + t('workbench.browser_import_limit') : result,
        ])
      } catch {
        setResults(current => [...current, t('workbench.browser_import_failed', { label })])
      }
    }
    setWorking(false)
  }
  return (
    <div className="space-y-3 text-sm">
      <p className="text-text-secondary">{t('workbench.browser_import_note')}</p>
      <SettingsGroup>
        <SettingsRow
          label={t('workbench.browser_import_source')}
          children={
            <BrowserChoice
              testId="browser-import-source"
              value={source}
              disabled={working}
              label={t('workbench.browser_import_source')}
              options={[
                { label: 'Chrome', value: 'chrome' },
                { label: 'ChatGPT Atlas', value: 'atlas' },
                { label: t('workbench.browser_import_other'), value: 'other' },
              ]}
              onChange={value => {
                setSource(value)
                setResults([])
              }}
            />
          }
        />
        {(['bookmarks', 'history'] as const).map(kind => (
          <SettingsRow
            key={kind}
            label={labels[kind]}
            children={
              <SettingsSwitch
                aria-label={labels[kind]}
                data-testid={'browser-import-' + kind}
                disabled={working}
                checked={kinds.includes(kind)}
                onCheckedChange={enabled => {
                  setResults([])
                  setKinds(enabled ? [...kinds, kind] : kinds.filter(item => item !== kind))
                }}
              />
            }
          />
        ))}
      </SettingsGroup>
      <div className="flex min-w-0 items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="browser-import-pick"
          disabled={working}
          onClick={() => picker.current?.click()}
        >
          {t('workbench.browser_import_file')}
        </Button>
        <span
          className="min-w-0 truncate text-text-secondary"
          role="status"
          title={files.map(file => file.name).join('\n')}
        >
          {files.map(file => file.name).join(', ')}
        </span>
        <TextField
          ref={picker}
          type="file"
          aria-label={t('workbench.browser_import_file')}
          multiple
          data-testid="browser-import-files"
          className="hidden"
          disabled={working}
          onChange={event => {
            setResults([])
            setFiles(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }}
        />
      </div>
      <Button
        variant="primary"
        size="sm"
        data-testid="browser-import-confirm"
        disabled={working || !files.length || !kinds.length}
        onClick={() => void submit()}
      >
        {t(working ? 'workbench.browser_import_working' : 'workbench.browser_import_confirm')}
      </Button>
      <div role="status">
        {results.map(message => (
          <p key={message}>{message}</p>
        ))}
      </div>
    </div>
  )
}
