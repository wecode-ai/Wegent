const { iconModuleSource } = require('@wegent/collaboration/icons/lucide')

module.exports = function loadIcon(source) {
  this.addDependency(require.resolve('@wegent/collaboration/icons/artwork'))
  this.addDependency(require.resolve('@wegent/collaboration/icons/geometry'))
  const fresh = Boolean(this._compiler?.watchMode || this.mode === 'development')
  return iconModuleSource(this.resourcePath, { fresh }) ?? source
}
