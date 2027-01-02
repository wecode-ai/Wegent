import path from 'path'
import { createRequire } from 'node:module'
import fs from 'fs'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createLogger, defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import { excalidrawAssets } from './vite/excalidrawAssets'
import { translationNamespaces } from './vite/translationNamespaces'
import { lucideIconChunks } from './vite/lucideIconChunks'
import { workbenchIcons } from './vite/workbenchIcons'
import { verificationSourceMaps } from './vite/verificationSourceMaps'
import {
  parseTelemetryIdentity,
  parseTelemetryContextFields,
} from './src/telemetry/collectionPolicy'

function normalizeBackendUrl(value: string): string {
  const url = new URL(value)
  const segments = url.pathname.split('/').filter(Boolean)
  const apiIndex = segments.indexOf('api')
  const backendSegments = apiIndex >= 0 ? segments.slice(0, apiIndex) : segments
  url.pathname = backendSegments.length > 0 ? `/${backendSegments.join('/')}` : '/'
  return url.toString().replace(/\/$/, '')
}

const backendProxyTarget = normalizeBackendUrl(
  process.env.VITE_WEGENT_BACKEND_URL || 'http://localhost:8000'
)
const socketProxyTarget = process.env.VITE_WEGENT_SOCKET_URL || backendProxyTarget
const configuredAppBasePath = process.env.VITE_APP_BASE_PATH || '/'
const appBasePath = configuredAppBasePath.endsWith('/')
  ? configuredAppBasePath
  : `${configuredAppBasePath}/`
const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')
) as {
  version?: string
}
const sourceSha =
  process.env.WEWORK_SOURCE_SHA?.trim() ||
  process.env.GITHUB_SHA?.trim() ||
  execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
  }).trim()
if (!/^[0-9a-f]{40,64}$/i.test(sourceSha)) {
  throw new Error(`Invalid Wework source SHA: ${sourceSha}`)
}
const internalExtensionsDir = path.resolve(__dirname, './wecode/extensions')
const extensionsDir = fs.existsSync(internalExtensionsDir)
  ? internalExtensionsDir
  : path.resolve(__dirname, './src/extensions')
const internalVitePluginsPath = path.resolve(__dirname, './wecode/vitePlugins.mjs')
const internalVitePluginsUrl = fs.existsSync(internalVitePluginsPath)
  ? pathToFileURL(internalVitePluginsPath)
  : null
if (internalVitePluginsUrl) {
  internalVitePluginsUrl.searchParams.set(
    'version',
    String(fs.statSync(internalVitePluginsPath).mtimeMs)
  )
}
const internalViteModule = internalVitePluginsUrl
  ? ((await import(internalVitePluginsUrl.href)) as {
      createWecodeVitePlugins: () => Promise<Plugin[]>
      createWecodeViteEntries?: () => Record<string, string>
    })
  : null
const internalVitePlugins = internalViteModule
  ? await internalViteModule.createWecodeVitePlugins()
  : []
const internalViteEntries = internalViteModule?.createWecodeViteEntries?.() ?? {}
const logger = createLogger()
const defaultWarn = logger.warn.bind(logger)
const browserExternalPackages = ['/avsc/', '/ag-psd/', '/jszip/', '/@ljheee/xmind-parser/']

function preserveDshUiEntryExports(): Plugin {
  return {
    name: 'wework-preserve-dsh-ui-entry-exports',
    options(options) {
      return { ...options, preserveEntrySignatures: 'strict' }
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.isEntry || !output.name.startsWith('wework-ui-'))
          continue
        if (!output.exports.includes('default')) {
          throw new Error(`DSH UI entry "${output.name}" must preserve its default export`)
        }
        // Keep the manifest URL stable while caching the implementation by content hash.
        const target = JSON.stringify(`../${output.fileName}`)
        this.emitFile({
          type: 'asset',
          fileName: `plugins/${output.name}.js`,
          source: `export { default } from ${target}\nexport * from ${target}\n`,
        })
      }
    },
  }
}

logger.warn = (message, options) => {
  const isKnownBrowserExternal =
    message.includes('has been externalized for browser compatibility') &&
    browserExternalPackages.some(packagePath => message.includes(packagePath))
  if (!isKnownBrowserExternal) defaultWarn(message, options)
}

