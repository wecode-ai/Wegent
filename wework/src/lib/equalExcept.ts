export function equalExcept<T extends object>(before: T, after: T, ...omitted: (keyof T)[]) {
  if (before === after) return true
  for (const key of Object.keys(before) as (keyof T)[]) {
    if (!omitted.includes(key) && !Object.is(before[key], after[key])) return false
  }
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (
      !Object.hasOwn(before, key) &&
      !omitted.includes(key) &&
      !Object.is(before[key], after[key])
    )
      return false
  }
  return true
}
