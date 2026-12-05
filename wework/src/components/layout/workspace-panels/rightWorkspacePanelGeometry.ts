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
  fill: FillMode = 'backwards'
) {
  const effect = transition.effect
  if (typeof KeyframeEffect === 'undefined' || !(effect instanceof KeyframeEffect)) return null
  const animation = target.animate(keyframes ?? effect.getKeyframes(), {
    ...effect.getTiming(),
    fill,
  })
  let current = true
  const align = () => {
    if (current && animation.playState !== 'idle' && transition.startTime !== null) {
      animation.startTime = transition.startTime
    }
  }
  align()
  void transition.ready.then(align, () => {})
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
  const viewport = motion?.parentElement?.getBoundingClientRect() ?? null
  if (!motion || !viewport) return { bounds, viewport }
  const motionBounds = motion.getBoundingClientRect()
  const layoutPixel = (value: number) => Math.round(value * 64) / 64
  return {
    bounds: new DOMRect(
      layoutPixel(bounds.left + viewport.left - motionBounds.left),
      layoutPixel(bounds.top + viewport.top - motionBounds.top),
      layoutPixel(bounds.width),
      layoutPixel(bounds.height)
    ),
    viewport,
  }
}

export function readRightWorkspacePanelLayoutRect(element: HTMLElement) {
  return readRightWorkspacePanelGeometry(element).bounds
}
