import { isHttpUrl, openExternalUrl } from './external-links'

export async function openCloudAuthorizationWindow(url: string): Promise<void> {
  if (!isHttpUrl(url)) {
    return
  }

  await openExternalUrl(url, { target: 'system' })
}
