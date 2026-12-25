import type { WebFrameMain } from 'electron'

export interface NativeContextMenuParams {
  editFlags?: {
    canCopy: boolean
    canCut: boolean
    canDelete: boolean
    canPaste: boolean
    canRedo: boolean
    canSelectAll: boolean
    canUndo: boolean
  }
  frame?: WebFrameMain | null
  isEditable?: boolean
  linkURL?: string
  mediaType: string
  pageURL?: string
  selectionText: string
  srcURL?: string
  x: number
  y: number
}

export interface ImageContext {
  filename: string
  localPath: string | null
  sourceUrl: string
}

export interface NativeContextMenuContents {
  copy: () => void
  copyImageAt: (x: number, y: number) => void
  cut: () => void
  delete: () => void
  downloadURL: (url: string) => void
  on: (
    event: 'context-menu',
    listener: (event: unknown, params: NativeContextMenuParams) => void
  ) => void
  paste: () => void
  redo: () => void
  selectAll: () => void
  undo: () => void
}

export interface NativeContextMenu {
  popup: (options?: { frame?: WebFrameMain }) => void
}

export interface NativeContextMenuItem {
  click?: () => void
  enabled?: boolean
  label?: string
  type?: 'separator'
}

export interface NativeContextMenuActions {
  copyLink: (url: string) => void
  copyPath: (path: string) => void
  getState: () => NativeContextMenuState
  goBack: () => void
  goForward: () => void
  inspect: (x: number, y: number) => void
  openExternal: (url: string) => void
  openImage: (image: ImageContext) => Promise<void>
  prepareDraftImage?: (sourceUrl: string) => () => void
  openLinkInNewWindow?: (url: string) => void
  openLinkInNewTab: (url: string) => void
  printPage?: () => Promise<void> | void
  reloadPage: () => void
  reportError: (action: string, error: unknown) => void
  requestAnnotation?: (mode: 'quick' | 'batch', x: number, y: number) => void
  resolveImageContext: (params: NativeContextMenuParams) => Promise<ImageContext | null>
  savePageAs?: () => Promise<void> | void
  saveUrlAs?: (url: string) => void
  showItemInFolder: (path: string) => void
}

export interface NativeContextMenuState {
  canGoBack: boolean
  canGoForward: boolean
  canReload?: boolean
  pageUrl?: string
}

export type NativeContextMenuMode = 'app' | 'browser'

interface NativeContextMenuLabels {
  annotate: string
  back: string
  copy: string
  attachImage: string
  copyImage: string
  copyImageAddress: string
  copyLink: string
  copyPath: string
  cut: string
  delete: string
  forward: string
  inspect: string
  openExternalBrowser: string
  openImage: string
  openImageInNewTab: string
  openLinkInNewWindow: string
  openLinkInNewTab: string
  paste: string
  print: string
  quickAnnotate: string
  redo: string
  reload: string
  saveImageAs: string
  saveLinkAs: string
  savePageAs: string
  searchWeb: (preview: string) => string
  selectAll: string
  showItemInFolder: string
  undo: string
  viewPageSource: string
}

const ZH_CN_LABELS: NativeContextMenuLabels = {
  annotate: '评论',
  back: '返回',
  copy: '复制',
  attachImage: '添加图片到对话草稿',
  copyImage: '复制图片',
  copyImageAddress: '复制图片地址',
  copyLink: '复制链接地址',
  copyPath: '复制文件路径',
  cut: '剪切',
  delete: '删除',
  forward: '前进',
  inspect: '检查',
  openExternalBrowser: '在外部浏览器中打开',
  openImage: '在系统默认应用中打开',
  openImageInNewTab: '在新标签页中打开图片',
  openLinkInNewWindow: '在新窗口中打开链接',
  openLinkInNewTab: '在新标签页中打开链接',
  paste: '粘贴',
  print: '打印...',
  quickAnnotate: '快速评论',
  redo: '重做',
  reload: '重新加载',
  saveImageAs: '图片存储为...',
  saveLinkAs: '链接存储为...',
  savePageAs: '网页存储为...',
  searchWeb: preview => `使用 Google 搜索“${preview}”`,
  selectAll: '全选',
  showItemInFolder: '在 Finder / 文件资源管理器中显示',
  undo: '撤销',
  viewPageSource: '查看网页源代码',
}

