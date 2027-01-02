import type {
  ExternalContentImportOption,
  RuntimeProviderPluginService,
} from '../../pluginContracts'
import { createCodexHomeInitializationSource } from '../homeInitializationSource'
import {
  codexAppAuthorizationUrl,
  codexAuthorizationErrorKey,
  readCodexAuthorizationApps,
  resolveCodexConnectorApp,
} from './connectorAuthorization'
import { customMcp } from './customMcp'
import { ExpiredPluginInventoryRequest } from './installedCatalog'
import {
  applyInstalledPluginsToMarketplaceItems,
  clearLocalCodexPluginsReadStateCache,
  createLocalCodexPluginApi,
  listLocalInstalledPluginsFromDisk,
  listPersonalMarketplacePluginsFromDisk,
  normalizeMarketplaceSource,
  peekLocalCodexPluginsReadState,
  peekLocalInstalledPluginInventory,
  pluginMarketplaceIdentity,
  readLocalInstalledInventoryFromDisk,
  readPluginReconciliationInventory,
} from './localPluginApi'
import { reconcileCodexInstallations } from './pluginInstallation'
import {
  createLocalProjectDevicePluginApi,
  createRemoteProjectDevicePluginApi,
  writeDevicePluginEnabled,
} from './projectDevicePlugins'
import {
  isOpenAiOfficialRemoteMarketplaceItem,
  openAiRemoteCatalog,
  RemotePluginCatalogIdentityChanged,
  RemotePluginCatalogStorageError,
} from './remoteCatalog'
import { skillInventory } from './skillInventory'

const EXTERNAL_IMPORT_SOURCES: readonly ExternalContentImportOption[] = [
  { id: 'codex', name: 'Codex', supportsAccountSignIn: true },
  { id: 'claude-code', name: 'Claude Code' },
]

export const codexPluginService: RuntimeProviderPluginService = {
  skillInventory,
  customMcp,
  externalImportSources: EXTERNAL_IMPORT_SOURCES,
  createLocalPluginApi: createLocalCodexPluginApi,
  createLocalProjectDevicePluginApi,
  createRemoteProjectDevicePluginApi,
  writeDevicePluginEnabled,
  createHomeInitializationSource: skip => createCodexHomeInitializationSource(skip),
  clearReadStateCache: clearLocalCodexPluginsReadStateCache,
  peekReadState: peekLocalCodexPluginsReadState,
  peekInstalledInventory: peekLocalInstalledPluginInventory,
  listLocalInstalledPluginsFromDisk,
  readLocalInstalledInventoryFromDisk,
  readPluginReconciliationInventory,
  listPersonalMarketplacePluginsFromDisk,
  applyInstalledPluginsToMarketplaceItems,
  pluginMarketplaceIdentity,
  normalizeMarketplaceSource,
  isExpiredInventoryRequestError: error => error instanceof ExpiredPluginInventoryRequest,
  isRemoteCatalogIdentityChangedError: error => error instanceof RemotePluginCatalogIdentityChanged,
  isRemoteCatalogStorageError: error => error instanceof RemotePluginCatalogStorageError,
  isOfficialRemoteMarketplaceItem: isOpenAiOfficialRemoteMarketplaceItem,
  hasRemoteCatalogSnapshotOrRefresh: () => openAiRemoteCatalog.hasSnapshotOrRefresh(),
  clearRemoteCatalog: () => openAiRemoteCatalog.clear(),
  reconcileRemoteInstallations: reconcileCodexInstallations,
  connectorAuth: {
    errorKey: codexAuthorizationErrorKey,
    readAuthorizationApps: readCodexAuthorizationApps,
    resolveConnectorApp: resolveCodexConnectorApp,
    appAuthorizationUrl: codexAppAuthorizationUrl,
  },
}
