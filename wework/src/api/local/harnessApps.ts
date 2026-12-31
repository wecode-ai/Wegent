import type { SmartAppStopMode } from '../../../electron/src/shared/smart-app-route'
import { observeOperation } from '@/telemetry/observeOperation'
import { trackBusinessEvent } from '@/telemetry/businessEvents'
import {
  DesktopHostError,
  DesktopHostTransportError,
  invokeDesktopHost,
} from '@/api/dsh/desktopHost'

// The runtime may already be using its routes. Only a confirmed failed start
// or last-owner cleanup can release them.
export class UnconfirmedSmartAppStart extends Error {}

export function hostOwnsStartRoutes(error: unknown) {
  return (
    error instanceof UnconfirmedSmartAppStart ||
    (error instanceof DesktopHostError && error.code === 'smart_app_start_failed')
  )
}

async function recoverStart(error: unknown, installationId: string, startupId: string) {
  // DSH stops waiting after dispatch, but Electron can still finish the start.
  const hostTimedOut = error instanceof DesktopHostError && error.code === 'host_timeout'
  if (!(error instanceof DesktopHostTransportError) && !hostTimedOut) throw error
  let running: HarnessAppInstallation | null
  try {
    running = await invokeDesktopHost<HarnessAppInstallation | null>('smartApps.startResult', {
      installationId,
      startupId,
    })
  } catch (cause) {
    throw new UnconfirmedSmartAppStart(error.message, { cause })
  }
  if (running === null) throw error
  if (running?.id !== installationId || running.state !== 'running' || !running.webUrl)
    throw new UnconfirmedSmartAppStart(error.message, { cause: error })
  return running
}

export interface HarnessAppRouteTokens {
  proxyToken?: string | null
  additionalProxyTokens?: readonly string[]
  contextToken?: string | null
  decisionToken?: string | null
}

export interface HarnessAppManifest {
  name: string
  displayName: string
  version: string
  type: 'deepseek-harness-plugin-bundle'
  description: string
  entry: {
    installPackage: string
    profile: string
  }
  requirements: {
    dsh: string
    node: string
  }
  plugins?: Array<{
    spec: string
    path?: string
  }>
  /** Capability requests; a request is not a grant. */
  capabilities?: {
    decisionModel?: boolean
  }
  defaultModel?: Record<string, unknown>
}

export interface HarnessAppInstallation {
  id: string
  manifest: HarnessAppManifest
  packagePath: string
  sha256: string
  modelKey: string | null
  resident: boolean
  runtimeVersion: string | null
  state: 'installed' | 'running' | 'failed'
  webUrl: string | null
  error: string | null
  smartAppId?: number | null
  releaseId?: number | null
  source: 'managed' | 'linked' | 'market'
  /** Capabilities Wework authorized for this installation. */
  grantedCapabilities: {
    decisionModel: boolean
  }
}

export interface HarnessAppPreview {
  valid: boolean
  archivePath: string
  sha256: string
  manifest: HarnessAppManifest | null
  issues: string[]
}

export interface HarnessAppExport {
  archivePath: string
  sha256: string
  sizeBytes: number
  manifest: HarnessAppManifest
}

export interface HarnessAppSavedExport extends HarnessAppExport {
  destinationPath: string
}

/**
 * Options for `harnessAppsApi.start`.
 *
 * Positional arguments were replaced with an object so that each additional
 * launch capability is named at the call site and cannot be slipped in by
 * position. `decisionBaseUrl` and `decisionProtocolVersion` carry the Wework
 * decision router route; the Electron host re-validates them and refuses to
 * inject them for an installation that was not granted the capability.
 */
export interface SmartAppStartOptions extends HarnessAppRouteTokens {
  installationId: string
  modelBaseUrl?: string | null
  additionalModels?: Array<{ modelKey: string; displayName: string; baseUrl: string }>
  contextBaseUrl?: string | null
  decisionBaseUrl?: string | null
  decisionProtocolVersion?: number | null
}

export type HarnessAppVerificationStage =
  | 'environment'
  | 'manifest'
  | 'scripts'
  | 'artifacts'
  | 'runtime'
  | 'package'

export interface HarnessAppVerificationIssue {
  code: string
  stage: HarnessAppVerificationStage
  file: string | null
  message: string
  expected: string | null
  actual: string | null
  blocking: boolean
  hint: string | null
}

export interface HarnessAppVerificationStageResult {
  stage: HarnessAppVerificationStage
  status: 'passed' | 'failed' | 'skipped'
  startedAt: string
  finishedAt: string
  logPath: string | null
}

export interface HarnessAppVerificationReport {
  schemaVersion: 1
  status: 'passed' | 'failed' | 'stale'
  projectRoot: string
  inputFingerprint: string
  deliverableFingerprint: string | null
  startedAt: string
  finishedAt: string
  stages: HarnessAppVerificationStageResult[]
  issues: HarnessAppVerificationIssue[]
}

export type SmartAppTemplate = 'web' | 'host' | 'web-host' | 'web-host-remote'

