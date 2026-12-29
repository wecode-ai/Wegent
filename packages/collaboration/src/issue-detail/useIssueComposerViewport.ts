import { useLayoutEffect, useRef } from 'react'
import { scrollContentRoot } from '../readableScrollRequest'
import { findTaskCommentScrollContainer } from './issueActivityScrollController'

/** Reserve the sticky composer's inset for browser focus and scrollIntoView. */
export function useIssueComposerViewport(enabled: boolean) {
  const composerRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const composer = composerRef.current
    if (!enabled || !composer) return
    const viewport = findTaskCommentScrollContainer(composer)
    if (!viewport) return
    const previous = viewport.style.scrollPaddingBottom
    const previousInset = {
      value: viewport.style.getPropertyValue('--task-comment-bar-inset'),
      priority: viewport.style.getPropertyPriority('--task-comment-bar-inset'),
    }
    let group: HTMLElement | null = null
    const update = () => {
      const bounds = viewport.getBoundingClientRect()
      // All requests share one section. Scrolling only needs its outer bounds.
      const requests = group?.getBoundingClientRect()
      const visible = !!requests && requests.bottom > bounds.top && requests.top < bounds.bottom
      const before = window.getComputedStyle(composer)
      const wasSticky = before.position === 'sticky'
      const bottom = Number.parseFloat(before.bottom) || 0
      const footprint = Math.ceil(composer.getBoundingClientRect().height + bottom)
      const oversized = footprint > bounds.height / 2
      // Keep the reply available while reading past the question at the top.
      const overlaps = visible && requests.bottom > bounds.bottom - footprint
      composer.dataset.humanRequestVisible = String(visible)
      composer.dataset.inFlow = String(oversized || overlaps)
      const style = window.getComputedStyle(composer)
      const inset = style.position === 'sticky' ? footprint : 0
      viewport.style.scrollPaddingBottom = inset
        ? `var(--task-comment-focused-scroll-inset, ${inset}px)`
        : previous
      viewport.style.setProperty('--task-comment-bar-inset', `${inset}px`)
      if (oversized && wasSticky) {
        const focused = document.activeElement
        // A failed submission can drop focus before the composer leaves its sticky position.
        const target =
          focused instanceof HTMLElement && composer.contains(focused)
            ? focused
            : composer.querySelector<HTMLElement>('[role="alert"]')
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    const targets = new Set<HTMLElement>()
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement
        if (targets.has(element)) {
          const height = entry.borderBoxSize[0].blockSize
          element.style.setProperty('--task-question-height', `${height}px`)
        }
      }
      update()
    })
    const track = (node: Node, added: boolean) => {
      if (!(node instanceof Element)) return
      const register = (element: HTMLElement) => {
        if (added) {
          if (element.matches(groupSelector)) group = element
          targets.add(element)
          observer.observe(element)
        } else {
          if (group === element) group = null
          targets.delete(element)
          observer.unobserve(element)
          element.style.removeProperty('--task-question-height')
        }
      }
      if (node instanceof HTMLElement && node.matches(questionSelector)) register(node)
      node.querySelectorAll<HTMLElement>(questionSelector).forEach(register)
    }
    track(viewport, true)
    observer.observe(composer)
    observer.observe(viewport)
    // Preceding content can move a question without resizing the question itself.
    observer.observe(scrollContentRoot(composer, viewport))
    const forms = new MutationObserver((records) => {
      const previousGroup = group
      for (const record of records) {
        record.removedNodes.forEach(node => track(node, false))
        record.addedNodes.forEach(node => track(node, true))
      }
      if (previousGroup !== group) update()
    })
    forms.observe(viewport, { childList: true, subtree: true })
    viewport.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    update()
    return () => {
      observer.disconnect()
      forms.disconnect()
      viewport.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      delete composer.dataset.humanRequestVisible
      delete composer.dataset.inFlow
      viewport.style.scrollPaddingBottom = previous
      if (previousInset.value)
        viewport.style.setProperty('--task-comment-bar-inset', previousInset.value, previousInset.priority)
      else viewport.style.removeProperty('--task-comment-bar-inset')
      for (const element of targets) element.style.removeProperty('--task-question-height')
    }
  }, [enabled])
  return composerRef
}

const groupSelector = '.task-detail-human-requests'
const questionSelector = `${groupSelector}, .task-detail-human-request`
