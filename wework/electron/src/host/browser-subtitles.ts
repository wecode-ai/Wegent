import { setImmediate } from 'node:timers/promises'

type Input = Record<string, unknown>
type ReadPage = (options: Input) => Promise<Input | null>

/** The host enforces the document guard, timeout, byte limit, MIME type and no redirects. */
export type SubtitleTrackLoader = (url: string) => Promise<string | null>

type SubtitleFormat = 'srt' | 'vtt' | 'txt'
type SubtitleError = { ok: false; error: { code: string; message: string; recoverable: boolean } }
type SubtitleResult =
  | {
      ok: true
      text: string
      format: SubtitleFormat
      language: string
      cueCount: number
      estimatedEndTimes: boolean
    }
  | SubtitleError

export const SUBTITLE_MAX_BYTES = 1024 * 1024
const MAX_CUES = 10_000
const MAX_SECONDS = 24 * 60 * 60

const messages = {
  invalid_subtitle_format: 'Choose vtt, srt or txt for the subtitle export.',
  invalid_subtitle_language: 'Use a language tag such as en or zh-CN.',
  subtitle_language_unavailable: 'No subtitle track matches the requested language.',
  ambiguous_subtitles: 'Several tracks match. Specify a language or select one track on the page.',
  subtitles_unavailable: 'Enable captions or open the transcript panel and try again.',
  invalid_subtitles: 'The page did not supply valid subtitle text and timestamps.',
  subtitle_load_failed: 'The selected track could not be loaded as same-origin WebVTT.',
  subtitle_limit: 'The subtitles exceed the track, cue, duration or file size limit.',
  stale_tab: 'The page changed. List the tabs and select the document again.',
}

function failure(code: keyof typeof messages): SubtitleError {
  return { ok: false, error: { code, message: messages[code], recoverable: true } }
}

function languageTag(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 63) return
  try {
    return Intl.getCanonicalLocales(value)[0]
  } catch {
    return
  }
}

export function subtitleOptions(
  format: unknown = 'vtt',
  language?: unknown
): { ok: true; format: SubtitleFormat; language?: string } | SubtitleError {
  if (format !== 'vtt' && format !== 'srt' && format !== 'txt')
    return failure('invalid_subtitle_format')
  if (language === undefined) return { ok: true, format }
  const tag = languageTag(language)
  if (!tag) return failure('invalid_subtitle_language')
  return { ok: true, format, language: tag.toLowerCase() }
}

function webVttSeconds(value: string) {
  const match = /^(?:(\d{2,4}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(value)
  if (!match) return NaN
  return (
    Number(match[1] || 0) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]) +
    Number(match[4]) / 1000
  )
}

// Parse the portable text and timing fields. Headers, regions and styles must not
// become caption text, and cue identifiers or settings cannot affect the output.
async function readWebVtt(raw: string) {
  const source = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trimEnd()
  const [header, ...blocks] = source
    .replace(/\n[ \t]+(?=\n)/g, '\n')
    .split(/\n{2,}/, 2 * MAX_CUES + 2)
  if (!/^WEBVTT(?:[ \t]|\n|$)/.test(header) || header.includes('-->'))
    return failure('invalid_subtitles')
  if (blocks.length > 2 * MAX_CUES) return failure('subtitle_limit')
  const rows = []
  for (let i = 0; i < blocks.length; i++) {
    if (i > 0 && i % 512 === 0) await setImmediate()
    const block = blocks[i]
    if (!block.trim() || /^(?:NOTE|REGION|STYLE)(?:[ \t]|\n|$)/.test(block)) continue
    if (rows.length === MAX_CUES) return failure('subtitle_limit')
    const firstBreak = block.indexOf('\n')
    if (firstBreak < 0) return failure('invalid_subtitles')
    const offset = block.slice(0, firstBreak).includes('-->') ? 0 : firstBreak + 1
    const endOfTime = block.indexOf('\n', offset)
    if (endOfTime < 0) return failure('invalid_subtitles')
    const [from, arrow, to] = block
      .slice(offset, endOfTime)
      .trim()
      .split(/[ \t]+/, 3)
    if (arrow !== '-->' || !to) return failure('invalid_subtitles')
    rows.push({
      start: webVttSeconds(from),
      end: webVttSeconds(to),
      text: block.slice(endOfTime + 1),
    })
  }
  return { ok: true as const, cues: rows }
}

function sameOriginTrack(source: unknown, page: string | undefined): source is string {
  if (
    !page ||
    !URL.canParse(page) ||
    typeof source !== 'string' ||
    source.length > 8192 ||
    !URL.canParse(source)
  )
    return false
  const target = new URL(source)
  const origin = new URL(page)
  return (
    ['http:', 'https:'].includes(origin.protocol) &&
    target.protocol === origin.protocol &&
    target.origin === origin.origin &&
    !target.username &&
    !target.password
  )
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': '\u00a0',
  '&lrm;': '\u200e',
  '&rlm;': '\u200f',
}

