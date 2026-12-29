import { homedir } from 'node:os'

export const REDACTION_RULES = [
  'authorization',
  'credentials',
  'urlUserInfo',
  'querySecrets',
  'jwt',
  'prefixedKeys',
  'emails',
  'homePaths',
] as const

const HOME_DIR = homedir()

interface HomeDirMatcher {
  isWindows: boolean
  firstSegment: string
  segmentUnits: Uint16Array[]
  anchorPattern: RegExp | null
}

const UNICODE_IDENT_CHAR = /[\p{L}\p{N}_-]/u

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseHex4(text: string, pos: number): number {
  if (pos + 4 > text.length) return -1
  let value = 0
  for (let i = 0; i < 4; i += 1) {
    const c = text.charCodeAt(pos + i)
    let digit: number
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 65 && c <= 70) digit = c - 55
    else if (c >= 97 && c <= 102) digit = c - 87
    else return -1
    value = (value << 4) | digit
  }
  return value
}

function isIdentCodePoint(codePoint: number): boolean {
  if (
    (codePoint >= 48 && codePoint <= 57) ||
    (codePoint >= 65 && codePoint <= 90) ||
    (codePoint >= 97 && codePoint <= 122) ||
    codePoint === 95 ||
    codePoint === 45
  ) {
    return true
  }
  if (codePoint < 128) return false
  return UNICODE_IDENT_CHAR.test(String.fromCodePoint(codePoint))
}

function isIdentCharAt(text: string, index: number): boolean {
  const codePoint = text.codePointAt(index)
  if (codePoint === undefined) return false
  if (codePoint === 92 && index + 5 < text.length && text.charCodeAt(index + 1) === 117) {
    const escapedUnit = parseHex4(text, index + 2)
    if (escapedUnit >= 0) {
      if (
        escapedUnit >= 0xd800 &&
        escapedUnit <= 0xdbff &&
        index + 11 < text.length &&
        text.charCodeAt(index + 6) === 92 &&
        text.charCodeAt(index + 7) === 117
      ) {
        const low = parseHex4(text, index + 8)
        if (low >= 0xdc00 && low <= 0xdfff) {
          return isIdentCodePoint(((escapedUnit - 0xd800) << 10) + (low - 0xdc00) + 0x10000)
        }
      }
      return isIdentCodePoint(escapedUnit)
    }
  }
  return isIdentCodePoint(codePoint)
}

function isHomePathRightBoundary(text: string, index: number): boolean {
  if (index >= text.length) return true
  if (text.charCodeAt(index) === 46) {
    let dotEnd = index
    while (dotEnd < text.length && text.charCodeAt(dotEnd) === 46) {
      dotEnd += 1
    }
    if (dotEnd >= text.length) return true
    return !isIdentCharAt(text, dotEnd)
  }
  return !isIdentCharAt(text, index)
}

function matchSegmentAt(text: string, pos: number, units: Uint16Array, isWindows: boolean): number {
  let p = pos
  for (let i = 0; i < units.length; i += 1) {
    if (p >= text.length) return -1
    const expected = units[i]
    let c = text.charCodeAt(p)
    if (isWindows && c >= 65 && c <= 90) c += 32
    if (c === expected) {
      p += 1
      continue
    }
    if (expected >= 0x80 && c === 92) {
      if (p + 5 < text.length && text.charCodeAt(p + 1) === 117) {
        if (parseHex4(text, p + 2) === expected) {
          p += 6
          continue
        }
      } else if (
        p + 6 < text.length &&
        text.charCodeAt(p + 1) === 92 &&
        text.charCodeAt(p + 2) === 117
      ) {
        if (parseHex4(text, p + 3) === expected) {
          p += 7
          continue
        }
      }
    }
    return -1
  }
  return p
}