const EN_LABELS: NativeContextMenuLabels = {
  annotate: 'Annotate',
  back: 'Back',
  copy: 'Copy',
  attachImage: 'Add Image to Draft',
  copyImage: 'Copy Image',
  copyImageAddress: 'Copy Image Address',
  copyLink: 'Copy Link Address',
  copyPath: 'Copy File Path',
  cut: 'Cut',
  delete: 'Delete',
  forward: 'Forward',
  inspect: 'Inspect',
  openExternalBrowser: 'Open in External Browser',
  openImage: 'Open in Default Application',
  openImageInNewTab: 'Open Image in New Tab',
  openLinkInNewWindow: 'Open Link in New Window',
  openLinkInNewTab: 'Open Link in New Tab',
  paste: 'Paste',
  print: 'Print...',
  quickAnnotate: 'Quick annotate',
  redo: 'Redo',
  reload: 'Reload',
  saveImageAs: 'Save Image As...',
  saveLinkAs: 'Save Link As...',
  savePageAs: 'Save Page As...',
  searchWeb: preview => `Search Google for "${preview}"`,
  selectAll: 'Select All',
  showItemInFolder: 'Show in Finder / File Explorer',
  undo: 'Undo',
  viewPageSource: 'View Page Source',
}

function labelsForLanguage(language: string): NativeContextMenuLabels {
  return language.trim().toLowerCase().startsWith('zh') ? ZH_CN_LABELS : EN_LABELS
}

function runAsyncAction(
  action: string,
  operation: () => Promise<void>,
  reportError: NativeContextMenuActions['reportError']
): void {
  void operation().catch(error => reportError(action, error))
}

function externalUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

