function sameRegistration(left, right) {
  return (
    left.port === right.port &&
    left.revision === right.revision &&
    left.connection === right.connection
  )
}

export function createHostRegistrationPublisher({ getState, publish, freshnessMs }) {
  let inFlight
  let published

  return async function publishHost(poll = false, signal) {
    for (;;) {
      if (inFlight) {
        await inFlight
        continue
      }

      const state = getState()
      if (!state.port) return
      if (
        !poll &&
        published &&
        sameRegistration(published.state, state) &&
        Date.now() < published.expiresAt
      )
        return

      // Serialize writes so a late response cannot restore obsolete declarations.
      published = undefined
      const expiresAt = Date.now() + freshnessMs
      inFlight = Promise.resolve()
        .then(() => publish(state.port, poll, signal))
        .then(() => {
          if (state.connection) published = { state, expiresAt }
        })
        .finally(() => {
          inFlight = undefined
        })
      await inFlight
      if (poll || sameRegistration(state, getState())) return
    }
  }
}
