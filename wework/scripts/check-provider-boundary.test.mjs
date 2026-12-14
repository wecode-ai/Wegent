import { describe, expect, test } from 'vitest'
import { findProviderBoundaryViolations } from './check-provider-boundary.mjs'

describe('provider boundary check', () => {
  test('allows callers to import from the public provider interface', () => {
    expect(
      findProviderBoundaryViolations({
        'src/features/workbench/example.ts': "import { getRuntimeProvider } from '@/providers'",
        'src/providers/registry.ts': "import { codexProvider } from './codex'",
        'src/providers/descriptors.ts': "import { codexDescriptor } from './codex/descriptor'",
        'src/providers/transportMetadata.ts':
          "import { codexRpcMetadata } from './codex/rpcMetadata'",
        'src/providers/runtimeLifecycle.ts':
          "import { codexLifecycleService } from './codex/runtimeLifecycle'",
        'src/providers/codex/index.ts': "import { codexAuthService } from './auth'",
        'src/providers/acp/index.ts': "import { listAcpSubAdapters } from './adapters/registry'",
        'src/providers/codex/runtimeLifecycle.ts': "request('runtime.codex.ensure_started')",
        'src/providers/acp/management.ts': "request('runtime.runner.acp_provider.list')",
        'dsh/ui-core-settings/src/ConversationProvidersSettings.tsx':
          "import { ProviderAccountStatus } from './providers'",
        'dsh/ui-core-settings/src/providers/index.ts':
          "import { AntigravityLoginStatus } from './antigravity/AntigravityLoginStatus'",
        'electron/src/providers/registry.ts':
          "import { codexElectronTrayUsageService } from '../codex/usage.js'",
        'electron/src/codex/usage.ts': "read('runtime.codex.rate_limits.read')",
      })
    ).toEqual([])
  })

  test('rejects callers importing concrete provider folders, cross-root paths, settings sub-providers, or chat-core codex modules', () => {
    expect(
      findProviderBoundaryViolations({
        'src/features/workbench/example.ts': "import { codexProvider } from '@/providers/codex'",
        'src/features/workbench/dot-alias.ts':
          "import { codexProvider } from '@/providers/./codex'",
        'src/features/workbench/parent-alias.ts':
          "import { codexProvider } from '@/providers/foo/../codex'",
        'src/features/workbench/electron-alias.ts':
          "import { readCodexRateLimits } from '@/../electron/src/codex/usage'",
        'src/providers/contracts.ts': "import type { CodexConfig } from './codex/settings'",
        'src/features/workbench/catalog.ts':
          "import { builtinCodexCatalogModel } from '@wegent/chat-core/codex-catalog'",
        'src/desktop/example.ts':
          "import { readCodexRateLimits } from '../../electron/src/codex/usage'",
        'dsh/ui-core-settings/src/Page.tsx': "import { acpProvider } from '@/providers/acp/index'",
        'dsh/ui-core-settings/src/CrossRoot.tsx':
          "import { codexProvider } from '../../../src/providers/codex'",
        'dsh/ui-core-settings/src/Settings.tsx':
          "import { AntigravityLoginStatus } from './providers/antigravity/AntigravityLoginStatus'",
        'dsh/ui-core-settings/src/CustomSettings.tsx':
          "import { CustomLoginStatus } from './providers/custom/CustomLoginStatus'",
        'src/features/todo/example.ts':
          "import { usesReadOnlyModelBinding } from '../../../dsh/ui-core-settings/src/providers'",
        'electron/src/host/tray-native-status.ts':
          "import { readCodexRateLimits } from '../codex/usage.js'",
        'electron/src/host/other.ts': "import { acpHelper } from '../acp/helper.js'",
        'electron/src/host/cross-root.ts':
          "import { codexProvider } from '../../../src/providers/codex'",
      })
    ).toEqual([
      "dsh/ui-core-settings/src/CrossRoot.tsx: imports concrete provider implementation instead of '@/providers'",
      "dsh/ui-core-settings/src/CustomSettings.tsx: imports concrete settings sub-provider instead of './providers' barrel",
      "dsh/ui-core-settings/src/Page.tsx: imports concrete provider implementation instead of '@/providers'",
      "dsh/ui-core-settings/src/Settings.tsx: imports concrete settings sub-provider instead of './providers' barrel",
      "electron/src/host/cross-root.ts: imports concrete provider implementation instead of '@/providers'",
      "electron/src/host/other.ts: imports concrete Electron provider implementation instead of '../providers/index.js'",
      "electron/src/host/tray-native-status.ts: imports concrete Electron provider implementation instead of '../providers/index.js'",
      "src/desktop/example.ts: imports concrete Electron provider implementation instead of '../providers/index.js'",
      'src/features/todo/example.ts: imports concrete settings provider across package boundary',
      "src/features/workbench/catalog.ts: imports concrete '@wegent/chat-core/codex-*' module outside Codex provider domain",
      "src/features/workbench/dot-alias.ts: imports concrete provider implementation instead of '@/providers'",
      "src/features/workbench/electron-alias.ts: imports concrete Electron provider implementation instead of '../providers/index.js'",
      "src/features/workbench/example.ts: imports concrete provider implementation instead of '@/providers'",
      "src/features/workbench/parent-alias.ts: imports concrete provider implementation instead of '@/providers'",
      "src/providers/contracts.ts: imports concrete provider implementation instead of '@/providers'",
    ])
  })

  test('rejects cross-domain and barrel/registry/aggregator imports inside concrete providers', () => {
    expect(
      findProviderBoundaryViolations({
        'src/providers/acp/modelPolicy.ts': "import { codexProvider } from '../codex'",
        'src/providers/acp/adapters/antigravity/accountSession.ts':
          "import { codexAuthService } from '../../../codex/auth'",
        'src/providers/codex/plugins/localPluginApi.ts': "require('../../../providers/acp')",
        'src/providers/codex/usage.ts': "import { acpProvider } from '../../../src/providers/acp'",
        'src/providers/claudecode/index.ts': "import '@/providers/acp'",
        'src/providers/codex/auth.ts': "import { getRuntimeProvider } from '@/providers'",
        'src/providers/codex/descriptors-leak.ts':
          "import { resolveProviderDescriptor } from '../descriptors'",
        'src/providers/codex/lifecycle-leak.ts':
          "import { requiresRuntimeExecutorWarmup } from '@/providers/runtimeLifecycle'",
        'src/providers/codex/plugins/remoteCatalog.ts': "import { registry } from '../../registry'",
        'electron/src/codex/usage.ts':
          "import { findElectronRuntimeProvider } from '../providers/index.js'",
      })
    ).toEqual([
      "electron/src/codex/usage.ts: Electron provider domain 'codex' must not import provider barrel or registry",
      "src/providers/acp/adapters/antigravity/accountSession.ts: provider domain 'acp' imports another concrete provider",
      "src/providers/acp/modelPolicy.ts: provider domain 'acp' imports another concrete provider",
      "src/providers/claudecode/index.ts: provider domain 'claudecode' imports another concrete provider",
      "src/providers/codex/auth.ts: provider domain 'codex' must not import provider barrel or registry",
      "src/providers/codex/descriptors-leak.ts: provider domain 'codex' must not import provider barrel or registry",
      "src/providers/codex/lifecycle-leak.ts: provider domain 'codex' must not import provider barrel or registry",
      "src/providers/codex/plugins/localPluginApi.ts: provider domain 'codex' imports another concrete provider",
      "src/providers/codex/plugins/remoteCatalog.ts: provider domain 'codex' must not import provider barrel or registry",
      "src/providers/codex/usage.ts: provider domain 'codex' imports another concrete provider",
    ])
  })

  test('rejects concrete provider RPC literals including template literals and codex_home outside their owning domain', () => {
    expect(
      findProviderBoundaryViolations({
        'src/desktop/localExecutor.ts': "requestLocalExecutor('runtime.codex.ensure_started')",
        'dsh/ui-core-settings/src/ProxySettingsPage.tsx':
          'requestLocalExecutor(`runtime.codex.${action}`)',
        'src/providers/codex/index.ts': 'requestLocalExecutor(`runtime.runner.acp_provider.${op}`)',
        'electron/src/host/tray-native-status.ts': "this.read('executor.codex_home.status')",
      })
    ).toEqual([
      "dsh/ui-core-settings/src/ProxySettingsPage.tsx: references concrete 'codex' RPC method outside its provider domain",
      "electron/src/host/tray-native-status.ts: references concrete 'codex' RPC method outside its provider domain",
      "src/desktop/localExecutor.ts: references concrete 'codex' RPC method outside its provider domain",
      "src/providers/codex/index.ts: references concrete 'acp' RPC method outside its provider domain",
    ])
  })
})
