import { elementOf } from '@ui-sdk/core/observe'
import { createAgent } from '@ui-sdk/react/agent'
import { waitForDomChange } from './waitForDomChange'
export type DesktopControlSelectMode = 'label' | 'value'

export function chooseDesktopControlOption(element: HTMLElement, selection: string): string {
  if (element instanceof HTMLSelectElement) {
    return selectDesktopControlOption(element, selection)
  }
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error('Choice target must be a select or button element')
  }
  element.click()
  return element.textContent?.trim() ?? ''
}

export function selectDesktopControlOption(
  element: HTMLSelectElement,
  selection: string,
  mode: DesktopControlSelectMode = 'value',
  includeOptionsOnError = false
): string {
  const option = Array.from(element.options).find(candidate =>
    mode === 'label' ? candidate.label.trim() === selection.trim() : candidate.value === selection
  )
  if (element.matches(':disabled')) throw new Error('Selection target is disabled')
  if (
    option?.disabled ||
    (option?.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled)
  )
    throw new Error('Select option is disabled')
  if (!option) {
    const diagnostics = includeOptionsOnError
      ? `; select=${JSON.stringify({
          selectedValue: element.value,
          selectedLabel: element.selectedOptions[0]?.label.trim() ?? null,
          options: Array.from(element.options, candidate => ({
            value: candidate.value,
            label: candidate.label.trim(),
            disabled: candidate.disabled,
          })),
        })}`
      : ''
    throw new Error(`Unable to find select option by ${mode} "${selection}"${diagnostics}`)
  }

  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  setter?.call(element, option.value)
  element.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
  return option.label.trim()
}

const selectionAgent = createAgent()

async function registeredSelection(element: HTMLElement) {
  const candidates = (
    await Promise.all(['select', 'combobox'].map(kind => selectionAgent.query({ kind })))
  ).flatMap(result => ('error' in result ? [] : result))
  const bindings = candidates
    .filter(candidate => !candidate.offPage && ['select', 'combobox'].includes(candidate.component))
    .map(candidate => ({ candidate, bound: elementOf(candidate.ref) }))
  const exact = bindings.find(({ bound }) => bound === element)
  if (exact) return exact.candidate
  const labels = element.getAttribute('aria-labelledby')?.split(/\s+/) ?? []
  const labelled = bindings.find(({ bound }) => bound?.id && labels.includes(bound.id))
  if (labelled) return labelled.candidate
  const owned = bindings.filter(({ bound }) => bound?.contains(element) || element.contains(bound))
  return owned.length === 1 ? owned[0].candidate : undefined
}

async function selectionValue(element: HTMLElement, ref: string): Promise<unknown> {
  if (element instanceof HTMLSelectElement) return element.value
  const declared =
    element.getAttribute('data-value') ?? element.firstElementChild?.getAttribute('data-value')
  if (declared != null) return declared
  // Page snapshots can omit closed controls on a busy workbench.
  const found = await selectionAgent.query({ within: ref })
  return 'error' in found ? undefined : found.find(candidate => candidate.ref === ref)?.value
}

export async function desktopControlSelectionValue(
  element: HTMLElement
): Promise<string | undefined> {
  if (element instanceof HTMLSelectElement) return element.value
  const target = await registeredSelection(element)
  if (!target) return undefined
  const value = await selectionValue(element, target.ref)
  if (typeof value === 'string') return value
  if (value === null) return ''
  throw new Error('Selection target does not expose a scalar value')
}

async function waitForSelection(
  element: HTMLElement,
  ref: string,
  expected: string,
  timeoutMs: number,
  replacementSelected?: () => boolean
) {
  const deadline = performance.now() + timeoutMs
  let actual = await selectionValue(element, ref)
  while (!element.isConnected || actual !== expected) {
    if (!element.isConnected && replacementSelected?.()) return
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      throw new Error(
        `Selection was not accepted: expected "${expected}", actual "${String(actual)}", connected=${element.isConnected}`
      )
    }
    await waitForDomChange(element.ownerDocument.documentElement, Math.min(16, remaining))
    actual = await selectionValue(element, ref)
  }
}

