// Registration replies can arrive out of order. Serialize writes so a
// heartbeat cannot put older dependency declarations back after a refresh.
export function createHostPublication({ port, revision, register }) {
  let pending
  let sharedPublication
  let publishedPort
  let publishedRevision

  function publish(poll = false, signal) {
    // Only requests without their own heartbeat or cancellation semantics can share a write.
    const shareable = !poll && !signal
    const requestedPort = shareable ? port() : undefined
    const requestedRevision = shareable ? revision() : undefined
    if (
      shareable &&
      sharedPublication &&
      sharedPublication.port === requestedPort &&
      sharedPublication.revision === requestedRevision
    ) {
      return sharedPublication.request
    }
    const next = (pending?.catch(() => {}) ?? Promise.resolve()).then(async () => {
      const currentPort = port()
      if (!currentPort) return
      signal?.throwIfAborted()
      const currentRevision = revision()
      await register(currentPort, poll, signal)
      publishedPort = currentPort
      publishedRevision = currentRevision
    })
    pending = next
    const request = next.finally(() => {
      if (pending === next) pending = undefined
      if (sharedPublication?.request === request) sharedPublication = undefined
    })
    if (shareable) sharedPublication = { port: requestedPort, revision: requestedRevision, request }
    return request
  }

  function ensureCurrent() {
    const currentPort = port()
    if (!currentPort || (publishedPort === currentPort && publishedRevision === revision())) return
    return (pending ?? publish()).then(ensureCurrent)
  }

  return { publish, ensureCurrent }
}
