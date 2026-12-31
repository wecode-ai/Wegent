const { iconModuleSource } = require('@wegent/collaboration/icons/lucide')

module.exports = function loadIcon(source) {
  this.addDependency(require.resolve('@wegent/collaboration/icons/artwork'))
  this.addDependency(require.resolve('@wegent/collaboration/icons/geometry'))
  return iconModuleSource(this.resourcePath) ?? source
}