export async function selectDesktopControlChoice(
  element: HTMLElement,
  selection: string,
  mode: DesktopControlSelectMode = 'value',
  timeoutMs = 1000,
  includeOptionsOnError = false,
  replacementSelected?: () => boolean
): Promise<string> {
  if (!element.isConnected) throw new Error('Selection target is no longer mounted')
  // An open modal makes its trigger inert. Only the option needs to be actionable then.
  const modelField = element.hasAttribute('data-model-field')
  const popupOpen = modelField && element.getAttribute('aria-expanded') === 'true'
  if (!popupOpen && !desktopControlElementEnabled(element))
    throw new Error('Selection target is disabled')
  if (element instanceof HTMLSelectElement) {
    const expected =
      Array.from(element.options).find(option =>
        mode === 'label' ? option.label.trim() === selection.trim() : option.value === selection
      )?.value ?? selection
    const label = selectDesktopControlOption(element, selection, mode, includeOptionsOnError)
    await waitForSelection(element, '', expected, timeoutMs, replacementSelected)
    return label
  }
  if (modelField) {
    const root = element.ownerDocument
    const deadline = performance.now() + timeoutMs
    if (!popupOpen) element.click()
    while (element.isConnected) {
      const popup = root.getElementById(element.getAttribute('aria-controls') ?? '')
      const option = Array.from(popup?.querySelectorAll<HTMLElement>('[data-value]') ?? []).find(
        item =>
          mode === 'label'
            ? item.textContent?.trim() === selection.trim()
            : item.dataset.value === selection
      )
      if (option) {
        if (!desktopControlElementEnabled(option)) throw new Error('Model option is disabled')
        const expected = option.dataset.value!
        const label = option.textContent?.trim() ?? ''
        option.click()
        await waitForSelection(element, '', expected, timeoutMs, replacementSelected)
        return label
      }
      if (performance.now() >= deadline) break
      await waitForDomChange(root.documentElement)
    }
    throw new Error(`Unable to find model option by ${mode} "${selection}"`)
  }
  const target = await registeredSelection(element)
  if (!target) throw new Error('Selection target is not a registered SDK select or combobox')
  if (target.disabled || !target.actions.includes('setValue'))
    throw new Error('Selection target is disabled or read-only')
  // The agent omits empty item keys. Use the owned listbox to select a declared empty value.
  if (target.component === 'select' && mode === 'value' && selection === '') {
    if (element.getAttribute('aria-expanded') !== 'true') {
      const opened = await selectionAgent.act({
        steps: [{ ref: target.ref, action: 'setOpen', args: [true] }],
      })
      if (!opened.ok) throw new Error(opened.error?.message ?? 'Unable to open selection target')
    }
    const contentId = element.getAttribute('aria-controls')
    const option = (
      contentId ? element.ownerDocument.getElementById(contentId) : null
    )?.querySelector<HTMLElement>('[role="option"][data-value=""]')
    if (!option) throw new Error('Unable to find select option by value ""')
    if (option.matches('[aria-disabled="true"], [data-disabled]'))
      throw new Error('Select option is disabled')
    option.click()
    await waitForSelection(element, target.ref, '', timeoutMs, replacementSelected)
    return option.textContent?.trim() ?? ''
  }
  const findOption = async () => {
    const found = await selectionAgent.query({ within: target.ref, text: selection })
    if ('error' in found) throw new Error(found.error)
    return found[0]?.items?.find(item =>
      mode === 'label' ? item.label.trim() === selection.trim() : item.value === selection
    )
  }
  const deadline = performance.now() + timeoutMs
  let option = await findOption()
  if (!option && target.actions.includes('setOpen')) {
    if (element.getAttribute('aria-expanded') !== 'true') {
      const opened = await selectionAgent.act({
        steps: [{ ref: target.ref, action: 'setOpen', args: [true] }],
      })
      if (!opened.ok) throw new Error(opened.error?.message ?? 'Unable to open selection target')
    }
    while (!option && element.isConnected && performance.now() < deadline) {
      option = await findOption()
      if (!option) await waitForDomChange(element.ownerDocument.documentElement)
    }
  }
  if (!option) {
    const available = includeOptionsOnError
      ? await selectionAgent.query({ within: target.ref })
      : null
    const diagnostics = includeOptionsOnError
      ? `; select=${JSON.stringify({
          selectedValue: await selectionValue(element, target.ref),
          options:
            available && !('error' in available)
              ? available[0]?.items?.map(item => ({ value: item.value, label: item.label }))
              : [],
        })}`
      : ''
    throw new Error(`Unable to find select option by ${mode} "${selection}"${diagnostics}`)
  }
  // Close the popup while the control is still enabled. A selection may start a pending save.
  if (
    target.component === 'select' &&
    target.actions.includes('setOpen') &&
    element.isConnected &&
    element.getAttribute('aria-expanded') === 'true'
  ) {
    const closed = await selectionAgent.act({
      steps: [{ ref: target.ref, action: 'setOpen', args: [false] }],
    })
    if (!closed.ok) {
      throw new Error(closed.error?.message ?? 'Unable to close selection target')
    }
    const closeDeadline = performance.now() + timeoutMs
    while (element.isConnected && element.getAttribute('aria-expanded') === 'true') {
      const remaining = closeDeadline - performance.now()
      if (remaining <= 0) throw new Error('Selection target did not close before setting its value')
      await waitForDomChange(element.ownerDocument.documentElement, Math.min(16, remaining))
    }
  }
  const result = await selectionAgent.act({
    steps: [{ ref: target.ref, action: 'setValue', args: [option.value] }],
  })
  if (!result.ok) throw new Error(result.error?.message ?? 'Unable to select option')
  await waitForSelection(element, target.ref, option.value, timeoutMs, replacementSelected)
  return option.label.trim()
}

export function desktopControlElementEnabled(element: HTMLElement): boolean {
  return !element.matches(':disabled, [aria-disabled="true"]') && !element.closest('[inert]')
}

export async function chooseDesktopControlChoice(
  element: HTMLElement,
  selection: string,
  timeoutMs = 1000,
  replacementSelected?: () => boolean
): Promise<string> {
  if (
    element instanceof HTMLSelectElement ||
    element.hasAttribute('data-model-field') ||
    (await registeredSelection(element))
  )
    return selectDesktopControlChoice(
      element,
      selection,
      'value',
      timeoutMs,
      false,
      replacementSelected
    )
  if (!desktopControlElementEnabled(element)) throw new Error('Choice target is disabled')
  return chooseDesktopControlOption(element, selection)
}