export const harnessAppsApi = {
  createDirectory(input: {
    parentPath: string
    name: string
    displayName: string
    description: string
    template: SmartAppTemplate
  }) {
    return observeOperation(
      'smart_app.create',
      () => invokeDesktopHost<HarnessAppInstallation>('smartApps.createDirectory', input),
      result => result.state === 'installed' || result.state === 'running'
    )
  },
  linkDirectory(directoryPath: string) {
    return observeOperation(
      'smart_app.link',
      () => invokeDesktopHost<HarnessAppInstallation>('smartApps.linkDirectory', { directoryPath }),
      result => result.state === 'installed' || result.state === 'running'
    )
  },
  addPlugin(installationId: string, pluginSpec: string) {
    return observeOperation(
      'smart_app.add_plugin',
      () =>
        invokeDesktopHost<HarnessAppInstallation>('smartApps.addPlugin', {
          installationId,
          pluginSpec,
        }),
      result => result.state === 'installed' || result.state === 'running'
    )
  },
  copyToDirectory(
    installationId: string,
    input: { parentPath: string; name: string; displayName: string }
  ) {
    return observeOperation(
      'smart_app.copy',
      () =>
        invokeDesktopHost<HarnessAppInstallation>('smartApps.copyToDirectory', {
          installationId,
          ...input,
        }),
      result => result.state === 'installed' || result.state === 'running'
    )
  },
  preview(archivePath: string) {
    return invokeDesktopHost<HarnessAppPreview>('smartApps.preview', { archivePath })
  },
  download(input: {
    downloadUrl: string
    sha256: string
    sizeBytes: number
    smartAppId: number
    releaseId: number
  }) {
    return invokeDesktopHost<HarnessAppPreview>('smartApps.download', input)
  },
  export(installationId: string) {
    return invokeDesktopHost<HarnessAppExport>('smartApps.export', { installationId })
  },
  inspectVerification(installationId: string) {
    return invokeDesktopHost<HarnessAppVerificationReport | null>('smartApps.inspectVerification', {
      installationId,
    })
  },
  async exportToDownloads(installationId: string): Promise<HarnessAppSavedExport> {
    return observeOperation('smart_app.export', () =>
      invokeDesktopHost<HarnessAppSavedExport>('smartApps.exportToDownloads', {
        installationId,
      })
    )
  },
  upload(archivePath: string, uploadUrl: string) {
    return invokeDesktopHost<void>('smartApps.upload', { archivePath, uploadUrl })
  },
  listSummaries(signal: AbortSignal) {
    return invokeDesktopHost<readonly { id: string; displayName: string }[]>(
      'smartApps.listSummaries',
      {},
      signal
    )
  },
  list(installationId?: string) {
    return invokeDesktopHost<HarnessAppInstallation[]>(
      'smartApps.list',
      installationId ? { installationId } : {}
    )
  },
  install(
    preview: HarnessAppPreview,
    modelKey: string | null,
    source: { smartAppId: number; releaseId: number } | null = null,
    createOnly = false
  ) {
    return invokeDesktopHost<HarnessAppInstallation>('smartApps.install', {
      archivePath: preview.archivePath,
      ...(createOnly && { createOnly }),
      expectedSha256: preview.sha256,
      modelKey,
      smartAppId: source?.smartAppId ?? null,
      releaseId: source?.releaseId ?? null,
    })
  },
  start(options: SmartAppStartOptions) {
    const startupId = crypto.randomUUID()
    trackBusinessEvent('smart_app_start_attempted', { startup_id: startupId })
    return observeOperation(
      'smart_app.start',
      () =>
        invokeDesktopHost<HarnessAppInstallation>('smartApps.start', {
          installationId: options.installationId,
          startupId,
          proxyToken: options.proxyToken,
          additionalProxyTokens: options.additionalProxyTokens,
          decisionToken: options.decisionToken,
          modelBaseUrl: options.modelBaseUrl ?? null,
          ...(options.additionalModels?.length
            ? { additionalModels: options.additionalModels }
            : {}),
          contextBaseUrl: options.contextBaseUrl ?? null,
          contextToken: options.contextToken ?? null,
          decisionBaseUrl: options.decisionBaseUrl ?? null,
          decisionProtocolVersion: options.decisionProtocolVersion ?? null,
        }).catch(error => recoverStart(error, options.installationId, startupId)),
      result => result.state === 'running',
      { properties: { startup_id: startupId } }
    )
  },
  stop(installationId: string, mode: SmartAppStopMode = 'explicit') {
    return observeOperation('smart_app.stop', () =>
      invokeDesktopHost<void>('smartApps.stop', { installationId, mode })
    )
  },
  verify(installationId: string) {
    return observeOperation(
      'smart_app.verify',
      () => invokeDesktopHost<HarnessAppVerificationReport>('smartApps.verify', { installationId }),
      result => result.status === 'passed'
    )
  },
  update(installationId: string, updates: { modelKey?: string; resident?: boolean }) {
    return observeOperation(
      'smart_app.configure',
      () =>
        invokeDesktopHost<HarnessAppInstallation>('smartApps.update', {
          installationId,
          ...updates,
        }),
      result => result.state === 'installed' || result.state === 'running'
    )
  },
  delete(installationId: string, deleteData = false, expected?: HarnessAppInstallation) {
    return observeOperation('smart_app.uninstall', () =>
      invokeDesktopHost<HarnessAppRouteTokens | undefined>('smartApps.delete', {
        installationId,
        deleteData,
        ...(expected && {
          expectedSha256: expected.sha256,
          expectedPath: expected.packagePath,
          expectedSource: expected.source,
        }),
      })
    )
  },
}
