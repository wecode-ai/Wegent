/** A borderless element at device pixel ratio 1. */
export function resizeObserverEntry(
  target: Element,
  inlineSize: number,
  blockSize: number
): ResizeObserverEntry {
  const size = [{ inlineSize, blockSize }]
  return {
    target,
    contentRect: new DOMRect(0, 0, inlineSize, blockSize),
    borderBoxSize: size,
    contentBoxSize: size,
    devicePixelContentBoxSize: size,
  }
}
