let bundledPluginManifestGeneration = 0
const bundledPluginUpdatedGenerations = new Map<string, number>()

export function recordBundledPluginManifestUpdate(name?: string): number {
  bundledPluginManifestGeneration += 1
  const normalizedName = name?.trim()
  if (normalizedName) {
    bundledPluginUpdatedGenerations.set(normalizedName, bundledPluginManifestGeneration)
  }
  return bundledPluginManifestGeneration
}

export function getBundledPluginManifestGeneration(name?: string): number {
  if (name !== undefined) {
    return bundledPluginUpdatedGenerations.get(name.trim()) ?? 0
  }
  return bundledPluginManifestGeneration
}

export function resetBundledPluginManifestGenerationForTests(): void {
  bundledPluginManifestGeneration = 0
  bundledPluginUpdatedGenerations.clear()
}
