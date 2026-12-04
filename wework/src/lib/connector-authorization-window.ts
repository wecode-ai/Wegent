import { openCloudAuthorizationWindow } from './cloud-authorization-window'
import { isHttpUrl } from './external-links'
import { isElectronRuntime } from './runtime-environment'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** Use the same system browser as Wework sign-in so the provider can reuse its session. */
export async function openConnectorAuthorizationWindow(url: string): Promise<void> {
  if (!isHttpUrl(url)) throw new Error('Invalid connector authorization URL')
  const { protocol, hostname } = new URL(url)
  if (isElectronRuntime() && protocol === 'http:' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new Error('Connector authorization must use HTTPS or a loopback HTTP origin')
  }
  await openCloudAuthorizationWindow(url)
}