// Vite uses browser exports even in worker bundles. Micromark's browser decoder
// needs document, while its default and worker exports use the same entity table.
function workerMarkdown(): Plugin {
  return {
    name: 'wework-worker-markdown',
    enforce: 'pre',
    resolveId: {
      filter: { id: /^decode-named-character-reference$/ },
      handler(source, importer) {
        if (importer) return createRequire(importer).resolve(source)
      },
    },
  }
}

export default defineConfig({
  base: appBasePath,
  customLogger: logger,
  worker: { plugins: () => [workerMarkdown()] },
  plugins: [
    // The dev server serves worker modules from the client module graph.
    { ...workerMarkdown(), apply: 'serve' },
    ...(process.env.VITE_WEWORK_E2E === 'true' ? [verificationSourceMaps()] : []),
    {
      name: 'telemetry-collection-policy',
      configResolved(config) {
        parseTelemetryIdentity(config.env.VITE_WEWORK_TELEMETRY_IDENTITY ?? '')
        parseTelemetryContextFields(config.env.VITE_WEWORK_TELEMETRY_CONTEXT_FIELDS ?? '')
      },
    },
    react(),
    excalidrawAssets(),
    workbenchIcons(),
    lucideIconChunks(),
    translationNamespaces,
    ...internalVitePlugins,
    preserveDshUiEntryExports(),
    fileViewerRenderers({
      preset: 'auto',
      autoPresets: ['office', 'lite', 'engineering'],
      copyAssets: process.env.VITEST !== 'true',
      // Grouping by renderer pulls lazy PDF and 3D engines into the workbench entry.
      chunkStrategy: 'none',
    }),
  ],
  define: {
    __WEWORK_APP_VERSION__: JSON.stringify(packageJson.version ?? '0.0.0'),
    __WEWORK_COMMIT_SHA__: JSON.stringify(sourceSha.toLowerCase()),
  },
  optimizeDeps: {
    rolldownOptions: { plugins: [workbenchIcons()] },
    // Test artifacts may contain standalone plugin apps with dependencies that
    // are intentionally absent from Wework. Only crawl the desktop app entry.
    entries: ['index.html'],
    // The drawing renderer loads Mermaid dynamically. Pre-bundle the concrete
    // package so WebKit does not confuse it with syntax-language chunks.
    include: ['mermaid', 'plantuml-encoder'],
  },
  build: {
    sourcemap: process.env.VITE_WEWORK_E2E === 'true',
    // The desktop shell intentionally remains a single entry bundle.
    chunkSizeWarningLimit: 5_000,
    rolldownOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        'wework-ui-plugin-developer-create': path.resolve(
          __dirname,
          'dsh/plugin-developer/src/create-action.js'
        ),
        'wework-ui-plugin-developer-debug': path.resolve(
          __dirname,
          'dsh/plugin-developer/src/debug-panel.js'
        ),
        'wework-ui-applications': path.resolve(__dirname, 'dsh/ui-applications/src/route.tsx'),
        'wework-ui-automations': path.resolve(__dirname, 'dsh/ui-automations/src/route.tsx'),
        'wework-ui-reply-predictions': path.resolve(
          __dirname,
          'dsh/ui-reply-predictions/src/surface.tsx'
        ),
        'wework-ui-process-explorer': path.resolve(
          __dirname,
          'dsh/ui-process-explorer/src/ProcessExplorerPage.tsx'
        ),
        'wework-ui-cloud-work': path.resolve(__dirname, 'dsh/ui-cloud-work/src/route.tsx'),
        'wework-ui-cloud-work-sidebar': path.resolve(
          __dirname,
          'dsh/ui-cloud-work/src/sidebar-navigation.tsx'
        ),
        'wework-ui-browser-settings': path.resolve(
          __dirname,
          'dsh/browser-runtime/src/BrowserSettingsPage.tsx'
        ),
        'wework-ui-plugins-settings': path.resolve(
          __dirname,
          'dsh/ui-plugin-center/src/PluginSettingsPage.tsx'
        ),
        'wework-ui-external-systems': path.resolve(
          __dirname,
          'dsh/ui-cloud-work/src/ExternalSystemsSettingsPage.tsx'
        ),
        'wework-ui-connections-settings': path.resolve(
          __dirname,
          'dsh/ui-cloud-work/src/ConnectionsDeviceSettingsPage.tsx'
        ),
        'wework-ui-core-settings': path.resolve(
          __dirname,
          'dsh/ui-core-settings/src/settings-page.tsx'
        ),
        'wework-ui-transcript-sync-settings': path.resolve(
          __dirname,
          'dsh/transcript-sync/src/settings-section.tsx'
        ),
        'wework-ui-portable-history': path.resolve(
          __dirname,
          'dsh/transcript-sync/src/portable-history-page.tsx'
        ),
        'wework-ui-statusbar': path.resolve(__dirname, 'dsh/ui-core-apps/src/statusbar.tsx'),
        'wework-ui-core-apps': path.resolve(__dirname, 'dsh/ui-core-apps/src/app-surface.tsx'),
        'wework-ui-home-developer': path.resolve(__dirname, 'dsh/ui-home-developer/src/home.tsx'),
        'wework-ui-home-focus': path.resolve(__dirname, 'dsh/ui-home-focus/src/home.tsx'),
        'wework-ui-feedback': path.resolve(__dirname, 'dsh/ui-feedback/src/FeedbackDialogHost.tsx'),
        'wework-ui-conversation-export': path.resolve(
          __dirname,
          'dsh/conversation-export/src/dialog.tsx'
        ),
        'wework-ui-git-board-card-status': path.resolve(
          __dirname,
          'dsh/ui-git/src/board-card-status.tsx'
        ),
        'wework-ui-git-environment-section': path.resolve(
          __dirname,
          'dsh/ui-git/src/environment-section.tsx'
        ),
        'wework-ui-git-project-create-section': path.resolve(
          __dirname,
          'dsh/ui-git/src/project-create-section.tsx'
        ),
        'wework-ui-git-project-work-section': path.resolve(
          __dirname,
          'dsh/ui-git/src/project-work-section.tsx'
        ),
        'wework-ui-git-settings': path.resolve(__dirname, 'dsh/ui-git/src/settings-page.tsx'),
        'wework-ui-git-task-status': path.resolve(__dirname, 'dsh/ui-git/src/task-status.tsx'),
        'wework-ui-git-workspace-menu-section': path.resolve(
          __dirname,
          'dsh/ui-git/src/workspace-menu-section.tsx'
        ),
        'wework-ui-outputs-conversation-summary': path.resolve(
          __dirname,
          'dsh/ui-outputs/src/conversation-summary.tsx'
        ),
        ...internalViteEntries,
        'wework-ui-plugin-center-catalog': path.resolve(
          __dirname,
          'dsh/ui-plugin-center/src/catalog-route.tsx'
        ),
        'wework-ui-plugin-center-create': path.resolve(
          __dirname,
          'dsh/ui-plugin-center/src/create-route.tsx'
        ),
        'wework-ui-plugin-center-management': path.resolve(
          __dirname,
          'dsh/ui-plugin-center/src/management-route.tsx'
        ),
      },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
  server: {
    host: '0.0.0.0',
    proxy: {
      '/wework/api': {
        target: backendProxyTarget,
        changeOrigin: true,
        rewrite: path => path.replace(/^\/wework\/api/, '/api'),
      },
      '/wework/socket.io': {
        target: socketProxyTarget,
        changeOrigin: true,
        ws: true,
        rewrite: path => path.replace(/^\/wework\/socket\.io/, '/socket.io'),
      },
      '/api': {
        target: backendProxyTarget,
        changeOrigin: true,
        ws: true,
      },
      '/socket.io': {
        target: socketProxyTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom', '@blocknote/core'],
    alias: {
      '@xmldom/xmldom': path.resolve(__dirname, './src/lib/browser-dom-parser.ts'),
      '@': path.resolve(__dirname, './src'),
      '@wecode': path.resolve(__dirname, './wecode'),
      '@extensions': extensionsDir,
    },
  },
})
