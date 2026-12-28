const UNSET = Symbol('unset')

export function extractHeartbeatRevisions(result) {
  if (!result || typeof result !== 'object') return null
  const accountKey = typeof result.accountKey === 'string' ? result.accountKey : undefined
  const hasManagedRevision =
    'managedRevision' in result ||
    'managedFingerprint' in result ||
    'managedPackagesRevision' in result
  const hasAccountRevision =
    'accountRevision' in result ||
    'accountFingerprint' in result ||
    'accountPackagesRevision' in result
  if (!hasManagedRevision && !hasAccountRevision && accountKey === undefined) return null
  const managedValue =
    result.managedRevision ?? result.managedFingerprint ?? result.managedPackagesRevision ?? null
  const accountValue =
    result.accountRevision ?? result.accountFingerprint ?? result.accountPackagesRevision ?? null
  return {
    accountKey,
    hasManagedRevision,
    hasAccountRevision,
    managedValue,
    accountValue,
    managedToken: hasManagedRevision
      ? JSON.stringify([accountKey ?? null, managedValue])
      : undefined,
    accountToken: hasAccountRevision
      ? JSON.stringify([accountKey ?? null, accountValue])
      : undefined,
  }
}

function matchesCurrentPackageState(packages, accountKey, revision) {
  const current = packages.state()
  if (!current.complete) return false
  if (accountKey !== undefined && current.owner !== accountKey) return false
  return current.revision === revision
}

function matchesRefreshResult(refreshed, accountKey, revision) {
  if (!refreshed?.complete) return false
  if (accountKey !== undefined && refreshed.accountKey !== accountKey) return false
  return refreshed.revision === revision
}

export function createHeartbeatPackageSync({ packages, refresh, pollIntervalMs, isStopped }) {
  let lastConnection = UNSET
  let lastPolledToken = UNSET
  let latestTarget = null
  let syncing = false
  let rerunRequested = false

  function reset(connection) {
    lastConnection = connection
    lastPolledToken = UNSET
    latestTarget = null
  }

  function stampIfMatched(refreshed, target, connection) {
    if (!refreshed?.complete) return false
    if (!target || connection !== lastConnection) return false
    if (matchesRefreshResult(refreshed, target.accountKey, target.revision)) {
      lastPolledToken = target.token
      return true
    }
    return false
  }

  function schedule() {
    if (isStopped()) return
    if (syncing) {
      rerunRequested = true
      return
    }
    syncing = true
    void (async () => {
      try {
        let retriedMismatch = false
        while (!isStopped()) {
          rerunRequested = false
          const connection = lastConnection
          const target = latestTarget
          const joinedInFlight = packages.isRefreshing()
          const refreshed = await refresh()
          if (isStopped()) return

          if (lastConnection !== connection) {
            if (rerunRequested) {
              retriedMismatch = false
              continue
            }
            return
          }

          const currentTarget = latestTarget
          if (!currentTarget) {
            if (rerunRequested && (joinedInFlight || !refreshed?.complete)) {
              retriedMismatch = false
              continue
            }
            return
          }

          if (stampIfMatched(refreshed, currentTarget, connection)) return

          if (target && target !== currentTarget) {
            stampIfMatched(refreshed, target, connection)
          }

          if (currentTarget !== target || joinedInFlight) {
            retriedMismatch = false
            continue
          }

          if (!refreshed?.complete) return

          if (!retriedMismatch) {
            retriedMismatch = true
            continue
          }
          return
        }
      } finally {
        syncing = false
      }
    })()
  }

  return {
    reset,
    onHeartbeat({
      connection,
      hasRevision,
      token,
      accountKey,
      revision,
      loaded,
      accountChanged,
      lastRefreshAt,
      now,
    }) {
      if (hasRevision) {
        if (latestTarget?.token !== token || latestTarget?.connection !== connection) {
          latestTarget = { connection, token, accountKey, revision }
        }
      } else {
        latestTarget = null
      }

      const needsRefresh = hasRevision
        ? !loaded ||
          packages.needsRetry() ||
          (token !== lastPolledToken &&
            !(
              lastPolledToken === UNSET &&
              matchesCurrentPackageState(packages, accountKey, revision)
            ))
        : !loaded ||
          packages.needsRetry() ||
          accountChanged ||
          now - lastRefreshAt >= pollIntervalMs

      if (needsRefresh) {
        schedule()
      } else if (hasRevision && lastPolledToken === UNSET) {
        lastPolledToken = token
      }
    },
  }
}
