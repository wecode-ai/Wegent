import { useMemo, useState, useSyncExternalStore } from 'react'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { SettingsRow, SettingsGroup } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { BrowserChoice } from './BrowserChoice'
import {
  AI_PERMISSIONS,
  DEVICE_PERMISSIONS,
  createBrowserListResource,
  profileCommand,
  setSiteRule,
  siteOrigin,
  type BrowserRule,
  type SiteDecision,
  type SitePermission,
} from './browserProfile'

export function RetryBrowserResource({ retry }: { retry: () => void }) {
  const { t } = useTranslation('common')
  return (
    <div role="alert" className="flex items-center gap-2 text-sm text-text-secondary">
      {t('workbench.browser_profile_load_error')}
      <Button variant="outline" size="sm" data-testid="browser-profile-retry" onClick={retry}>
        {t('workbench.browser_profile_retry')}
      </Button>
    </div>
  )
}

export function BrowserSiteRules({
  origin,
  onSaved,
}: {
  origin: string
  onSaved?: (exists: boolean) => void
}) {
  const { t } = useTranslation('common')
  const [resource] = useState(() =>
    createBrowserListResource('permissions', 'browser/site/' + origin, () =>
      profileCommand<BrowserRule[]>('rules', { origin })
    )
  )
  const { data, status } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const save = async (permission: SitePermission, decision: SiteDecision) => {
    setSaving(true)
    setFailed(false)
    try {
      const before = resource.getSnapshot()
      const rules = await setSiteRule({ origin, permission, decision })
      if (resource.getSnapshot() !== before) {
        await resource.reload()
        return
      }
      resource.update(() => rules)
      onSaved?.(rules.some(rule => rule.origin === origin))
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  if (!data)
    return status === 'error' ? (
      <RetryBrowserResource retry={resource.reload} />
    ) : (
      <span role="status">{t('common.loading')}</span>
    )
  const renderRule = (permission: SitePermission) => {
    if (permission === 'history' && origin !== '*') return null
    const current =
      data.find(rule => rule.origin === origin && rule.permission === permission)?.decision ??
      'inherit'
    const fallback =
      data.find(rule => rule.origin === '*' && rule.permission === permission)?.decision ??
      'inherit'
    const choices: SiteDecision[] =
      permission === 'annotations'
        ? ['inherit', 'allow', 'block']
        : ['inherit', 'ask', 'allow', 'block']
    const label = t(`workbench.browser_perm_${permission}`)
    return (
      <SettingsRow
        key={permission}
        label={label}
        description={
          origin !== '*' && current === 'inherit' && fallback !== 'inherit'
            ? t('workbench.browser_site_inherited', {
                decision: t(`workbench.browser_decision_${fallback}`),
              })
            : undefined
        }
        children={
          <BrowserChoice
            testId={'browser-rule-' + permission}
            value={current}
            disabled={saving}
            label={label}
            options={choices.map(value => ({
              value,
              label: t(`workbench.browser_decision_${value}`),
            }))}
            onChange={value => void save(permission, value)}
          />
        }
      />
    )
  }
  return (
    <div className="space-y-3 text-sm">
      {origin !== '*' && (
        <div className="break-all font-medium">
          {origin} ·{' '}
          {t(
            origin.startsWith('https:')
              ? 'workbench.browser_site_secure'
              : 'workbench.browser_site_insecure'
          )}
        </div>
      )}
      <p className="text-xs text-text-secondary">{t('workbench.browser_site_note')}</p>
      {failed && (
        <p role="alert" className="text-destructive">
          {t('workbench.browser_profile_action_error')}
        </p>
      )}
      <h3 className="font-medium">{t('workbench.browser_site_agent')}</h3>
      <SettingsGroup>{AI_PERMISSIONS.map(renderRule)}</SettingsGroup>
      <h3 className="font-medium">{t('workbench.browser_site_device')}</h3>
      <SettingsGroup>
        {DEVICE_PERMISSIONS.map(renderRule)}
        {renderRule('annotations')}
      </SettingsGroup>
    </div>
  )
}

export function BrowserSiteManager() {
  const { t } = useTranslation('common')
  const [text, setText] = useState('')
  const [origin, setOrigin] = useState('*')
  const [invalid, setInvalid] = useState(false)
  const [pages, setPages] = useState([''])
  const after = pages[pages.length - 1]
  const resource = useMemo(
    () =>
      createBrowserListResource('permissions', 'browser/sites/' + after, () =>
        profileCommand<{ items: string[]; next: string | null }>('origins', { after })
      ),
    [after]
  )
  const { data, status } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const origins = useMemo(
    () => [...new Set([...(data?.items ?? []), origin])].filter(value => value !== '*'),
    [data, origin]
  )
  return (
    <div className="space-y-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={event => {
          event.preventDefault()
          const value = siteOrigin(text)
          setInvalid(!value)
          if (value) setOrigin(value)
        }}
      >
        <TextField
          className="min-w-24 flex-1"
          aria-label={t('workbench.browser_site_origin')}
          placeholder="https://example.org"
          value={text}
          onChange={event => setText(event.target.value)}
          data-testid="browser-site-origin"
        />
        <Button size="sm" variant="outline" type="submit" data-testid="browser-site-apply">
          {t('workbench.browser_site_apply')}
        </Button>
      </form>
      {invalid && (
        <p className="text-sm text-destructive" role="alert">
          {t('workbench.browser_site_invalid')}
        </p>
      )}
      {status === 'error' && <RetryBrowserResource retry={resource.reload} />}
      <BrowserChoice
        testId="browser-site-list"
        value={origin}
        label={t('workbench.browser_site_saved')}
        options={[
          { value: '*', label: t('workbench.browser_site_default') },
          ...origins.map(value => ({ value, label: value })),
        ]}
        onChange={value => {
          setOrigin(value)
          setText(value === '*' ? '' : value)
          setInvalid(false)
        }}
      />
      {(pages.length > 1 || data?.next) && (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            data-testid="browser-site-previous"
            disabled={pages.length === 1 || status === 'loading'}
            onClick={() => setPages(previous => previous.slice(0, -1))}
          >
            {t('workbench.browser_profile_previous')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="browser-site-next"
            disabled={!data?.next || status === 'loading'}
            onClick={() => {
              if (data?.next) setPages(previous => [...previous, data.next!])
            }}
          >
            {t('workbench.browser_profile_more')}
          </Button>
        </div>
      )}
      <BrowserSiteRules
        key={origin}
        origin={origin}
        onSaved={exists => {
          if (origin !== '*' && data?.items.includes(origin) !== exists) void resource.reload()
        }}
      />
    </div>
  )
}
