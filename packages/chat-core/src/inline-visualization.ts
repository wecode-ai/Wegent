import { joinDevicePath } from './device-workspace-path'
import type { TurnFileChangeItem, TurnFileChangesSummary } from './runtime'

export const MAX_INLINE_VISUALIZATION_BYTES = 1024 * 1024
export const INITIAL_VISUALIZATION_HEIGHT = 480
export const MIN_VISUALIZATION_HEIGHT = 120
export const MAX_VISUALIZATION_HEIGHT = 1200
export const VISUALIZATION_RESIZE_TYPE = 'wework-inline-visualization-resize'

export function visualizationFrameHeight(height: number) {
  return Math.min(MAX_VISUALIZATION_HEIGHT, Math.max(MIN_VISUALIZATION_HEIGHT, Math.ceil(height)))
}

// Measure the standards-mode body, not the root, whose scrollHeight cannot
// shrink below the current viewport. Overflow inside a scrollable panel stays local.
// Ignore a viewport-height rule echoing the host's own resize (100vh + padding)
// or a height breakpoint cycling between two sizes. Width changes always reflow.
export function visualizationResizeObserver(token: string) {
  return `(()=>{
    const body=document.body;
    let width=innerWidth, viewport=innerHeight, previous=0;
    const report=()=>{
      const measured=Math.ceil(Math.max(body.getBoundingClientRect().height,body.scrollHeight));
      const height=Math.min(${MAX_VISUALIZATION_HEIGHT + 1},Math.max(${MIN_VISUALIZATION_HEIGHT},measured));
      const sameWidth=width===innerWidth;
      // The extra pixel signals overflow. Neither host applies it to the viewport.
      const appliedHeight=Math.min(previous,${MAX_VISUALIZATION_HEIGHT});
      const feedback=sameWidth && viewport!==innerHeight && appliedHeight===innerHeight &&
        (height-innerHeight===innerHeight-viewport || (height===viewport && height<innerHeight));
      width=innerWidth;
      viewport=innerHeight;
      if(sameWidth && previous===height) return;
      previous=height;
      if(feedback) return;
      parent.postMessage({type:${JSON.stringify(VISUALIZATION_RESIZE_TYPE)},token:${JSON.stringify(token)},height},'*');
    };
    new ResizeObserver(report).observe(body);
    addEventListener('resize',report);
    addEventListener('load',report);
    report();
    return report;
  })()`
}

// Codex visualization files are fragments that consume this host contract.
export const CODEX_VISUALIZATION_HOST_STYLES = `
:root {
  color-scheme: light dark;
  --background: light-dark(rgb(255 255 255), rgb(24 24 24));
  --foreground: light-dark(rgb(26 28 31), rgb(255 255 255));
  --card: color-mix(in oklab, var(--foreground) 5%, transparent);
  --card-foreground: var(--foreground);
  --primary: light-dark(rgb(51 156 255), rgb(131 195 255));
  --primary-foreground: light-dark(rgb(255 255 255), rgb(13 13 13));
  --secondary: light-dark(rgb(255 255 255 / 96%), rgb(54 54 54 / 96%));
  --secondary-foreground: var(--foreground);
  --muted: color-mix(in srgb, var(--foreground) 10%, transparent);
  --muted-foreground: light-dark(rgb(26 28 31 / 49.4%), rgb(255 255 255 / 49.8%));
  --accent: light-dark(rgb(229 242 255), rgb(13 39 63));
  --accent-foreground: var(--primary);
  --destructive: light-dark(rgb(226 85 7), rgb(255 133 73));
  --border: light-dark(rgb(26 28 31 / 8%), rgb(255 255 255 / 8.2%));
  --input: light-dark(rgb(26 28 31 / 11.8%), rgb(0 0 0 / 10%));
  --ring: light-dark(rgb(51 156 255), rgb(131 195 255 / 76%));
  --viz-series-1: var(--primary);
  --viz-series-2: light-dark(rgb(243 136 59), rgb(245 154 86));
  --viz-series-3: light-dark(rgb(93 201 119), rgb(116 213 139));
  --viz-series-4: light-dark(rgb(235 119 177), rgb(240 143 192));
  --viz-series-5: light-dark(rgb(155 121 236), rgb(170 145 239));
  --viz-series-6: light-dark(rgb(58 185 177), rgb(90 203 194));
  --font-size-base: 14px;
  --font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}
* { box-sizing: border-box; }
html > body {
  margin: 0;
  padding: 5px;
  color: var(--foreground);
  background: transparent;
  font-family: var(--font-sans);
  font-size: var(--font-size-base);
  line-height: 1.5;
}
h1, h2, h3, h4, h5, h6, p { margin-block: 0; }
h1 { font-size: calc(var(--font-size-base) * 1.7142857143); font-weight: 500; line-height: 1.25; }
h2 { font-size: calc(var(--font-size-base) * 1.4285714286); font-weight: 500; line-height: 1.25; }
h3, h4, h5, h6 { font-size: calc(var(--font-size-base) * 1.2857142857); font-weight: 500; line-height: 1.3; }
.text-small { font-size: calc(var(--font-size-base) * 0.8571428571); line-height: 1.3333333333; }
.text-muted { color: var(--muted-foreground); }
`

export function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

// Legacy references only. Index an immutable change list once, and retain no
// paths after its owner is gone. A duplicate basename is not a unique match.
const changeIndexes = new WeakMap<
  TurnFileChangeItem[],
  {
    byPath: Map<string, TurnFileChangeItem>
    byName: Map<string, TurnFileChangeItem | null>
  }
>()

function visualizationChanges(files: TurnFileChangeItem[]) {
  const existing = changeIndexes.get(files)
  if (existing) return existing
  const byPath = new Map<string, TurnFileChangeItem>()
  const byName = new Map<string, TurnFileChangeItem | null>()
  for (const change of files) {
    if (!/\.(?:html?|xhtml)$/i.test(change.path)) continue
    const path = change.path.replace(/\\/g, '/')
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!byPath.has(path)) byPath.set(path, change)
    byName.set(name, byName.has(name) ? null : change)
  }
  const index = { byPath, byName }
  changeIndexes.set(files, index)
  return index
}

export function resolveVisualizationPath(
  file: string,
  fileChanges?: TurnFileChangesSummary
): string | null {
  if (isAbsoluteVisualizationPath(file)) return file
  if (!fileChanges || fileChanges.status !== 'active') return null
  const normalized = file.replace(/\\/g, '/')
  const { byPath, byName } = visualizationChanges(fileChanges.files)
  const matchingFile = byPath.get(normalized) ?? byName.get(normalized)
  if (!matchingFile || matchingFile.change_type === 'deleted') return null

  try {
    return joinDevicePath(fileChanges.workspace_path, matchingFile.path)
  } catch {
    return null
  }
}

function isAbsoluteVisualizationPath(file: string): boolean {
  const normalized = file.trim().replace(/\\/g, '/')
  return normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)
}
