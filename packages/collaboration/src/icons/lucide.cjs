const { createHash } = require('node:crypto')
const { readFileSync, statSync } = require('node:fs')

const artworkPath = require.resolve('./artwork.cjs')
let cachedSignature = ''
let cachedArtwork = null

function loadArtwork(forceReload = false) {
  const stat = statSync(artworkPath, { bigint: true })
  const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  if (!forceReload && cachedArtwork && signature === cachedSignature) return cachedArtwork
  delete require.cache[artworkPath]
  cachedArtwork = require(artworkPath)
  cachedSignature = signature
  return cachedArtwork
}

// Both installed Lucide versions export a component and the raw nodes used
// by DynamicIcon. Keep the host's factory and let its barrel resolve aliases.
const iconModule = /[/\\]lucide-react[/\\]dist[/\\]esm[/\\]icons[/\\]([a-z0-9-]+)\.(m?js)$/

function iconModuleSource(id, options) {
  const match = iconModule.exec(id)
  if (!match) return null
  const artwork = loadArtwork(Boolean(options && options.fresh))
  if (!Object.hasOwn(artwork, match[1])) return null
  const [, name, extension] = match
  return `import createLucideIcon from '../createLucideIcon.${extension}'
    export const __iconNode = ${JSON.stringify(artwork[name])}
    export default /* @__PURE__ */ createLucideIcon(${JSON.stringify(name)}, __iconNode)`
}

// Build caches only track plugin names/options, not the drawings read by the hook.
const revision = createHash('sha256')
  .update(readFileSync(artworkPath))
  .digest('hex')
  .slice(0, 12)

module.exports = { iconModule, iconModuleSource, revision }
