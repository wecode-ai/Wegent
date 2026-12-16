export interface ComposerSubmitOptions {
  guideWhenBusy?: boolean
  interruptWhenBusy?: boolean
}

export type ComposerFollowUpBehavior = 'queue' | 'guide' | 'send-only'

export interface ComposerPosition {
  offset: number
  document?: object
  position?: number
}

export type MapComposerPosition = (position: ComposerPosition, bias?: -1 | 1) => ComposerPosition

export interface ComposerAppliedInsertion {
  value: string
  mapPosition: MapComposerPosition
}

export interface ComposerInputHandle {
  applyExternalInsertion?(
    before: string,
    anchor: ComposerPosition,
    references: readonly string[]
  ): ComposerAppliedInsertion | undefined
  captureInsertion?(): { insertText(text: string): boolean } | null
  readonly element: HTMLElement | null
  focus(): void
  getValue(): string
  insertReference(reference: string): void
  setValue(value: string, selectionOffset?: number): void
}

export function primaryComposerSubmitOptions(
  isStreaming: boolean,
  followUpBehavior: ComposerFollowUpBehavior
): ComposerSubmitOptions | undefined {
  return followUpBehavior === 'send-only' || (isStreaming && followUpBehavior === 'guide')
    ? { guideWhenBusy: true }
    : undefined
}
