const path = require('node:path')

const { weworkDataSchema, weworkReadableDataSchemas } = require('./package.json')
const { resolveBuildIdentity } = require('./scripts/build-identity.cjs')
const macosAppIcon = require('./scripts/macos-app-icon.cjs')
const bundledComponentLayout = require('./scripts/bundled-component-layout.cjs')
const {
  verifyWindowsMigrationExecutorChecksum,
} = require('./scripts/verify-windows-migration-lock.cjs')

const updateBaseUrl =
  process.env.WEWORK_UPDATE_BASE_URL ||
  'https://github.com/wecode-ai/Wegent/releases/download/wework-updater'
const identity = resolveBuildIdentity()
const feedbackUrl = process.env.VITE_WEWORK_FEEDBACK_URL?.trim()
const useCustomMacosNotarization =
  process.env.WEWORK_CUSTOM_MACOS_NOTARIZATION?.trim().toLowerCase() === 'true'
const onlineUpdateBuild = process.env.WEWORK_ONLINE_UPDATE_BUILD?.trim().toLowerCase() === 'true'
const onlineUpdateIncludesComponents =
  process.env.WEWORK_ONLINE_UPDATE_INCLUDE_COMPONENTS?.trim().toLowerCase() === 'true'
const artifactPrefix = onlineUpdateBuild ? 'WeWorkHostUpdate' : 'WeWork'
const managedComponentResources = [
  { from: 'resources/harness-runtime', to: 'harness-runtime' },
  { from: 'resources/bin', to: 'bin' },
  { from: 'resources/codex', to: 'codex' },
  ...bundledComponentLayout.directories.map(name => ({
    from: `resources/${name}.tar.gz`,
    to: `${name}.tar.gz`,
  })),
]

module.exports = {
  appId: identity.identifier,
  protocols: [{ name: 'Wework', schemes: ['wework'] }],
  productName: identity.productName,
  executableName: identity.executableName,
  compression: 'normal',
  beforePack: macosAppIcon.prepare,
  afterPack: verifyWindowsMigrationExecutorChecksum,
  extraMetadata: {
    weworkCredentialStorageVersion: 3,
    weworkCredentialStorageMode: 'isolated-copy-once',
    weworkReadableCredentialStorageVersions: [2, 3],
    weworkDataSchema,
    weworkReadableDataSchemas,
    name: identity.packageName,
    weworkUpdateBaseUrl: updateBaseUrl,
    weworkAppId: identity.identifier,
    weworkProductName: identity.productName,
    weworkExecutableName: identity.executableName,
    ...(identity.executorNamespace ? { weworkExecutorNamespace: identity.executorNamespace } : {}),
    ...(identity.backendUrl ? { weworkBackendUrl: identity.backendUrl } : {}),
    ...(feedbackUrl ? { weworkFeedbackUrl: feedbackUrl } : {}),
    ...(identity.socketUrl ? { weworkSocketUrl: identity.socketUrl } : {}),
  },
  directories: {
    buildResources: 'build',
    output: onlineUpdateBuild ? 'release-online-update' : 'release-installer',
  },
  files: ['dist/**/*', 'package.json'],
  asar: true,
  asarUnpack: ['**/*.{node,dylib,so,dll}'],
  extraResources: [
    {
      from: `resources/wework-launcher${process.platform === 'win32' ? '.exe' : ''}`,
      to: `wework-launcher${process.platform === 'win32' ? '.exe' : ''}`,
    },
    ...(process.platform === 'darwin'
      ? [{ from: 'resources/wework-open-panel', to: 'wework-open-panel' }]
      : []),
    ...(!onlineUpdateBuild || onlineUpdateIncludesComponents ? managedComponentResources : []),
    { from: 'resources/components.json', to: 'components.json' },
    { from: '../resources/licenses', to: 'licenses' },
    { from: '../resources/icons', to: 'icons' },
    { from: '../../LICENSE', to: 'LICENSE' },
  ],
  publish: {
    provider: 'generic',
    url: updateBaseUrl,
  },
  ...(useCustomMacosNotarization
    ? { afterSign: path.resolve(__dirname, 'scripts/notarize-macos.cjs') }
    : {}),
  mac: {
    artifactName: `${artifactPrefix}_\${version}_macos_\${arch}.\${ext}`,
    category: 'public.app-category.developer-tools',
    electronLanguages: ['en', 'zh_CN'],
    hardenedRuntime: true,
    entitlements: path.resolve(__dirname, 'entitlements.mac.plist'),
    entitlementsInherit: path.resolve(__dirname, 'entitlements.mac.plist'),
    extendInfo: {
      ...macosAppIcon.extendInfo,
      NSDownloadsFolderUsageDescription: `${identity.productName} needs access to your Downloads folder to save downloaded files.`,
      NSMicrophoneUsageDescription: `${identity.productName} uses the microphone to record audio when you use voice features.`,
    },
    ...(useCustomMacosNotarization ? { notarize: false } : {}),
    icon: macosAppIcon.icon,
    extraFiles: [{ from: macosAppIcon.assetCatalog, to: 'Resources/Assets.car' }],
    signIgnore: process.env.APPLE_SIGNING_IDENTITY
      ? managedComponentResources
          .filter(resource => !resource.to.endsWith('.tar.gz'))
          .map(resource => '/Contents/Resources/' + resource.to + '/')
      : [],
    target: onlineUpdateBuild ? ['zip'] : ['dmg', 'zip'],
  },
  dmg: {
    sign: false,
    writeUpdateInfo: false,
  },
  win: {
    // Desktop data migration runs before managed components can be resolved.
    extraResources:
      onlineUpdateBuild && !onlineUpdateIncludesComponents
        ? [{ from: 'resources/bin/wegent-executor.exe', to: 'bin/wegent-executor.exe' }]
        : [],
    artifactName: `${artifactPrefix}_\${version}_windows_\${arch}-setup.\${ext}`,
    electronLanguages: ['en-US', 'zh-CN'],
    icon: path.resolve(__dirname, '../resources/icons/icon.ico'),
    target: ['nsis'],
  },
  nsis: {
    ...(!onlineUpdateBuild ? { include: path.resolve(__dirname, 'installer.nsh') } : {}),
    oneClick: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
  },
  linux: {
    artifactName: `${artifactPrefix}_\${version}_linux_\${arch}.\${ext}`,
    category: 'Development',
    electronLanguages: ['en-US', 'zh-CN'],
    target: ['AppImage'],
  },
}
