import { dialog, type Session, type WebContents } from 'electron'
import { readNativeDialogCopy } from './native-dialog-copy.js'
import { siteOrigin, type SitePermission } from '../shared/browser-profile.js'
import type { BrowserProfileStore } from './browser-profile-store.js'

function deviceKeys(permission: string, media: readonly string[] | undefined): SitePermission[] {
  if (permission === 'notifications' || permission === 'geolocation') return [permission]
  if (permission !== 'media') return []
  if (!media?.length || media.includes('unknown')) return ['camera', 'microphone']
  return media.map(type => (type === 'audio' ? 'microphone' : 'camera'))
}

export function installDevicePermissions(
  session: Session,
  profile: BrowserProfileStore,
  language: () => string,
  onGranted?: (page: WebContents, keys: SitePermission[]) => void
) {
  const unrestricted = new Set([
    'fullscreen',
    'mediaKeySystem',
    'clipboard-sanitized-write',
    'pointerLock',
    'keyboardLock',
  ])
  session.setPermissionCheckHandler((page, permission, origin, details) => {
    if (unrestricted.has(permission)) return true
    const scope = siteOrigin(origin)
    if (!scope || !page || page.isDestroyed() || scope !== siteOrigin(page.getURL())) return false
    const keys = deviceKeys(permission, details.mediaType ? [details.mediaType] : undefined)
    try {
      const allowed = keys.length > 0 && keys.every(key => profile.rule(scope, key) === 'allow')
      if (allowed) onGranted?.(page, keys)
      return allowed
    } catch {
      return false
    }
  })
  session.setPermissionRequestHandler((page, permission, callback, details) => {
    if (unrestricted.has(permission)) return callback(true)
    const url = page.getURL()
    const origin = siteOrigin(details.requestingUrl || url)
    if (!origin || origin !== siteOrigin(url)) return callback(false)
    const keys = deviceKeys(permission, 'mediaTypes' in details ? details.mediaTypes : undefined)
    // Fail closed on unmodeled Electron capabilities so they never open OS dialogs or bypass site blocks.
    if (!keys.length) return callback(false)
    const request = async () => {
      const decisions = keys.map(key => profile.rule(origin, key))
      if (decisions.includes('block')) return false
      if (decisions.every(value => value === 'allow')) return true
      const version = profile.version
      const copy = await readNativeDialogCopy(language())
      const capability = keys.map(key => copy['browser_perm_' + key]).join(' / ')
      if (page.isDestroyed() || page.getURL() !== url || version !== profile.version) return false
      const result = await dialog.showMessageBox({
        type: 'question',
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        buttons: [copy.browser_device_request_deny, copy.browser_device_request_once],
        message: copy.browser_device_request_question
          .replace('{{origin}}', () => origin)
          .replace('{{capability}}', () => capability),
      })
      return (
        result.response === 1 &&
        version === profile.version &&
        !page.isDestroyed() &&
        page.getURL() === url
      )
    }
    void request().then(
      allowed => {
        if (allowed && !page.isDestroyed()) onGranted?.(page, keys)
        callback(allowed)
      },
      () => callback(false)
    )
  })
}
