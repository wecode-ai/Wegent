import assert from 'node:assert/strict'

export function mailLifecycle(installedId, action) {
  return ({ operation, data }) =>
    operation === 'plugin.auth.local_lifecycle' &&
    data?.action === action &&
    data.installed_plugin_id === installedId &&
    data.connector_slug === 'mail'
}

export function captureNativeLogout(proxy, installedId, faults) {
  return captureNativeExchange(proxy, mailLifecycle(installedId, 'logout'), faults)
}

export function holdEnrollmentUntilLogout(proxy, installedId) {
  const logout = mailLifecycle(installedId, 'logout')
  return captureNativeExchange(
    proxy,
    (request, attempt) =>
      attempt === 1
        ? request.operation === 'plugin.auth.enroll' &&
          request.data?.account_id === 'alice@example.test'
        : logout(request),
    ['hold-response', 'pause-request']
  )
}

export function captureNativeExchange(proxy, matches, faults) {
  assert.equal(proxy.jsonRule, null)
  const attempts = faults.map(fault => ({ fault, ...Promise.withResolvers() }))
  const captured = new Set()
  let cursor = 0
  const rule = {
    matches: ({ method, path }) =>
      method === 'POST' && path === '/api/plugins/native-auth/exchange',
    select: request => {
      if (!matches(request, cursor + 1)) return null
      const enrollment = request.operation === 'plugin.auth.enroll'
      const attempt = attempts[cursor]
      if (!attempt) return null
      cursor++
      return {
        fault: attempt.fault,
        ready: entry => {
          if (proxy.jsonRule !== rule) {
            entry.cancel()
            return
          }
          // Enrollment observes the committed response. Logout tests inspect contention itself.
          if (
            enrollment &&
            attempt.fault === 'hold-response' &&
            entry.readHeldResponse().headers['x-wegent-plugin-auth-contention'] ===
              'busy-before-write'
          ) {
            cursor--
            void entry.release()
            return
          }
          captured.add(entry)
          attempt.resolve(entry)
        },
      }
    },
  }
  proxy.jsonRule = rule
  return {
    async wait(attempt, event, timeoutMs = 3_000) {
      let timeout
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Native auth request ${attempt} did not ${event}`)),
          timeoutMs
        )
      })
      try {
        return await Promise.race([attempts[attempt - 1].promise, deadline])
      } finally {
        clearTimeout(timeout)
      }
    },
    stop() {
      proxy.jsonRule = null
      for (const entry of captured) {
        if (!entry.released) entry.cancel()
      }
    },
  }
}