function cleanWebPageUrl(value: string | null | undefined): string | null {
  const safe = externalUrl(value)
  if (!safe) return null
  try {
    const parsed = new URL(safe)
    if (parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function viewSourceUrl(value: string | null | undefined): string | null {
  const safe = cleanWebPageUrl(value)
  return safe ? `view-source:${safe}` : null
}

const MAX_SEARCH_PREVIEW_CHARS = 24

function formatSelectionPreview(selectionText: string): string {
  const normalized = selectionText.trim().replace(/\s+/g, ' ')
  return normalized.length > MAX_SEARCH_PREVIEW_CHARS
    ? `${normalized.slice(0, MAX_SEARCH_PREVIEW_CHARS)}…`
    : normalized
}

function webSearchUrl(selectionText: string): string {
  return `https://www.google.com/search?${new URLSearchParams({ q: selectionText.trim() })}`
}

function searchSelectionMenuItem(
  selectionText: string,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels
): NativeContextMenuItem {
  return {
    label: labels.searchWeb(formatSelectionPreview(selectionText)),
    click: () => actions.openLinkInNewTab(webSearchUrl(selectionText)),
  }
}

function withSeparators(groups: NativeContextMenuItem[][]): NativeContextMenuItem[] {
  const items: NativeContextMenuItem[] = []
  for (const group of groups) {
    if (group.length === 0) continue
    if (items.length > 0) items.push({ type: 'separator' })
    items.push(...group)
  }
  return items
}

function linkMenuGroup(
  url: string,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels
): NativeContextMenuItem[] {
  return [
    {
      label: labels.openLinkInNewTab,
      click: () => actions.openLinkInNewTab(url),
    },
    ...(actions.openLinkInNewWindow
      ? [{ label: labels.openLinkInNewWindow, click: () => actions.openLinkInNewWindow?.(url) }]
      : []),
    {
      label: labels.openExternalBrowser,
      click: () => actions.openExternal(url),
    },
  ]
}

// Plain label items instead of native roles: macOS appends system "Services"
// and "Auto Fill" items to menus built from edit roles.
function copyMenuItem(
  contents: NativeContextMenuContents,
  labels: NativeContextMenuLabels,
  enabled = true
): NativeContextMenuItem {
  return { label: labels.copy, enabled, click: () => contents.copy() }
}

function inspectMenuGroup(
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels,
  params: NativeContextMenuParams
): NativeContextMenuItem[] {
  return [{ label: labels.inspect, click: () => actions.inspect(params.x, params.y) }]
}

function editMenuItems(
  contents: NativeContextMenuContents,
  params: NativeContextMenuParams,
  labels: NativeContextMenuLabels,
  full: boolean
): NativeContextMenuItem[] {
  const editFlags = params.editFlags
  const cutCopyPaste: NativeContextMenuItem[] = [
    { label: labels.cut, enabled: editFlags?.canCut, click: () => contents.cut() },
    copyMenuItem(contents, labels, editFlags?.canCopy ?? true),
    { label: labels.paste, enabled: editFlags?.canPaste, click: () => contents.paste() },
  ]
  if (!full) return cutCopyPaste
  return [
    { label: labels.undo, enabled: editFlags?.canUndo, click: () => contents.undo() },
    { label: labels.redo, enabled: editFlags?.canRedo, click: () => contents.redo() },
    { type: 'separator' },
    ...cutCopyPaste,
    { label: labels.delete, enabled: editFlags?.canDelete, click: () => contents.delete() },
    { type: 'separator' },
    {
      label: labels.selectAll,
      enabled: editFlags?.canSelectAll,
      click: () => contents.selectAll(),
    },
  ]
}

function browserImageMenuItems(
  contents: NativeContextMenuContents,
  params: NativeContextMenuParams,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels
): NativeContextMenuItem[] {
  const sourceUrl = externalUrl(params.srcURL)
  const items: NativeContextMenuItem[] = []
  if (
    actions.prepareDraftImage &&
    params.srcURL &&
    /^(https?:|data:image\/|blob:)/i.test(params.srcURL)
  ) {
    items.push({ label: labels.attachImage, click: actions.prepareDraftImage(params.srcURL) })
  }
  if (sourceUrl) {
    items.push(
      {
        label: labels.openImageInNewTab,
        click: () => actions.openLinkInNewTab(sourceUrl),
      },
      {
        label: labels.saveImageAs,
        click: () =>
          actions.saveUrlAs ? actions.saveUrlAs(sourceUrl) : contents.downloadURL(sourceUrl),
      }
    )
  }
  items.push({
    label: labels.copyImage,
    click: () => contents.copyImageAt(params.x, params.y),
  })
  if (sourceUrl) {
    items.push({
      label: labels.copyImageAddress,
      click: () => actions.copyLink(sourceUrl),
    })
  }
  return items
}

async function legacyImageMenuGroup(
  contents: NativeContextMenuContents,
  params: NativeContextMenuParams,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels
): Promise<NativeContextMenuItem[]> {
  const image = await actions.resolveImageContext(params)
  if (!image) return []

  const items: NativeContextMenuItem[] = [
    {
      label: labels.copyImage,
      click: () => contents.copyImageAt(params.x, params.y),
    },
    {
      label: labels.openImage,
      click: () =>
        runAsyncAction('open-image', () => actions.openImage(image), actions.reportError),
    },
  ]
  if (image.localPath) {
    const localPath = image.localPath
    items.push(
      { type: 'separator' },
      {
        label: labels.showItemInFolder,
        click: () => actions.showItemInFolder(localPath),
      },
      {
        label: labels.copyPath,
        click: () => actions.copyPath(localPath),
      }
    )
  }
  return items
}

function showBrowserContextMenu(
  contents: NativeContextMenuContents,
  params: NativeContextMenuParams,
  buildMenu: (items: NativeContextMenuItem[]) => NativeContextMenu,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels
): void {
  const frame = params.frame ?? undefined
  const linkUrl = externalUrl(params.linkURL)
  const isImage = params.mediaType === 'image'
  const hasSelection = params.selectionText.trim().length > 0

  const groups: NativeContextMenuItem[][] = []
  if (actions.requestAnnotation) {
    const requestAnnotation = actions.requestAnnotation
    groups.push([
      {
        label: labels.quickAnnotate,
        click: () => requestAnnotation('quick', params.x, params.y),
      },
      {
        label: labels.annotate,
        click: () => requestAnnotation('batch', params.x, params.y),
      },
    ])
  }
  if (linkUrl) {
    groups.push(linkMenuGroup(linkUrl, actions, labels))
    const copyGroup: NativeContextMenuItem[] = [
      { label: labels.copyLink, click: () => actions.copyLink(linkUrl) },
    ]
    if (hasSelection) {
      copyGroup.push(
        copyMenuItem(contents, labels),
        searchSelectionMenuItem(params.selectionText, actions, labels)
      )
    }
    groups.push(copyGroup)
    groups.push([
      {
        label: labels.saveLinkAs,
        click: () =>
          actions.saveUrlAs ? actions.saveUrlAs(linkUrl) : contents.downloadURL(linkUrl),
      },
    ])
    if (isImage) {
      groups.push(browserImageMenuItems(contents, params, actions, labels))
    }
    groups.push(inspectMenuGroup(actions, labels, params))
  } else if (isImage) {
    groups.push(browserImageMenuItems(contents, params, actions, labels))
    groups.push(inspectMenuGroup(actions, labels, params))
  } else if (hasSelection) {
    groups.push([
      copyMenuItem(contents, labels),
      searchSelectionMenuItem(params.selectionText, actions, labels),
    ])
    groups.push(inspectMenuGroup(actions, labels, params))
  } else {
    const state = actions.getState()
    const pageUrl = params.pageURL || state.pageUrl
    const webPageUrl = cleanWebPageUrl(pageUrl)
    const sourceUrl = viewSourceUrl(pageUrl)
    groups.push([
      { label: labels.back, enabled: state.canGoBack, click: () => actions.goBack() },
      { label: labels.forward, enabled: state.canGoForward, click: () => actions.goForward() },
      {
        label: labels.reload,
        ...(state.canReload !== undefined ? { enabled: state.canReload } : {}),
        click: () => actions.reloadPage(),
      },
    ])
    const pageActions: NativeContextMenuItem[] = []
    if (actions.savePageAs && webPageUrl) {
      const savePageAs = actions.savePageAs
      pageActions.push({
        label: labels.savePageAs,
        click: () =>
          runAsyncAction(
            'save-page-as',
            async () => {
              await savePageAs()
            },
            actions.reportError
          ),
      })
    }
    if (actions.printPage && state.canReload !== false && (webPageUrl || pageUrl)) {
      const printPage = actions.printPage
      pageActions.push({
        label: labels.print,
        click: () =>
          runAsyncAction(
            'print-page',
            async () => {
              await printPage()
            },
            actions.reportError
          ),
      })
    }
    if (pageActions.length > 0) groups.push(pageActions)
    const developerGroup: NativeContextMenuItem[] = []
    if (sourceUrl) {
      developerGroup.push({
        label: labels.viewPageSource,
        click: () => actions.openLinkInNewTab(sourceUrl),
      })
    }
    developerGroup.push(...inspectMenuGroup(actions, labels, params))
    groups.push(developerGroup)
  }

  const items = withSeparators(groups)
  if (items.length === 0) return
  buildMenu(items).popup({ frame })
}

async function showContextMenu(
  contents: NativeContextMenuContents,
  params: NativeContextMenuParams,
  buildMenu: (items: NativeContextMenuItem[]) => NativeContextMenu,
  actions: NativeContextMenuActions,
  labels: NativeContextMenuLabels,
  mode: NativeContextMenuMode
): Promise<void> {
  const frame = params.frame ?? undefined
  if (params.isEditable) {
    const full = mode === 'app'
    const groups: NativeContextMenuItem[][] = [editMenuItems(contents, params, labels, full)]
    if (!full) {
      if (params.selectionText.trim().length > 0) {
        groups.push([searchSelectionMenuItem(params.selectionText, actions, labels)])
      }
      groups.push(inspectMenuGroup(actions, labels, params))
    }
    buildMenu(withSeparators(groups)).popup({ frame })
    return
  }

  if (mode === 'browser') {
    showBrowserContextMenu(contents, params, buildMenu, actions, labels)
    return
  }

  if (params.mediaType === 'image') {
    const items = await legacyImageMenuGroup(contents, params, actions, labels)
    if (items.length === 0) return
    buildMenu(items).popup()
    return
  }

  if (!params.selectionText.trim()) return
  buildMenu([copyMenuItem(contents, labels)]).popup({ frame })
}

export function installNativeContextMenu(
  contents: NativeContextMenuContents,
  buildMenu: (items: NativeContextMenuItem[]) => NativeContextMenu,
  actions: NativeContextMenuActions,
  language: string,
  mode: NativeContextMenuMode = 'app'
): void {
  const labels = labelsForLanguage(language)
  contents.on('context-menu', (_event, params) => {
    void showContextMenu(contents, params, buildMenu, actions, labels, mode).catch(error =>
      actions.reportError('show-context-menu', error)
    )
  })
}
