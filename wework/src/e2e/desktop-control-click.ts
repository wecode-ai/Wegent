import type { DesktopControlCommand } from '@/extensions/desktop-control-contract'

interface ControlElements {
  find(selector: string): HTMLElement[]
  visible(element: HTMLElement): boolean
  enabled(element: HTMLElement): boolean
  waitForTick(): Promise<void>
}

export async function clickDescendantInElementWithText(
  command: DesktopControlCommand,
  timeoutMs: number,
  elements: ControlElements
): Promise<string> {
  const { selector, text, exactText } = command
  const targetSelector = command.target?.trim()
  if (!targetSelector) throw new Error('clickDescendantInElementWithText requires target')
  const expected = exactText && new Set(exactText.oneOf)
  if (exactText ? !expected?.size || !exactText.selector.trim() : !text) {
    throw new Error('clickDescendantInElementWithText requires text or exact label choices')
  }
  const visible = (element: HTMLElement) => !command.visible || elements.visible(element)
  const description = exactText ? JSON.stringify(exactText.oneOf) : `"${text}"`
  let lastFailure = `Unable to find selector "${selector}" containing ${description}`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let matched: string | undefined
    const container = elements.find(selector).find(element => {
      if (!visible(element)) return false
      if (!exactText) return text && element.textContent?.includes(text)
      const label = element.querySelector<HTMLElement>(exactText.selector)
      if (!label || !visible(label)) return false
      matched = label.textContent?.trim()
      return matched && expected?.has(matched)
    })
    if (container) {
      const target = container.querySelector<HTMLElement>(targetSelector)
      const descendant = `Descendant "${targetSelector}" inside "${selector}"`
      if (!target) lastFailure = `${descendant} is missing`
      else if (!visible(target)) lastFailure = `${descendant} is hidden`
      else if (!elements.enabled(target)) lastFailure = `${descendant} is disabled`
      else {
        // Capture the exact label before the click can replace the active card.
        target.scrollIntoView({ block: 'center', inline: 'nearest' })
        target.click()
        return matched ?? target.textContent?.trim() ?? ''
      }
    }
    await elements.waitForTick()
  }
  throw new Error(lastFailure)
}