function buildHomeDirMatcher(homePath: string): HomeDirMatcher | null {
  const normalized = homePath.replace(/[/\\]+$/, '')
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null
  const isWindows = normalized.includes('\\') || /^[A-Za-z]:/.test(normalized)
  const segments = normalized.split(/[/\\]+/).filter(Boolean)
  if (segments.length === 0) return null
  const segmentUnits = segments.map(segment => {
    const units = new Uint16Array(segment.length)
    for (let i = 0; i < segment.length; i += 1) {
      let c = segment.charCodeAt(i)
      if (isWindows && c >= 65 && c <= 90) c += 32
      units[i] = c
    }
    return units
  })
  const firstSegment = segments[0]
  let anchorPattern: RegExp | null = null
  if (isWindows) {
    // Match drive prefix followed immediately by a path separator via native RegExp
    // without allocating a lowercased copy of the input buffer.
    anchorPattern = new RegExp(`${escapeRegExp(firstSegment)}[\\\\/]`, 'gi')
  } else {
    const firstUnit = segmentUnits[0][0]
    if (firstUnit >= 0x80) {
      const hex = firstUnit.toString(16).padStart(4, '0')
      anchorPattern = new RegExp(`(?:${escapeRegExp(firstSegment[0])}|\\\\{1,2}u${hex})`, 'gi')
    }
  }
  return { isWindows, firstSegment, segmentUnits, anchorPattern }
}

function replaceHomeDirLinear(text: string, matcher: HomeDirMatcher): string {
  const { isWindows, firstSegment, segmentUnits, anchorPattern } = matcher
  if (segmentUnits.length === 0) return text
  const parts: string[] = []
  let outCursor = 0
  let searchPos = 0
  let lastMatchEnd = -1
  if (anchorPattern) anchorPattern.lastIndex = 0

  while (searchPos < text.length) {
    let idx: number
    if (anchorPattern) {
      anchorPattern.lastIndex = searchPos
      const found = anchorPattern.exec(text)
      if (!found) break
      idx = found.index
    } else {
      idx = text.indexOf(firstSegment, searchPos)
      if (idx === -1) break
    }

    let matchStart = idx
    let validPrefix = true
    if (!isWindows) {
      if (idx === 0 || text.charCodeAt(idx - 1) !== 47) {
        validPrefix = false
      } else {
        matchStart = idx >= 2 && text.charCodeAt(idx - 2) === 92 ? idx - 2 : idx - 1
      }
    }

    if (!validPrefix || matchStart < outCursor || matchStart === lastMatchEnd) {
      searchPos = idx + 1
      continue
    }

    let pos = matchSegmentAt(text, idx, segmentUnits[0], isWindows)
    let matched = pos !== -1
    let firstSeparatorEnd = idx + 1
    for (let segIndex = 1; matched && segIndex < segmentUnits.length; segIndex += 1) {
      const seg = segmentUnits[segIndex]
      if (isWindows) {
        if (pos < text.length && text.charCodeAt(pos) === 47) {
          pos += 1
          if (segIndex === 1) firstSeparatorEnd = pos
          pos = matchSegmentAt(text, pos, seg, true)
          if (pos === -1) matched = false
        } else if (pos < text.length && text.charCodeAt(pos) === 92) {
          const bsStart = pos
          while (pos < text.length && text.charCodeAt(pos) === 92) pos += 1
          const bsCount = pos - bsStart
          if (segIndex === 1) firstSeparatorEnd = pos
          let nextPos = matchSegmentAt(text, pos, seg, true)
          if (nextPos === -1 && bsCount >= 2 && seg[0] >= 0x80) {
            nextPos = matchSegmentAt(text, pos - 1, seg, true)
          }
          if (nextPos === -1 && bsCount >= 3 && seg[0] >= 0x80) {
            nextPos = matchSegmentAt(text, pos - 2, seg, true)
          }
          if (nextPos === -1) matched = false
          else pos = nextPos
        } else {
          matched = false
        }
      } else if (pos < text.length && text.charCodeAt(pos) === 47) {
        pos += 1
        pos = matchSegmentAt(text, pos, seg, false)
        if (pos === -1) matched = false
      } else if (
        pos + 1 < text.length &&
        text.charCodeAt(pos) === 92 &&
        text.charCodeAt(pos + 1) === 47
      ) {
        pos += 2
        pos = matchSegmentAt(text, pos, seg, false)
        if (pos === -1) matched = false
      } else {
        matched = false
      }
    }

    if (matched && isHomePathRightBoundary(text, pos)) {
      parts.push(text.slice(outCursor, matchStart), '~')
      outCursor = pos
      lastMatchEnd = pos
      searchPos = pos
    } else {
      searchPos = isWindows ? Math.max(idx + 1, firstSeparatorEnd) : idx + 1
    }
  }

  if (outCursor === 0) return text
  parts.push(text.slice(outCursor))
  return parts.join('')
}

