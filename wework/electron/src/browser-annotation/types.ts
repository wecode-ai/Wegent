import type {
  BrowserElementAnchor as ElementAnchor,
  BrowserTextAnchor,
  BrowserAnnotationRect as Rect,
  BrowserDesignChange as DesignChange,
} from '../vendor/chat-core/browser-annotation.js'
export type { ElementAnchor, Rect, DesignChange }
export type TextAnchor = BrowserTextAnchor & { selector: string; textId: string }
export type Anchor = ElementAnchor | TextAnchor
export interface RuntimeComment {
  id: string
  number: number
  anchor: Anchor
  designChanges: DesignChange[]
  textChange?: { before: string; after: string } | null
}

export interface RuntimeDraft {
  label: string
  commentId: string | null
  anchor: Anchor
  comment: string
  designChanges: DesignChange[]
  designValues: Record<string, string>
  textChange: { before: string; after: string } | null
  screenshotState: 'capturing' | 'ready' | 'failed'
}

export interface RuntimeState {
  mode: 'off' | 'quick' | 'batch'
  draft: RuntimeDraft | null
  comments: RuntimeComment[]
  originalView: boolean
  locale?: string
  allowSiteSuggestions?: boolean
}

export interface RuntimeCommand {
  type: 'sync'
  state?: RuntimeState
  point?: { x: number; y: number } | null
  renderRequestId?: number | null
}

export const DESIGN_PROPERTIES = [
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'background-color',
  'opacity',
  'border-radius',
  'border-color',
  'border-width',
  'width',
  'height',
  'padding',
  'margin',
  'display',
  'flex-direction',
  'justify-content',
  'align-items',
  'flex-wrap',
  'gap',
  'row-gap',
  'column-gap',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
] as const
