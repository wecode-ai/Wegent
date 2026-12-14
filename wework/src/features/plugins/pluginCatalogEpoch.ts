let inventoryMutationVersion = 0
let accountEpoch = 0
let remoteCatalogAccountInvalidator: (() => void) | null = null

/** Logout invalidates directory metadata without coupling it to plugin mutations. */
export function getPluginMarketplaceAccountEpoch(): number {
  return accountEpoch
}

export function advancePluginMarketplaceAccountEpoch(): number {
  accountEpoch += 1
  return accountEpoch
}

/** Session fence shared by native inventory readers; presentation refreshes do not advance it. */
export function getPluginInventoryMutationVersion(): number {
  return inventoryMutationVersion
}

export function advancePluginInventoryMutationVersion(): number {
  inventoryMutationVersion += 1
  return inventoryMutationVersion
}

export function registerRemoteCatalogAccountInvalidator(handler: () => void): void {
  remoteCatalogAccountInvalidator = handler
}

export function notifyRemoteCatalogAccountInvalidated(): boolean {
  if (remoteCatalogAccountInvalidator) {
    remoteCatalogAccountInvalidator()
    return true
  }
  accountEpoch += 1
  return false
}