const HOME_DIR_MATCHER = buildHomeDirMatcher(HOME_DIR)

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g

export const SENSITIVE_JSON_KEY_PATTERN =
  /^(authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|x-api-key|x-auth-token|x-acs-dingtalk-access-token)$/i

// Keep redactSecrets self-contained (no outer closures) because startup-watchdog.ts
// serializes redactLog.toString() directly into an eval Worker thread.
export function redactSecrets(value: string): string {
  if (!value) return value
  let redacted = value
  // Avoid running every credential pattern on ordinary JSON fields such as "key".
  if (/authorization|token|api[_-]?key|cookie|password|secret|bearer/i.test(redacted)) {
    redacted = redacted
      .replace(
        /((?:\\?["'])?\bauthorization(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$))|(?:basic|bearer)\s+[A-Za-z0-9._~+/-]+=*(?=$|[\s,;"'{}])|\[REDACTED\]|[^\r\n]+)/gi,
        (_match, field: string, credential: string) => {
          const quote = credential.startsWith('\\"')
            ? '\\"'
            : credential.startsWith('"')
              ? '"'
              : credential.startsWith("'")
                ? "'"
                : ''
          return `${field}${quote}[REDACTED]${quote}`
        }
      )
      .replace(
        /((?:\\?["'])?\b(?:x-acs-dingtalk-access-token|x-api-key|x-auth-token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$))|[^\s,"';}\r\n]+)/gi,
        (_match, field: string, credential: string) => {
          const quote = credential.startsWith('\\"')
            ? '\\"'
            : credential.startsWith('"')
              ? '"'
              : credential.startsWith("'")
                ? "'"
                : ''
          return `${field}${quote}[REDACTED]${quote}`
        }
      )
      .replace(
        /((?:\\?["'])?(?:access[_-]?token|auth[_-]?token|api[_-]?key|set-cookie|cookie|password|refresh[_-]?token|secret|token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\"|(?=\r|\n|$))|"(?:\\.|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r|\n|$)))/gi,
        (_match, field: string, credential: string) => {
          const quote = credential.startsWith('\\"')
            ? '\\"'
            : credential.startsWith('"')
              ? '"'
              : "'"
          return `${field}${quote}[REDACTED]${quote}`
        }
      )
      .replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')
      .replace(
        /(["']?(?:access[_-]?token|auth[_-]?token|api[_-]?key|cookie|password|refresh[_-]?token|secret|token)["']?\s*[:=]\s*)[^"',\s&;}\r\n]+/gi,
        '$1[REDACTED]'
      )
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  }
  if (redacted.includes('@') && redacted.includes('://')) {
    redacted = redacted
      .replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:?#"<>]*:)[^\s/?#"<>]+@/gi, '$1[REDACTED]@')
      .replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/:?#"<>@]+@/gi, '$1[REDACTED]@')
  }
  if (redacted.includes('?') || redacted.includes('&')) {
    redacted = redacted.replace(
      /([?&](?:token|access_token|refresh_token|auth|auth_token|code|ticket|key|api_key|secret|sig|signature|password)=)[^&\s#"']+/gi,
      '$1[REDACTED]'
    )
  }
  if (redacted.includes('.eyJ')) {
    redacted = redacted.replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      '[REDACTED_JWT]'
    )
  }
  if (redacted.includes('-') || redacted.includes('_')) {
    redacted = redacted.replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|wg-[A-Za-z0-9_-]{16,})\b/g,
      '[REDACTED_KEY]'
    )
  }
  return redacted
}

export function redactFeedbackText(content: string, homeDirOverride?: string): string {
  if (!content) return content
  let redacted = redactSecrets(content)
  if (redacted.includes('@')) {
    redacted = redacted.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
  }
  // Redact only the exact OS home directory via a linear-time scanner (zero regex
  // backtracking), covering slash/JSON backslash escaping without swallowing prose.
  const homeMatcher =
    homeDirOverride !== undefined ? buildHomeDirMatcher(homeDirOverride) : HOME_DIR_MATCHER
  if (homeMatcher) {
    redacted = replaceHomeDirLinear(redacted, homeMatcher)
  }
  return redacted
}
