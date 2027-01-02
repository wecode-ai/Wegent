const MILLISECONDS_PER_SECOND = 1000

export function isEnglishLocale(locale?: string): boolean {
  const candidate = locale?.trim()
  if (candidate) {
    return candidate.toLowerCase().startsWith('en')
  }
  if (typeof navigator === 'undefined') {
    return false
  }
  return navigator.language.toLowerCase().startsWith('en')
}

function isSameLocalDate(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function formatUsageResetTime(
  resetsAt: number | null,
  now = new Date(),
  locale?: string
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) {
    return null
  }

  const resetDate = new Date(resetsAt * MILLISECONDS_PER_SECOND)
  if (Number.isNaN(resetDate.getTime())) {
    return null
  }

  if (isEnglishLocale(locale)) {
    const time = resetDate.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    })
    if (isSameLocalDate(resetDate, now)) {
      return time
    }
    const date = resetDate.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })
    return `${date}, ${time}`
  }

  const time = resetDate.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  if (isSameLocalDate(resetDate, now)) {
    return time
  }
  return `${resetDate.getMonth() + 1}月${resetDate.getDate()}日 ${time}`
}