function cueText(raw: string, transcript: boolean, format: SubtitleFormat, budget: number) {
  // Only native WebVTT can contain cue markup. Transcript innerText is already plain text.
  const plain = transcript
    ? raw
    : raw
        .replace(
          /<(?:\/?(?:[biucv]|ruby|rt|lang)(?:[. \t][^<>\n]*)?|(?:\d{2,}:)?\d{2}:\d{2}\.\d{3})>/g,
          ''
        )
        .replace(/&(?:amp|lt|gt|lrm|rlm|nbsp);/g, entity => ENTITIES[entity])
  const text = plain
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\n[ \t]+(?=\n)/g, '\n')
    .replace(/\n{2,}/g, '\n')
  if (format === 'txt') return text
  // Check expansion before allocating escaped strings for a large untrusted cue.
  if (text.length * 5 > budget) {
    budget -= Buffer.byteLength(text)
    for (let i = 0; i < text.length && budget >= 0; i++) {
      if (text[i] === '&') budget -= 4
      else if (text[i] === '<' || text[i] === '>') budget -= 3
    }
    if (budget < 0) return null
  }
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function timestamp(seconds: number, format: SubtitleFormat) {
  const ms = Math.round(seconds * 1000)
  const hms = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60]
  return (
    hms.map(value => String(value).padStart(2, '0')).join(':') +
    (format === 'srt' ? ',' : '.') +
    String(ms % 1000).padStart(3, '0')
  )
}

async function encode(
  cues: unknown,
  format: SubtitleFormat,
  language: string,
  transcript: boolean
): Promise<SubtitleResult> {
  if (!Array.isArray(cues)) return failure('invalid_subtitles')
  if (cues.length > MAX_CUES) return failure('subtitle_limit')
  const header = format === 'vtt' ? 'WEBVTT\n\n' : ''
  const parts: string[] = []
  let bytes = header.length
  let remaining = SUBTITLE_MAX_BYTES
  let previous = 0
  for (let i = 0; i < cues.length; i++) {
    if (i > 0 && i % 256 === 0) await setImmediate()
    const { start, end, text } = cues[i] ?? {}
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < previous ||
      Math.round(end * 1000) <= Math.round(start * 1000) ||
      typeof text !== 'string'
    )
      return failure('invalid_subtitles')
    remaining -= Buffer.byteLength(text)
    if (remaining < 0 || end > MAX_SECONDS) return failure('subtitle_limit')
    previous = start
    if (/(?![\t\r\n])\p{Cc}/u.test(text)) return failure('invalid_subtitles')
    const body = cueText(text, transcript, format, SUBTITLE_MAX_BYTES - bytes)
    if (body === null) return failure('subtitle_limit')
    if (!body) continue
    const index = format === 'srt' ? String(parts.length + 1) + '\n' : ''
    const line =
      format === 'txt'
        ? body + '\n'
        : index + timestamp(start, format) + ' --> ' + timestamp(end, format) + '\n' + body + '\n\n'
    bytes += Buffer.byteLength(line)
    if (bytes > SUBTITLE_MAX_BYTES) return failure('subtitle_limit')
    parts.push(line)
  }
  if (!parts.length) return failure('subtitles_unavailable')
  return {
    ok: true,
    text: header + parts.join(''),
    format,
    language,
    cueCount: parts.length,
    estimatedEndTimes: transcript,
  }
}

export async function prepareSubtitles(
  options: Input,
  run: ReadPage,
  expectedUrl?: string,
  loadTrack?: SubtitleTrackLoader
): Promise<SubtitleResult> {
  const parsed = subtitleOptions(options.format, options.language)
  if (!parsed.ok) return parsed
  const { language, format } = parsed
  const result = await run({
    language,
    maxCues: MAX_CUES,
    maxBytes: SUBTITLE_MAX_BYTES,
    allowSource: !!loadTrack && !!expectedUrl,
  })
  if (!result) return failure('stale_tab')
  if (typeof result.error === 'string' && Object.hasOwn(messages, result.error))
    return failure(result.error as keyof typeof messages)
  const tag = languageTag(result.language)
  if (!tag) return failure('invalid_subtitles')
  const selected = tag.toLowerCase()
  if (language && selected !== language && !selected.startsWith(language + '-'))
    return failure('subtitle_language_unavailable')
  if (result.source === undefined)
    return encode(result.cues, format, tag, result.transcript === true)
  if (!loadTrack || !sameOriginTrack(result.source, expectedUrl))
    return failure('subtitle_load_failed')
  const body = await loadTrack(result.source)
  if (typeof body !== 'string') return failure('subtitle_load_failed')
  if (Buffer.byteLength(body) > SUBTITLE_MAX_BYTES) return failure('subtitle_limit')
  const track = await readWebVtt(body)
  return track.ok ? encode(track.cues, format, tag, false) : track
}
