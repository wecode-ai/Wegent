export { createAntigravityAccountSession as createProviderAccountSession } from './antigravity/antigravityAccountSession'
export { AntigravityLoginStatus as ProviderAccountStatus } from './antigravity/AntigravityLoginStatus'
export { protectedTaskModelName, usesReadOnlyModelBinding } from './opencode/rolePolicy'

export type ProviderKind = 'codex' | 'claude_code' | 'antigravity' | 'opencode' | 'acp'
export const CUSTOM_PROVIDER_KIND = 'acp'

const defaultStatus = 'workbench.conversation_provider_ready'

const configuration = {
  codex: {},
  claude_code: {},
  opencode: {
    connectInstalled: true,
    disconnectedStatus: 'workbench.opencode_provider_disconnected',
    connectLabel: 'workbench.opencode_provider_connect',
    connectTestId: 'conversation-provider-connect-opencode',
    missingExecutable: 'workbench.opencode_provider_not_installed',
  },
  antigravity: {
    editable: true,
    account: {
      connectedStatus: 'workbench.antigravity_provider_connected',
      disconnectedStatus: 'workbench.antigravity_provider_sign_in_required',
      signInLabel: 'workbench.antigravity_login',
      signInAgainLabel: 'workbench.antigravity_sign_in_again',
      verifyLabel: 'workbench.antigravity_verify_account',
      signInTestId: 'antigravity-login',
      verifyTestId: 'antigravity-verify-account',
      formSignInTestId: 'antigravity-login-in-form',
      setupTestId: 'conversation-provider-setup-antigravity',
    },
  },
  acp: { editable: true, custom: true },
} as const

type ProviderCapabilities = {
  readonly editable?: true
  readonly custom?: true
  readonly connectInstalled?: true
  readonly account?: typeof configuration.antigravity.account
  readonly disconnectedStatus?: typeof configuration.opencode.disconnectedStatus
  readonly connectLabel?: typeof configuration.opencode.connectLabel
  readonly connectTestId?: typeof configuration.opencode.connectTestId
}

export const INSTALLED_PROVIDER_MISSING_EXECUTABLE = configuration.opencode.missingExecutable

export function providerCapabilities(kind: ProviderKind | undefined): ProviderCapabilities {
  return kind ? (configuration[kind] ?? {}) : {}
}

export function connectedProviderStatus(kind: ProviderKind) {
  return providerCapabilities(kind).account?.connectedStatus ?? defaultStatus
}
