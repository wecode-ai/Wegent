const REFERENCE = /^\{\{([^{}\s]+)\}\}$/

export function templateReference(value) {
  return typeof value === 'string' ? REFERENCE.exec(value)?.[1] : undefined
}

export function contextValue(value, path) {
  if (path === '') return value
  if (typeof path !== 'string') return undefined
  for (const part of path.split('.')) {
    if (!part || value === null || typeof value !== 'object' || !Object.hasOwn(value, part))
      return undefined
    value = value[part]
  }
  return value
}
