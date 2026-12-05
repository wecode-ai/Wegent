export const RIGHT_PANEL_TRANSITION_FALLBACK_MS = 900

export function findRightWorkspacePanelMotion(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>('[data-testid="right-workspace-panel-motion"]')
}

export function getPanelSlideTransition(element: HTMLElement): CSSTransition | undefined {
  if (typeof CSSTransition === 'undefined') return undefined
  return element
    .getAnimations?.()
    .find(
      (animation): animation is CSSTransition =>
        animation instanceof CSSTransition &&
        (animation.transitionProperty === '--right-panel-w' ||
          animation.transitionProperty === 'width' ||
          animation.transitionProperty === 'transform') &&
        animation.playState !== 'finished' &&
        animation.playState !== 'idle'
    )
}

export function findPanelSlideTransition(element: HTMLElement): CSSTransition | undefined {
  const direct = getPanelSlideTransition(element)
  if (direct) return direct
  const host = element.closest<HTMLElement>('[data-right-panel-motion-host]')
  return host ? getPanelSlideTransition(host) : undefined
}

/** Copy a CSS transition onto a separately composited surface using its exact timeline. */
export function mirrorPanelSlide(
  target: HTMLElement,
  transition: CSSTransition,
  keyframes?: Keyframe[],
  fill: FillMode = 'backwards',
  shareStartTime = true
) {
  const effect = transition.effect
  if (typeof KeyframeEffect === 'undefined' || !(effect instanceof KeyframeEffect)) return null
  const baseTiming = effect.getTiming()
  const timing = { ...baseTiming, fill }
  if (!shareStartTime) {
    const duration = typeof baseTiming.duration === 'number' ? baseTiming.duration : 0
    const elapsed =
      typeof transition.currentTime === 'number' && Number.isFinite(transition.currentTime)
        ? Math.max(0, transition.currentTime)
        : 0
    timing.duration = Math.max(0, duration - elapsed)
    timing.delay = 0
  }
  const animation = target.animate(keyframes ?? effect.getKeyframes(), timing)
  let current = true
  const align = () => {
    if (
      shareStartTime &&
      current &&
      animation.playState !== 'idle' &&
      transition.startTime !== null
    ) {
      animation.startTime = transition.startTime
    }
  }
  align()
  if (shareStartTime) void transition.ready.then(align, () => {})
  return {
    animation,
    cancel() {
      current = false
      animation.cancel()
    },
  }
}

/** Native browser layout uses the final viewport coordinates during visual motion. */
export function readRightWorkspacePanelGeometry(element: HTMLElement) {
  const bounds = element.getBoundingClientRect()
  const motion = findRightWorkspacePanelMotion(element)
  const shell = motion?.parentElement ?? null
  const viewport = shell?.getBoundingClientRect() ?? null
  if (!motion || !shell || !viewport) return { bounds, viewport }
  const motionBounds = motion.getBoundingClientRect()
  const layoutPixel = (value: number) => Math.round(value * 64) / 64
  return {
    bounds: new DOMRect(
      layoutPixel(bounds.left + viewport.left + shell.clientLeft - motionBounds.left),
      layoutPixel(bounds.top + viewport.top + shell.clientTop - motionBounds.top),
      layoutPixel(bounds.width),
      layoutPixel(bounds.height)
    ),
    viewport,
  }
}

export function readRightWorkspacePanelLayoutRect(element: HTMLElement) {
  return readRightWorkspacePanelGeometry(element).bounds
}
