import { isGitlabCliTarget } from '@wegent/chat-core/git-access'
import type { LocalConnectorAuthTarget } from './localConnectorAuth'

export function gitlabVerificationUrl(
  target: LocalConnectorAuthTarget,
  address?: string | null
): string | null {
  if (!isGitlabCliTarget(target) || !address) return null
  try {
    const url = new URL(address)
    return url.protocol === 'https:' &&
      url.origin === new URL(target.instance!).origin &&
      !url.username &&
      !url.password
      ? url.href
      : null
  } catch {
    return null
  }
}
