export function createComposerChipLabel(chip: HTMLElement, title: string): HTMLSpanElement {
  chip.title = title
  chip.setAttribute('aria-label', title)
  const label = document.createElement('span')
  label.className = 'composer-mention-label'
  appendChipTitle(label, title)
  return label
}

// Bound layout work even for pasted titles far longer than the 18em chip.
const TITLE_EDGE_LIMIT = 64
let titleSegmenter: Intl.Segmenter | undefined

function appendChipTitle(label: HTMLElement, title: string): void {
  titleSegmenter ??= new Intl.Segmenter()
  const segments = titleSegmenter.segment(title)
  const middle = Math.floor(title.length / 2)
  const split = segments.containing(Math.min(middle, TITLE_EDGE_LIMIT))
  if (!split || split.segment.length === title.length) {
    label.textContent = title
    return
  }

  const startEnd = split.index || split.segment.length
  const endStart = Math.max(
    startEnd,
    segments.containing(title.length - TITLE_EDGE_LIMIT)?.index ?? 0,
  )
  const start = document.createElement('span')
  start.className = 'composer-chip-title-start'
  start.textContent = title.slice(0, startEnd)
  label.append(start)
  if (endStart > startEnd) {
    const middleText = document.createElement('span')
    middleText.className = 'composer-chip-title-middle'
    middleText.textContent = title.slice(startEnd, endStart)
    label.append(middleText)
  }
  const end = document.createElement('span')
  end.className = 'composer-chip-title-end'
  const text = document.createElement('bdi')
  text.textContent = title.slice(endStart)
  end.append(text)
  label.append(end)
}
