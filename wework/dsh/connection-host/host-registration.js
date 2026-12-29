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
      if (!state.port) return undefined
      if (
        !poll &&
        published &&
        sameRegistration(published.state, state) &&
        Date.now() < published.expiresAt
      )
        return published.result

      // Serialize writes so a late response cannot restore obsolete declarations.
      published = undefined
      const expiresAt = Date.now() + freshnessMs
      let result
      inFlight = Promise.resolve()
        .then(() => publish(state.port, poll, signal))
        .then(value => {
          result = value
          if (state.connection) published = { state, expiresAt, result: value }
        })
        .finally(() => {
          inFlight = undefined
        })
      await inFlight
      if (poll || sameRegistration(state, getState())) return result
    }
  }
}
