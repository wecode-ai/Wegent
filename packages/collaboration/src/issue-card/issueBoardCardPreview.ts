export interface IssueBoardCardPreviewInputs {
  itemId: string
  available: boolean
  pinned?: boolean
  onPinnedChange?(open: boolean): void
  onMarkRead?(): void
}

/** Each card owns one preview. Replacing its callbacks must not restart the read dwell. */
export function createIssueBoardCardPreview() {
  let open = false
  let localOpen = false
  let inputs: IssueBoardCardPreviewInputs | undefined
  let invalidPinReported = false
  let notify: (() => void) | undefined
  let reading: { itemId: string; timer?: ReturnType<typeof setTimeout> } | undefined

  function stopReading() {
    if (reading?.timer !== undefined) clearTimeout(reading.timer)
    reading = undefined
  }

  function update() {
    const next = Boolean(inputs?.available && (inputs.pinned ?? localOpen))
    if (next !== open) {
      open = next
      notify?.()
    }
    if (!open || !inputs?.onMarkRead) {
      stopReading()
      return
    }
    if (reading?.itemId === inputs.itemId) return
    stopReading()
    reading = {
      itemId: inputs.itemId,
      timer: setTimeout(() => {
        if (!reading || !notify) return
        reading.timer = undefined
        inputs?.onMarkRead?.()
      }, 3000),
    }
  }

  return {
    getSnapshot: () => open,
    setOpen(next: boolean) {
      localOpen = next
      inputs?.onPinnedChange?.(next)
      update()
    },
    subscribe(listener: () => void, nextInputs: IssueBoardCardPreviewInputs) {
      notify = listener
      inputs = nextInputs
      if (!inputs.available) {
        localOpen = false
        if (inputs.pinned && !invalidPinReported) {
          invalidPinReported = true
          inputs.onPinnedChange?.(false)
        }
      }
      if (inputs.available || !inputs.pinned) invalidPinReported = false
      update()
      return () => {
        notify = undefined
        if (reading) {
          queueMicrotask(() => {
            if (!notify) stopReading()
          })
        }
      }
    },
  }
}
