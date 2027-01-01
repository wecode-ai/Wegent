import { execFileSync } from 'node:child_process'
import { rolldown } from 'rolldown'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
if (process.platform === 'darwin') {
  const arch = process.env.WEWORK_RELEASE_ARCH?.trim() || process.arch
  if (arch !== 'arm64' && arch !== 'x64') throw new Error('Unsupported macOS architecture')
  const resources = resolve(root, 'resources')
  await mkdir(resources, { recursive: true })
  execFileSync('xcrun', [
    'swiftc',
    '-O',
    '-target',
    (arch === 'x64' ? 'x86_64' : 'arm64') + '-apple-macosx12.0',
    resolve(root, 'src/host/open-panel.swift'),
    '-o',
    resolve(resources, 'wework-open-panel'),
  ])
}
// Sandboxed preloads cannot require adjacent modules. Bundle only the client and its pure helpers.
const annotationLocales = {}
const feedback = JSON.parse(
  await readFile(resolve(root, '../../shared/rust/protocol/src/feedback.json'), 'utf8')
)
const reviewLabels = new Set([
  ...Object.keys(feedback.profiles).map(id => 'assistant_schedule_native_profile_' + id),
  ...Object.keys(feedback.messages.review.title).map(
    id => 'assistant_schedule_native_locale_' + id
  ),
])
// Native decisions consume the same immutable translations as the workbench.
for (const language of ['en', 'zh-CN']) {
  const { workbench } = JSON.parse(
    await readFile(resolve(root, `../src/i18n/locales/${language}/common.json`), 'utf8')
  )
  for (const key of reviewLabels) {
    if (typeof workbench[key] !== 'string' || !workbench[key].trim()) {
      throw new Error(`Missing ${language} review label for ${key}`)
    }
  }
  const labels = {}
  for (const [key, value] of Object.entries(workbench)) {
    if (key.startsWith('browser_editor_')) labels[key.slice('browser_editor_'.length)] = value
    if (key.startsWith('browser_annotation_adjustment_'))
      labels[key.slice('browser_annotation_'.length)] = value
  }
  annotationLocales[language] = labels
  const copy = Object.fromEntries(
    Object.entries(workbench).filter(
      ([key]) =>
        key === 'browser_password_auth_reason' ||
        key.startsWith('browser_ext_') ||
        key.startsWith('browser_perm_') ||
        key.startsWith('browser_device_request_') ||
        (key.startsWith('assistant_schedule_native_') &&
          (!/^assistant_schedule_native_(profile|locale)_/.test(key) || reviewLabels.has(key))) ||
        key.startsWith('core_dsh_plugins_') ||
        key.startsWith('feedback_submit_native_') ||
        key.startsWith('cloud_identity_') ||
        key.startsWith('computer_use_panel_') ||
        key.startsWith('component_cache_') ||
        key === 'close_dialog' ||
        key === 'feedback_submit' ||
        key === 'cancel'
    )
  )
  copy.computer_use_panel_guide_locale = language
  await mkdir(resolve(root, 'dist/locales'), { recursive: true })
  await writeFile(resolve(root, `dist/locales/${language}.json`), JSON.stringify(copy))
}
await cp(
  resolve(root, 'src/feedback-confirmation.html'),
  resolve(root, 'dist/feedback-confirmation.html')
)
// These isolated pages do not load the renderer stylesheet. Inline only the shared type scale.
const desktopText = await readFile(resolve(root, '../src/styles/desktop-text.css'), 'utf8')
for (const page of ['computer-use-panel.html', 'computer-use-guide.html']) {
  const html = await readFile(resolve(root, 'src', page), 'utf8')
  await writeFile(
    resolve(root, 'dist', page),
    html.replace('<style>', () => '<style>\n' + desktopText)
  )
}
const annotationPreload = await rolldown({
  input: resolve(root, 'src/browser-annotation-preload.cts'),
  platform: 'node',
  external: ['electron'],
})
try {
  await annotationPreload.write({
    format: 'cjs',
    intro: 'const __BROWSER_ANNOTATION_COPY__=' + JSON.stringify(annotationLocales) + ';',
    file: resolve(root, 'dist/browser-annotation-preload.cjs'),
  })
} finally {
  await annotationPreload.close()
}
await mkdir(resolve(root, 'dist/runtime'), { recursive: true })
await cp(
  resolve(root, 'src/runtime/component-content-hash-runtime.mjs'),
  resolve(root, 'dist/runtime/component-content-hash-runtime.mjs')
)
await cp(
  resolve(root, 'src/runtime/legacy-release-layout.mjs'),
  resolve(root, 'dist/runtime/legacy-release-layout.mjs')
)
await cp(
  resolve(root, 'src/runtime/legacy-dsh-browser-auth.cjs'),
  resolve(root, 'dist/runtime/legacy-dsh-browser-auth.cjs')
)
await cp(
  resolve(root, 'src/runtime/upgrade-policy.mjs'),
  resolve(root, 'dist/runtime/upgrade-policy.mjs')
)
await cp(
  resolve(root, 'src/runtime/release-block-map.mjs'),
  resolve(root, 'dist/runtime/release-block-map.mjs')
)
await cp(
  resolve(root, 'src/runtime/release-preparation-progress.mjs'),
  resolve(root, 'dist/runtime/release-preparation-progress.mjs')
)
await mkdir(resolve(root, 'dist/shell'), { recursive: true })
await cp(resolve(root, 'src/shell'), resolve(root, 'dist/shell'), {
  recursive: true,
})
await cp(
  resolve(root, '../../packages/collaboration/src/controls/offline-actions.css'),
  resolve(root, 'dist/shell/offline-actions.css')
)
await mkdir(resolve(root, 'dist/host/browser-runtime'), { recursive: true })
await cp(
  resolve(root, '../dsh/electron-host/json-line-reader.js'),
  resolve(root, 'dist/host/json-line-reader.mjs')
)
await cp(
  resolve(root, '../dsh/transcript-sync/portable-segment.js'),
  resolve(root, 'dist/host/portable-segment.mjs')
)
await cp(
  resolve(root, 'src/host/macos-quit-workaround.mjs'),
  resolve(root, 'dist/host/macos-quit-workaround.mjs')
)
await cp(
  resolve(root, 'src/host/browser-runtime/embedded_browser_inspect.js'),
  resolve(root, 'dist/host/browser-runtime/embedded_browser_inspect.js')
)
await cp(
  resolve(root, 'src/host/browser-runtime/embedded_browser_resources.js'),
  resolve(root, 'dist/host/browser-runtime/embedded_browser_resources.js')
)
await cp(
  resolve(root, 'src/host/browser-runtime/embedded_browser_action.js'),
  resolve(root, 'dist/host/browser-runtime/embedded_browser_action.js')
)
await cp(
  resolve(root, 'src/host/browser-runtime/embedded_browser_visibility.js'),
  resolve(root, 'dist/host/browser-runtime/embedded_browser_visibility.js')
)
await cp(
  resolve(root, 'src/host/browser-runtime/embedded_browser_wait.js'),
  resolve(root, 'dist/host/browser-runtime/embedded_browser_wait.js')
)
await mkdir(resolve(root, 'dist/cli'), { recursive: true })
await cp(resolve(root, 'src/cli/wework-cli.mjs'), resolve(root, 'dist/cli/wework-cli.mjs'))
const internalSurfaceManifest = resolve(root, '../wecode/electron/isolated-surfaces.json')
const packagedSurfaceManifest = resolve(root, 'dist/isolated-surfaces.json')
await rm(packagedSurfaceManifest, { force: true })
if (existsSync(internalSurfaceManifest)) {
  await cp(internalSurfaceManifest, packagedSurfaceManifest)
}
