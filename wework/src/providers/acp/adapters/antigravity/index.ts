import type { AcpSubAdapter } from '../contracts'
import { antigravityAcpDescriptor, antigravityAppDescriptor } from '../descriptors'
import { createAntigravityAccountSession } from './accountSession'
import { antigravityUsageService } from './usage'

export const antigravityAcpAdapter: AcpSubAdapter = {
  ...antigravityAcpDescriptor,
  usage: antigravityUsageService,
  managedCapabilities: {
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
  createAccountSession: createAntigravityAccountSession,
}

export const antigravityAppAdapter: AcpSubAdapter = {
  ...antigravityAppDescriptor,
  managedCapabilities: {
    editable: true,
    disconnectedStatus: 'workbench.antigravity_app_key_setup',
    connectedStatus: 'workbench.antigravity_app_key_connected',
    connectLabel: 'workbench.antigravity_app_key_use',
  },
}
