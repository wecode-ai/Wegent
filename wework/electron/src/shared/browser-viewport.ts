export const BROWSER_DEVICE_MIN_WIDTH = 240
export const BROWSER_DEVICE_MIN_HEIGHT = 160
export const BROWSER_DEVICE_MAX_DIMENSION = 4096

export interface BrowserViewportSize {
  width: number
  height: number
}

export interface BrowserViewportResizeRequest {
  id: string
  label: string
  nativeLabel: string
  size: BrowserViewportSize | null
}

export class BrowserViewportResizeSupersededError extends Error {
  constructor() {
    super('Browser viewport resize was superseded')
  }
}
