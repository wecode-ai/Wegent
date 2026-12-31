const { createHash } = require('node:crypto')
const artwork = require('./artwork.cjs')

// Both installed Lucide versions export a component and the raw nodes used
// by DynamicIcon. Keep the host's factory and let its barrel resolve aliases.
const iconModule = /[/\\]lucide-react[/\\]dist[/\\]esm[/\\]icons[/\\]([a-z0-9-]+)\.(m?js)$/

function iconModuleSource(id) {
  const match = iconModule.exec(id)
  if (!match || !Object.hasOwn(artwork, match[1])) return null
  const [, name, extension] = match
  return `import createLucideIcon from '../createLucideIcon.${extension}'
    export const __iconNode = ${JSON.stringify(artwork[name])}
    export default /* @__PURE__ */ createLucideIcon(${JSON.stringify(name)}, __iconNode)`
}

// Build caches only track plugin names/options, not the drawings read by the hook.
const revision = createHash('sha256').update(JSON.stringify(artwork)).digest('hex').slice(0, 12)

module.exports = { iconModule, iconModuleSource, revision }
