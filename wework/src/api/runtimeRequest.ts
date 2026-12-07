function runtimeAddressForRequest(address: Record<string, unknown>): Record<string, unknown> {
  const handle = address.runtimeHandle
  if (typeof handle !== 'object' || handle === null || !('connectionEventSubscriptions' in handle))
    return address

  // The Executor owns subscription state. The renderer only uses its returned projection.
  const runtimeHandle: Record<string, unknown> = { ...handle }
  delete runtimeHandle.connectionEventSubscriptions
  return { ...address, runtimeHandle }
}

export function runtimeRequestParams(params: Record<string, unknown>): Record<string, unknown> {
  const request = runtimeAddressForRequest(params)
  const address = request.address
  if (typeof address !== 'object' || address === null || Array.isArray(address)) return request

  const requestAddress = runtimeAddressForRequest(address as Record<string, unknown>)
  return address === requestAddress ? request : { ...request, address: requestAddress }
}
